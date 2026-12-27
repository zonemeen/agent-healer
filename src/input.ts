import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Evaluators } from "./core.js";

// Keep JSON syntax errors from echoing fragments of prompts or model responses.
export function readRows(filename: string): unknown {
  const text = readFileSync(filename, "utf8").replace(/^\uFEFF/, "");
  if (/\.jsonl$/i.test(filename)) {
    const rows = [];
    for (const [i, line] of text.split("\n").entries()) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        throw new Error("Invalid JSONL at line " + (i + 1));
      }
    }
    return rows;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON. Use a .jsonl extension for one object per line.");
  }
}

// Only the command line names a module. Data can reference its exported functions by name.
export async function loadEvaluators(file?: string): Promise<Evaluators | undefined> {
  if (file === undefined) return;
  try {
    return await import(pathToFileURL(resolve(file)).href);
  } catch {
    throw new Error("Cannot load the specified evaluator module");
  }
}
