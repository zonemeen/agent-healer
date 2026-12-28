import { isDeepStrictEqual } from "node:util";
import { readdirSync, existsSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { id, userText, type Request, type Case } from "./protocol.js";
import { Store, digest, yaml } from "./store.js";
import { clean, slice, scrub } from "./privacy.js";

export const prescription = z.strictObject({
  route: z.enum(["prompt", "tool", "skill", "harness"]),
  reason: z.string(),
  rule: z.string(),
  tool: z.string(),
  trigger: z.union([z.string(), z.array(z.string()).min(1).max(5)]),
});
export type Prescription = z.infer<typeof prescription>;
export type Change = { file: string; before: string | null; after: string };
const marker = "{{HEALER_BOUND_PROMPT}}";
const overrides = ".eval/tool-overrides.yaml";
const rules = (agent: string) => ".eval/rules/" + id.parse(agent) + ".md";
const skills = (agent: string) => ".eval/skills/" + id.parse(agent);
const hintsSchema = z.record(id, z.record(z.string(), z.string()));

// Cases must not bake today's overlay into every future replay.
export function snapshots(original: Request, effective: Request) {
  const changed = !isDeepStrictEqual(original, effective);
  return {
    request: structuredClone(effective),
    base_request: changed ? structuredClone(original) : undefined,
  };
}

export function binding(store: Store, agent: string) {
  const file = store.config.prompts[agent];
  if (!file) return;
  if (!/\.(md|txt)$/i.test(file)) throw new Error("Bind a .md or .txt prompt inside the workspace");
  const value = store.read(file)?.trim();
  if (!value) throw new Error("Empty or missing prompt: " + file);
  return { file, value };
}
export function markPrompt(store: Store, agent: string, req: Request, legacy = false) {
  const b = binding(store, agent);
  if (!b) return;
  // Old cases have no saved slot. Only consider exact prefixes split at the
  // same paragraph boundary used by propose(), then verify the entire slice.
  let value = b.value;
  while (value) {
    for (const [index, m] of req.messages.entries()) {
      if (
        ["system", "developer"].includes(m.role) &&
        typeof m.content === "string" &&
        m.content.includes(value)
      ) {
        m.content = m.content.replace(value, marker);
        return { index, content: m.content };
      }
    }
    const end = value.lastIndexOf("\n\n");
    if (!legacy || end <= 0) return;
    value = value.slice(0, end);
  }
}
// Keep the marked template local. After an approved edit the original binding
// may no longer occur verbatim in the trace. Never reuse it for an edited case.
export const bindingKey = (c: Case) => "binding:" + digest([c.source.span_id, c.request]);

function recordingSource(store: Store, c: Case) {
  const span = store.span(c.source.span_id);
  if (!span?.request || span.trace_id !== c.source.trace_id || span.agent_id !== c.agent_id) return;
  const source = structuredClone(span.base_request ?? span.request);
  const slot = store.get<{ index: number; content: string }>(bindingKey(c));
  if (slot && source.messages[slot.index]) source.messages[slot.index].content = slot.content;
  else if (usesBinding(c.request)) markPrompt(store, c.agent_id, source, true);
  if (digest(slice(source, store.root)) === digest(c.request)) return source;
}
export function recordingMatches(store: Store, c: Case) {
  return recordingSource(store, c) !== undefined;
}
export function replayRequest(store: Store, c: Case): Request {
  const source = recordingSource(store, c);
  if (!source) return c.request;
  const full = slice(source, store.root, true);
  return digest(full) === digest(c.request) ? c.request : full;
}

function usesBinding(req: Request) {
  return req.messages.some(
    (m) =>
      ["system", "developer"].includes(m.role) && typeof m.content === "string" && m.content.includes(marker),
  );
}
function skillFiles(store: Store, agent: string) {
  const base = skills(agent);
  return existsSync(store.path(base))
    ? readdirSync(store.path(base), { withFileTypes: true })
        .filter((dir) => dir.isDirectory())
        .map((dir) => base + "/" + dir.name + "/SKILL.md")
        .sort()
    : [];
}
function hints(data?: string) {
  return hintsSchema.parse(data ? parse(data) : {});
}
export function prepare(store: Store, agent: string, req: Request, patch?: Change): Request {
  const read = (file: string) => (patch?.file === file ? patch.after : store.read(file));
  const copy = structuredClone(req);
  if (usesBinding(copy)) {
    const b = binding(store, agent);
    if (!b) throw new Error("Missing prompts mapping for " + agent);
    for (const m of copy.messages)
      if (["system", "developer"].includes(m.role) && typeof m.content === "string")
        m.content = m.content.replace(marker, () => clean(read(b.file)!.trim(), store.root));
  }
  const additions = (read(rules(agent)) ?? "").trim().split(/\n\n+/).filter(Boolean);
  const files = new Set(skillFiles(store, agent));
  if (patch?.file.startsWith(skills(agent) + "/")) files.add(patch.file);
  const text = userText(req).toLowerCase();
  for (const file of [...files].sort()) {
    const parts = read(file)?.split(/^---\s*$/m);
    if (!parts || parts.length < 3) continue;
    const trigger = parse(parts[1])?.trigger;
    if ([trigger].flat().some((t) => typeof t === "string" && t && text.includes(t.toLowerCase())))
      additions.push(parts.slice(2).join("---").trim());
  }
  for (const line of additions) {
    if (
      copy.messages.some(
        (m) =>
          ["system", "developer"].includes(m.role) &&
          typeof m.content === "string" &&
          m.content.includes(line),
      )
    )
      continue;
    const system = copy.messages.find(
      (m) => ["system", "developer"].includes(m.role) && typeof m.content === "string",
    );
    if (system) system.content += "\n\n" + line;
    else copy.messages.unshift({ role: "system", content: line });
  }
  const byTool = hints(read(overrides))[agent];
  for (const { function: fn } of copy.tools ?? []) {
    const extra = byTool?.[fn.name];
    if (typeof extra === "string" && extra && !fn.description?.includes(extra))
      fn.description = [fn.description, extra].filter(Boolean).join("\n");
  }
  return copy;
}
export function liveRequest(store: Store, c: Case, input: Request, patch?: Change) {
  return scrub(prepare(store, c.agent_id, input, patch), store.root);
}
export function propose(store: Store, c: Case, d: Prescription): Change {
  const agent = c.agent_id;
  const rule = clean(d.rule.trim(), store.root);
  if (!rule || rule.length > 1400 || d.route === "harness") throw new Error("No safe instruction patch");
  const make = (file: string, after: string) => ({ file, before: store.read(file) ?? null, after });
  if (d.route === "tool") {
    if (!c.request.tools?.some((t) => t.function.name === d.tool))
      throw new Error("Not a registered tool: " + d.tool);
    const map = hints(store.read(overrides));
    const group = Object.hasOwn(map, agent) ? map[agent] : {};
    const old = Object.hasOwn(group, d.tool) ? group[d.tool] : "";
    return make(
      overrides,
      yaml({ ...map, [agent]: { ...group, [d.tool]: [old, rule].filter(Boolean).join("\n") } }),
    );
  }
  if (d.route === "skill") {
    const words = [...new Set([d.trigger].flat().map((t) => clean(t.trim(), store.root)))];
    if (
      words.some((t) => !t || t.length > 80 || /[\r\n]/.test(t)) ||
      !userText(c.request).toLowerCase().includes(words[0].toLowerCase())
    )
      throw new Error("First skill trigger must appear in the user request");
    const trigger = words.length === 1 ? words[0] : words;
    const name = "rule-" + digest([agent, trigger]).slice(0, 10);
    const file = skills(agent) + "/" + name + "/SKILL.md";
    const prior =
      store.read(file)?.trimEnd() ??
      "---\n" +
        yaml({ name, description: "Apply when a request mentions " + words.join(" / ") }) +
        "trigger: " +
        JSON.stringify(trigger) +
        "\n---";
    return make(file, prior + "\n\n" + rule + "\n");
  }
  const file = usesBinding(c.request) ? binding(store, agent)!.file : rules(agent);
  const original = store.read(file) ?? "";
  return make(file, [original.trimEnd(), rule].filter(Boolean).join("\n\n") + "\n");
}

export function instructionFiles(store: Store, cases: Case[]) {
  const files = new Set([overrides]);
  for (const c of cases) {
    files.add(rules(c.agent_id));
    const prompt = store.config.prompts[c.agent_id];
    if (prompt) files.add(prompt);
    for (const f of skillFiles(store, c.agent_id)) files.add(f);
  }
  return [...files].sort();
}

// A verified result is only valid for this exact set of cases, configuration and active instructions.
export function stateHash(store: Store, cases: Case[], identity?: string) {
  if (!isDeepStrictEqual(store.config, store.readConfig()))
    throw new Error("Configuration changed. Reload the workspace and run healer heal again.");
  return digest([
    store.config,
    identity,
    cases.map((c) => [c, digest(replayRequest(store, c))]),
    instructionFiles(store, cases).map((f) => [f, store.read(f) ?? null]),
  ]);
}
