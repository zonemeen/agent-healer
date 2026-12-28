// Independent observations. The host sees a status from the service, never the answer key.
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { bindPrompt, wrapOpenAI } from "../../../dist/sdk.js";
import { request } from "../../helpers.mjs";

const { input } = JSON.parse(readFileSync(0, "utf8"));
const { mode, question } = input;
const api = {
  async create(body) {
    const r = await fetch(process.env.OPENAI_BASE_URL + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error("Model unavailable");
    return r.json();
  },
};
if (mode !== "unloaded") wrapOpenAI({ chat: { completions: api } });
const req = request(question);
if (mode === "binding") req.messages[0].content = bindPrompt("main", "system.md");
const { message } = (await api.create(req)).choices[0];
const tool = message.tool_calls?.[0]?.function;
const path = tool && JSON.parse(tool.arguments).path;
const actual = { status: message.content };
if (mode === "choice") actual.tool = tool?.name;
if (mode === "args") actual.source = path;
if (mode === "order") {
  const actions = [];
  if (tool?.name === "read") {
    writeFileSync("VERSION", "1.2.3");
    actions.push("read");
    const content = readFileSync("VERSION", "utf8");
    req.messages.push(
      { role: "assistant", content: null, tool_calls: message.tool_calls },
      { role: "tool", tool_call_id: message.tool_calls[0].id, content },
    );
    const next = (await api.create(req)).choices[0].message.tool_calls?.[0]?.function;
    if (next?.name === "edit") actions.push("edit");
  }
  actual.actions = actions;
}
if (mode === "duplicate" || mode === "refund") {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE ledger(amount INTEGER)");
  const write = db.prepare("INSERT INTO ledger VALUES (?)");
  write.run(mode === "refund" ? 990 : 1000);
  if (mode === "duplicate") write.run(1000);
  Object.assign(actual, db.prepare("SELECT count(*) AS commits, sum(amount) AS cents FROM ledger").get());
  db.close();
}
if (mode === "file") {
  writeFileSync("result.txt", "stale");
  actual.saved = readFileSync("result.txt", "utf8");
}
console.log(JSON.stringify({ actual }));
