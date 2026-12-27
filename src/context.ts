import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve, sep, relative, isAbsolute } from "node:path";
import { configSchema, type Config } from "./protocol.js";

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export const policyHash = ({ max_steps, max_tokens, max_latency_ms, deny_tools }: Config) =>
  digest([max_steps, max_tokens, max_latency_ms, deny_tools.toSorted()]);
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
export type RuleContext = { root: string; path(file: string): string; config: Config };
