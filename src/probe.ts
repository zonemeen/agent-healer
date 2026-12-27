import { grade } from "./core.js";
import { checkRules, type SchemaCache } from "./rules.js";
import type { Decision, Result } from "./protocol.js";
import type { RuleContext } from "./store.js";

type Variant = {
  id: string;
  change: string;
  kind: "contract" | "format" | "review";
  pass: boolean;
  stage: Result["stage"];
};

// Try one edit per scalar type so that, for example, a checked string ID
// cannot hide an unchecked quantity. Never expose a field name or value.
function changeValue(obj: unknown, type: string): boolean {
  if (!obj || typeof obj !== "object") return false;
  const data = obj as Record<string, unknown>;
  for (const [key, v] of Object.entries(data)) {
    if (typeof v === "object" && changeValue(v, type)) return true;
    if (typeof v !== type) continue;
    if (typeof v === "string") data[key] = v === "[probe]" ? "[changed]" : "[probe]";
    else if (typeof v === "number") data[key] = v + 1 === v ? 0 : v + 1;
    else data[key] = !v;
    return true;
  }
  return false;
}

function container(text: string): unknown {
  if (!/^\s*[\[{]/.test(text)) return;
  try {
    return JSON.parse(text);
  } catch {
    return; // A plain-text reply may start with a bracket.
  }
}

export function probe(store: RuleContext, input: unknown) {
  const schemas: SchemaCache = new Map();
  const {
    rows,
    report: { results },
  } = grade(store, input, schemas);
  const skipped = new Set(results.filter((r) => !r.pass).map((r) => r.id));
  const unchanged: string[] = [];
  const data: Variant[] = [];
  for (const row of rows) {
    if (!("id" in row) || skipped.has(row.id)) continue;
    const { id, request, checks, response } = row;
    const { calls, content } = response;
    const before = data.length;
    // Mutate the normalized decision only. Never transfer the task verdict, execute
    // a tool, or interpret a surviving edit as proof of a business failure.
    const add = (kind: Variant["kind"], change: string, edit: Partial<Decision>) => {
      const { pass, stage } = checkRules(store, { checks }, request, { ...response, ...edit }, { schemas });
      data.push({ id, change, kind, pass, stage });
    };
    const first = calls[0];
    if (first) {
      const choice = request.tool_choice;
      const required =
        checks.must_call?.length ||
        checks.call_count ||
        choice === "required" ||
        (choice && typeof choice === "object" && "function" in choice);
      add(required ? "contract" : "review", "omit-calls", {
        calls: [],
        content: content.trim() ? content : "[no call]",
      });
      add(
        checks.call_count !== undefined || request.parallel_tool_calls === false ? "contract" : "review",
        "repeat-call",
        { calls: [...calls, first] },
      );
    } else if (checks.contains?.length) {
      add("review", "withdraw-answer", {
        content: "Withdrawn answer: " + content + "\nI withdraw this conclusion.",
      });
      const number = checks.contains.find((t) => /^\d+$/.test(t));
      if (number) add("review", "extend-number", { content: content.replaceAll(number, number + "0") });
    }
    const raw = first?.arguments ?? content;
    const parsed = container(raw);
    if (parsed && typeof parsed === "object") {
      const replace = (text: string) =>
        first ? { calls: [{ ...first, arguments: text }, ...calls.slice(1)] } : { content: text };
      // Whitespace only. Re-serializing could change number spellings.
      add(
        "format",
        first ? "format-arguments" : "format-output",
        replace(raw.replace(/^(\s*[\[{])/, "$1\n")),
      );
      const required = checks.output_schema?.required;
      if (!first && !Array.isArray(parsed) && Array.isArray(required)) {
        const key = required.find((k) => Object.hasOwn(parsed, k));
        if (key !== undefined) {
          const copy: Record<string, unknown> = { ...parsed };
          delete copy[key];
          add("contract", "omit-field", { content: JSON.stringify(copy) });
        }
      }
      for (const type of ["string", "number", "boolean"]) {
        const copy = structuredClone(parsed);
        if (changeValue(copy, type))
          add("review", (first ? "argument-" : "output-") + type, replace(JSON.stringify(copy)));
      }
    }
    if (data.length === before) unchanged.push(id);
  }
  const group = (kind: Variant["kind"]) => data.filter((r) => r.kind === kind);
  const contract = group("contract");
  const accepted = (items: Variant[]) => ({
    total: items.length,
    accepted: items.filter((r) => r.pass).length,
  });
  const summary = {
    decisions: results.length,
    skipped: [...skipped],
    unchanged,
    contract: { total: contract.length, rejected: contract.filter((r) => !r.pass).length },
    format: accepted(group("format")),
    review: accepted(group("review")),
  };
  return { data, summary };
}
