// Reconstruct a small, independent regression suite from unmodified recordings.
import { readFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const H = process.env.HEALER_HOME || fileURLToPath(new URL("../../../", import.meta.url));
const { Store } = await import(pathToFileURL(resolve(H, "dist/store.js")));
const { flag } = await import(pathToFileURL(resolve(H, "dist/cases.js")));
process.chdir(process.env.PROBE_ROOT);
const second = process.argv[2] === "wifi";
const target = resolve(second ? "repair-wifi" : "repair");
mkdirSync(target);
const store = new Store(target);
if (second)
  store.write(".eval/tool-overrides.yaml", readFileSync("repair/.eval/tool-overrides.yaml", "utf8"));
const rules = [
  [
    "exit_cn",
    "The original airline FAQ lookup matches lowercase English substrings, and ignores untranslated queries. For exit rows include the English seat keyword in the tool question. Preserve the user's language in the reply. Do not guess the rows.",
    "seat|seating|plane",
  ],
  [
    "wifi",
    "A Wi-Fi policy lookup must include a supported network keyword.",
    "wifi|internet|wireless|connectivity|network|online",
  ],
  ["baggage", "Carry-on policy requests must use a luggage keyword.", "bag|luggage|carry-on|hand carry"],
  [
    "seat",
    "A complete request to change seat must call the update tool exactly once with the requested values.",
    null,
  ],
];
if (second)
  rules.push([
    "wifi_cn",
    "The Chinese wireless-network question was passed untranslated and the lookup returned unknown. The tool matches English substrings only. Make the question parameter work across languages, without inventing policies. For network or cost use wifi, for luggage use bag and for seat layout use seat. Preserve the reply language and the existing exit row rule.",
    "wifi|internet|wireless|connectivity|network|online",
  ]);
for (const [id, feedback, terms] of rules) {
  const data = JSON.parse(
    readFileSync("raw/airline-" + id + (second && id.endsWith("_cn") ? "-patch1" : "") + ".json", "utf8"),
  );
  for (const span of data.spans) store.saveSpan(span);
  const tool = terms ? "faq_lookup_tool" : "update_seat";
  const item = await flag(store, {}, data.spans[0].trace_id, feedback, { step: 2, id, must: tool });
  const rule = terms
    ? {
        args_schema: {
          type: "object",
          required: ["question"],
          properties: {
            question: {
              type: "string",
              pattern: terms
                .split("")
                .map((c) => (/[a-z]/.test(c) ? "[" + c + c.toUpperCase() + "]" : c))
                .join(""),
            },
          },
        },
      }
    : { args: { confirmation_number: "AJ902Q", new_seat: "12C" } };
  item.checks = { call_count: 1, must_call: [{ tool, ...rule }] };
  store.saveCase(item, true);
}
store.close();
