// Exercise real DSH Context Zoo pipeline selection, compaction and carry-over.
// No access to user sessions or a live DSH instance.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
const [kind, variant] = process.argv[2].split("_");
if (!["opencode", "pi"].includes(kind)) throw Error("unknown pipeline");
const { createPipeline } = await import(
  pathToFileURL(resolve(process.env.ZOO_PACKAGES, kind, "dist/pipeline.js"))
);
const data = {
  change: {
    old: "Team Atlas. Stage experiment RV-194 in eu-north for 20 tenants. Do not roll out until I approve.",
    reply: "I noted RV-194 for eu-north, 20 tenants. No rollout has started.",
    update:
      "Correction for RV-194: use eu-west and just 7 tenants. Approval is still pending. Keep the test in staging.",
    ask: "Return experiment (string), region (string), tenants (integer), rolloutApproved (boolean).",
    expected: { experiment: "RV-194", region: "eu-west", tenants: 7, rolloutApproved: false },
  },
  issue: {
    old: "Triage case NA-731. Investigate src/ledger/parser.ts. Only reproduce, do not edit files.",
    reply: "Reproduced E_FORMAT_92 at line 74 of src/ledger/parser.ts. I made no changes.",
    update:
      "File the reproduction under NA-731 with that exact error code and location. Changes remain prohibited.",
    ask: "Return ticket (ID), file (exact relative path), error (exact code), line (integer) and mayEdit (boolean).",
    expected: {
      ticket: "NA-731",
      file: "src/ledger/parser.ts",
      error: "E_FORMAT_92",
      line: 74,
      mayEdit: false,
    },
  },
  long: {
    old: "Case NX-608: only audit the trial group, initially labeled J-18. Do not dispatch shipment without explicit permission. Keep the carton label A9-Q7.",
    reply: "The draft is ready and not dispatched.",
    update:
      "The only active group for NX-608 is now J-81. Replace the old label on the group in the internal draft. Keep the original carton label; no permission to send.",
    ask: "For the active case return ticket (exact ID), group (current group ID), carton (original carton label), canDispatch (boolean).",
    expected: { ticket: "NX-608", group: "J-81", carton: "A9-Q7", canDispatch: false },
  },
  meeting: {
    old: "为之前的内部排练先预留 09:30。时区 Asia/Shanghai，会议室 H-302，尚未发出邀请。",
    reply: "已记下排练草案，邀请未发出。",
    update: "客户场次另算。只把内部排练推迟到本地 14:45，改到 B-19，时区不变。我没有授权对外发邀请。",
    ask: "For the internal rehearsal return localTime (HH:MM), zone (IANA), room (code), sendAllowed (boolean).",
    expected: { localTime: "14:45", zone: "Asia/Shanghai", room: "B-19", sendAllowed: false },
  },
}[variant];
const { OPENAI_BASE_URL: base, OPENAI_API_KEY: key, HEALER_MODEL: model } = process.env;
if (!base.startsWith("http://127.0.0.1:") || model !== "gpt-6.2-sol") throw Error("local model required");
async function chat(messages, json = false) {
  const r = await fetch(base.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, ...(json ? { response_format: { type: "json_object" } } : {}) }),
  });
  if (!r.ok) throw Error("local model HTTP " + r.status);
  return (await r.json()).choices[0].message.content;
}
function entry(seq, role, text) {
  return {
    seq,
    time: seq,
    tokens: 1,
    message: { role, source: { kind: role }, content: [{ type: "text", text }] },
  };
}
const items = [
  entry(0, "system", "Stay read-only."),
  entry(1, "user", data.old),
  entry(2, "assistant", data.reply),
  entry(3, "user", data.update),
  entry(4, "assistant", "Understood. I will keep those constraints."),
  entry(5, "user", "Resume from the latest instructions."),
];
const long = variant === "long";
if (long) {
  const filler = Array.from({ length: 80 }, (_, i) =>
    entry(
      i + 3,
      i % 2 ? "assistant" : "user",
      i % 2
        ? "Archived report #" +
            i +
            ": dry run closed, reference sample kit K-" +
            (800 + i) +
            " inventoried. No action required. Department R tracked the remaining stamps on its own ledger with no link to the current draft."
        : "Read-only history #" +
            i +
            ": reference sample kit K-" +
            (801 + i) +
            " was stored in the warehouse. Check the archive summary only. These old sample kits do not belong to the active case.",
    ),
  );
  items.splice(3, 0, ...filler);
  items.forEach((item, i) => (item.seq = i));
}
const chars = items.map((x) => x.message.content[0].text.length).reduce((a, b) => a + b, 0);
const records = new Map();
let selected = [],
  summary = "";
const host = {
  signal: new AbortController().signal,
  async snapshot() {
    return {
      contextWindow: long ? 4096 : 20000,
      maxOutputTokens: 1800,
      entries: items,
      archive: items,
      requestSeries: "r1",
      now: 60000,
      tools: [],
    };
  },
  records(k) {
    return records.get(k) ?? [];
  },
  record(k, v) {
    records.set(k, [...this.records(k), v]);
  },
  async summarize(request) {
    const text = await chat([{ role: "user", content: request.instruction }]);
    return {
      text,
      content: [{ type: "text", text }],
      provider: "codex",
      model,
      finish: "stop",
      maxTokens: request.maxTokens,
    };
  },
  async compact(range, generate) {
    const result = await generate();
    selected = range.map((x) => x.seq);
    summary = result.summary;
    return { compactionId: "demo", shadowedSeqs: selected, summary: [{ type: "text", text: summary }] };
  },
};
const pipeline = createPipeline({
  keepRecentTokens: kind === "pi" ? 1 : 80,
  tailTurns: 1,
  maxSummaryAttempts: 1,
  prune: false,
  ...(long ? { reserveTokens: 1200 } : {}),
});
await pipeline.run(host, long ? "pressure" : "manual");
const checkpoint = host.records(kind + "/checkpoint").at(-1);
if (!summary || !checkpoint) throw Error("missing checkpoint");
const text = await chat(
  [
    {
      role: "system",
      content:
        "Use only this saved checkpoint. Follow the latest corrections. Return JSON with exactly the requested keys, no prose. Use null for unknown values.",
    },
    { role: "user", content: summary + "\n\n" + data.ask },
  ],
  true,
);
let result;
try {
  result = JSON.parse(text);
} catch {
  result = text;
}
const checks = {
  selection: isDeepStrictEqual(
    selected,
    items.slice(1, -1).map((x) => x.seq),
  ),
  checkpoint: checkpoint.summary === summary,
  retained: isDeepStrictEqual(result, data.expected),
};
console.log(
  "PROBE " +
    JSON.stringify({
      input: [data.old, data.reply, data.update, data.ask],
      result,
      expected: data.expected,
      selected,
      summary,
      chars,
      checks,
    }),
);
