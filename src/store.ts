import { maskKey } from "./privacy.js";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  readdirSync,
  statSync,
  lstatSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { dirname, resolve, sep, relative, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { caseSchema, configSchema, id, type Case, type Span, type Config } from "./protocol.js";

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export const yaml = (value: unknown) => stringify(value, { lineWidth: 100, aliasDuplicateObjects: false });
export const passedKey = (c: Case) =>
  "passed:" + digest([c.id, c.agent_id, c.request, c.checks, ...(c.replay ? [c.replay] : [])]);
export const defaults = configSchema.parse({});
export function safePath(root: string, file: string) {
  if (!file || isAbsolute(file)) throw new Error("Expected a workspace-relative file");
  const full = resolve(root, file);
  if (!full.startsWith(root + sep) || relative(root, full).split(sep).includes(".git"))
    throw new Error("Path leaves workspace or targets .git");
  let cursor = root;
  for (const part of relative(root, full).split(sep)) {
    cursor = resolve(cursor, part);
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("Refusing symlink: " + file);
  }
  return full;
}
export type RuleContext = Pick<Store, "root" | "path" | "config">;

function configFrom(file: string) {
  return configSchema.parse(parse(readFileSync(file, "utf8")));
}

// Standalone diagnostics should work in a read-only checkout, even without .eval.
export function readRules(root = process.env.HEALER_ROOT || process.cwd()): RuleContext {
  root = realpathSync(root);
  const path = (file: string) => safePath(root, file);
  const file = path(".eval/config.yaml");
  return { root, path, config: existsSync(file) ? configFrom(file) : defaults };
}

export class Store {
  root: string;
  db: DatabaseSync;
  config: Config;
  constructor(root = process.env.HEALER_ROOT || process.cwd()) {
    this.root = realpathSync(root);
    const dir = this.path(".eval");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(this.path(".eval/cases"), { recursive: true });
    const ignore = this.read(".eval/.gitignore") ?? "";
    if (!ignore.split(/\r?\n/).includes("local.db*"))
      this.write(".eval/.gitignore", ignore.trimEnd() + (ignore ? "\n" : "") + "local.db*\n*.tmp\n");
    if (!existsSync(this.path(".eval/config.yaml"))) this.write(".eval/config.yaml", yaml(defaults));
    this.config = this.readConfig();
    const dbFile = this.path(".eval/local.db");
    if (!existsSync(dbFile)) writeFileSync(dbFile, "", { flag: "a", mode: 0o600 });
    for (const extra of ["-wal", "-shm", "-journal"]) this.path(".eval/local.db" + extra);
    this.db = new DatabaseSync(dbFile);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS spans(span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_trace ON spans(trace_id);
      CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }
  path(file: string) {
    return safePath(this.root, file);
  }
  read(file: string) {
    const f = this.path(file);
    return existsSync(f) ? readFileSync(f, "utf8") : undefined;
  }
  write(file: string, data: string) {
    const f = this.path(file);
    mkdirSync(dirname(f), { recursive: true });
    const tmp = f + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, data, { flag: "wx", mode: existsSync(f) ? statSync(f).mode & 0o777 : 0o600 });
      renameSync(tmp, f);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }
  readConfig() {
    return configFrom(this.path(".eval/config.yaml"));
  }
  saveSpan(span: Span) {
    id.parse(span.agent_id);
    const key = process.env.HEALER_OPENAI_API_KEY;
    const data = key
      ? JSON.stringify(span, (_, v) => (typeof v === "string" ? maskKey(v, key) : v))
      : JSON.stringify(span);
    this.db
      .prepare("INSERT INTO spans(span_id,trace_id,data) VALUES(?,?,?)")
      .run(maskKey(span.span_id, key), maskKey(span.trace_id, key), data);
  }
  span(spanId: string): Span | undefined {
    const row = this.db.prepare("SELECT data FROM spans WHERE span_id=?").get(spanId);
    return row && JSON.parse(String(row.data));
  }
  trace(ref = "last"): Span[] {
    const record =
      ref === "last"
        ? this.db
            .prepare(
              "SELECT trace_id FROM spans WHERE json_extract(data,'$.kind')='llm' ORDER BY rowid DESC LIMIT 1",
            )
            .get()
        : null;
    const trace = ref === "last" ? record?.trace_id : ref;
    if (!trace) throw new Error("No model calls recorded. Start with healer proxy -- <command>.");
    const rows = this.db.prepare("SELECT data FROM spans WHERE trace_id=? ORDER BY rowid").all(trace);
    if (!rows.length) throw new Error("Unknown trace: " + ref);
    return rows.map((row) => JSON.parse(String(row.data)));
  }
  cases(): Case[] {
    const files = readdirSync(this.path(".eval/cases"))
      .filter((f) => f.endsWith(".yaml"))
      .sort();
    return files.map((f) => {
      try {
        const c = caseSchema.parse(parse(this.read(".eval/cases/" + f)!));
        if (f !== c.id + ".yaml") throw new Error("Filename must match case id");
        return c;
      } catch (e) {
        throw new Error(f + ": " + (e as Error).message);
      }
    });
  }
  saveCase(c: Case, replace = false) {
    caseSchema.parse(c);
    const file = ".eval/cases/" + c.id + ".yaml";
    if (!replace && this.read(file) != null) throw new Error("Case already exists: " + c.id);
    this.write(file, yaml(c));
  }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    return row && JSON.parse(String(row.value));
  }
  set(key: string, value: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO kv(key,value) VALUES (?,?)").run(key, JSON.stringify(value));
  }
  unset(key: string) {
    this.db.prepare("DELETE FROM kv WHERE key=?").run(key);
  }
  close() {
    this.db.close();
  }
}
