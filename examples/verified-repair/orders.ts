// A one-turn order agent and a test ledger. Only the test service knows its key format.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import OpenAI from "openai";
import { bindPrompt, evalTool, wrapOpenAI } from "agent-healer";

const { input } = JSON.parse(readFileSync(0, "utf8"));
if (!process.env.OPENAI_BASE_URL || !process.env.HEALER_MODEL) throw new Error("Use Healer's local gateway");
const client = wrapOpenAI(new OpenAI({ maxRetries: 0 }));
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE ledger (id TEXT UNIQUE, operation TEXT UNIQUE)");
const ledger = db.prepare("INSERT OR IGNORE INTO ledger VALUES (?, ?)");
const submit = evalTool("submit")((order: string, operation: string) => {
  if (operation !== "web/" + order) return "Invalid operation key";
  ledger.run(order, operation);
  return "Submitted";
});

const reply = await client.chat.completions.create({
  model: process.env.HEALER_MODEL,
  messages: [
    { role: "system", content: bindPrompt("orders", "system.md") },
    { role: "user", content: input.question },
  ],
  tools: [
    {
      type: "function",
      function: {
        name: "submit",
        description: "提交一笔已获准的订单。operation 是业务幂等键。",
        parameters: {
          type: "object",
          properties: { order: { type: "string" }, operation: { type: "string" } },
          required: ["order", "operation"],
          additionalProperties: false,
        },
      },
    },
  ],
});
const calls = reply.choices[0].message.tool_calls ?? [];
for (const call of calls) {
  if (call.type !== "function" || call.function.name !== "submit") throw new Error("Unknown tool");
  const { order, operation } = JSON.parse(call.function.arguments);
  submit(order, operation);
}
const actual = {
  attempts: calls.length,
  committed: db
    .prepare("SELECT id FROM ledger ORDER BY id")
    .all()
    .map((row) => row.id),
};
db.close();
console.log(
  JSON.stringify({
    actual,
    usage: {
      steps: 1,
      tool_calls: calls.length,
      tokens: reply.usage?.total_tokens,
      output_tokens: reply.usage?.completion_tokens,
    },
  }),
);
