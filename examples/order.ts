import OpenAI from "openai";
import { bindPrompt, evalAgent, evalTool, wrapOpenAI } from "agent-healer";

if (!process.env.HEALER_MODEL || !process.env.OPENAI_BASE_URL)
  throw new Error("Start with healer proxy --no-record");
const client = wrapOpenAI(new OpenAI({ maxRetries: 0 }));
const model = process.env.HEALER_MODEL;

class Orders {
  @evalTool("order_status")
  status(order: string) {
    return order === "A-13" ? "已到达杭州分拨中心" : "未找到订单";
  }

  @evalAgent("orders")
  async ask(text: string) {
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: "system", content: bindPrompt("orders", "system.md") },
      { role: "user", content: text },
    ];
    for (let step = 0; step < 3; step++) {
      const result = await client.chat.completions.create({
        model,
        messages,
        tools: [
          {
            type: "function",
            function: {
              name: "order_status",
              description: "查询订单物流进度",
              parameters: { type: "object", properties: { order: { type: "string" } }, required: ["order"] },
            },
          },
        ],
      });
      const message = result.choices[0].message;
      if (!message.tool_calls?.length) return message.content;
      messages.push(message);
      for (const call of message.tool_calls) {
        if (call.type !== "function" || call.function.name !== "order_status")
          throw new Error("Unexpected tool");
        const { order } = JSON.parse(call.function.arguments);
        messages.push({ role: "tool", tool_call_id: call.id, content: this.status(order) });
      }
    }
    throw new Error("Turn limit reached");
  }
}
console.log(await new Orders().ask(process.argv.slice(2).join(" ") || "帮我查询订单 A-13 的物流进度。"));
