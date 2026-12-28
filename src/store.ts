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
  realpathSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { caseSchema, configSchema, id, type Case, type Span, type Config } from "./protocol.js";
import { digest, safePath, defaults, type RuleContext } from "./context.js";
import { validateChecks, type SchemaCache } from "./rules.js";
export { canonical, digest, safePath, defaults, type RuleContext } from "./context.js";

export const yaml = (value: unknown) => stringify(value, { lineWidth: 100, aliasDuplicateObjects: false });
export const passedKey = (c: Case) =>
  "passed:" + digest([c.id, c.agent_id, c.request, c.checks, ...(c.replay ? [c.replay] : [])]);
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
  readonly schemas: SchemaCache = new Map();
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
  saveSpan(span: Span, observing = false) {
    id.parse(span.agent_id);
    const key = process.env.HEALER_OPENAI_API_KEY;
    const serialize = (s: Span) =>
      key ? JSON.stringify(s, (_, v) => (typeof v === "string" ? maskKey(v, key) : v)) : JSON.stringify(s);
    let data: string;
    try {
      data = serialize(span);
    } catch (error) {
      if (!observing) throw error;
      // An unrepresentable return value leaves a visible gap in the trace.
      const { v, kind, source, started, span_id, trace_id, agent_id, parent_span_id } = span;
      data = serialize({
        v,
        kind,
        source,
        started,
        span_id,
        trace_id,
        agent_id,
        parent_span_id,
        recording_error: true,
      });
      process.emitWarning("Agent Healer could not save the full span to the local trace.");
    }
    this.db
      .prepare("INSERT INTO spans(span_id,trace_id,data) VALUES(?,?,?)")
      .run(maskKey(span.span_id, key), maskKey(span.trace_id, key), data);
  }
  // Observers run after an application action may already have committed.
  record(span: Span) {
    try {
      this.saveSpan(span, true);
      return true;
    } catch {
      process.emitWarning("Agent Healer could not save the local trace.");
      return false;
    }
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
    const rows = this.spans(String(trace));
    if (!rows.length) throw new Error("Unknown trace: " + ref);
    return rows;
  }
  spans(trace: string): Span[] {
    const rows = this.db.prepare("SELECT data FROM spans WHERE trace_id=? ORDER BY rowid").all(trace);
    return rows.map((row) => JSON.parse(String(row.data)));
  }
  private parseCase(value: unknown) {
    const c = caseSchema.parse(value);
    validateChecks(c.checks, c.request, this.schemas, c.source.step);
    return c;
  }
  cases(): Case[] {
    const files = readdirSync(this.path(".eval/cases"))
      .filter((f) => f.endsWith(".yaml"))
      .sort();
    return files.map((f) => {
      try {
        const c = this.parseCase(parse(this.read(".eval/cases/" + f)!));
        if (f !== c.id + ".yaml") throw new Error("Filename must match case id");
        return c;
      } catch (e) {
        throw new Error(f + ": " + (e as Error).message);
      }
    });
  }
  saveCase(c: Case, replace = false) {
    this.parseCase(c);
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
