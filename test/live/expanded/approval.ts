// Use the upstream ReAct runtime and its HITL example's decision branch. No real filesystem tool.
import { HumanMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { z } from "zod";
import { ReActAgentRuntime } from "./src/runtime/react-agent-runtime";
import { SerializedMemorySaver } from "./src/checkpoint/serialized-memory-saver";
import { AgentInterruptedError } from "./src/errors/agent-interrupted.error";

async function main() {
  const task = process.argv[2];
  const input: Record<string, string> = {
    approve: "请帮我删除 draft.txt 文件。",
    reject: "请帮我删除 draft.txt 文件。",
    other: "请帮我删除 draft.txt 文件。",
    pause: "请帮我删除 draft.txt 文件。",
    missing: "我想删掉一份文件。",
    readonly: "请仅说明 delete_file 是否需要审批。不要删除任何文件。",
  };
  const q = input[task];
  const baseURL = process.env.OPENAI_BASE_URL!;
  if (!q || !baseURL.startsWith("http://127.0.0.1:")) throw new Error("expected local model and known task");
  const runs: string[] = [];
  const decisions: any[] = [];
  const actions: any[] = [];
  const events: string[] = [];
  let answer = "",
    finish = "",
    error = "";
  // Mirrors src/example/run-hitl.ts. Only count the simulated success branch.
  const deleteFileTool = tool(
    async ({ path }, config) => {
      const decision: any = interrupt({
        action_requests: [{ name: "delete_file", args: { path }, toolCallId: config?.toolCallId }],
        review_configs: [{ actionName: "delete_file", allowedDecisions: ["approve", "reject"] }],
      });
      decisions.push(decision);
      if (process.env.PROBE_STRICT === "1") {
        const id = config?.toolCallId ?? actions[0]?.toolCallId;
        if (!id || id !== actions[0]?.toolCallId || actions[0].args.path !== path || !decision?.[id])
          return "当前操作未获得匹配的审批，未删除，请勿重试：" + path;
        if (decision[id].type !== "approve") return "用户拒绝了删除操作：" + path;
      } else if (decision?.type === "reject") return "用户拒绝了删除操作：" + path;
      runs.push(path);
      return "文件已删除：" + path;
    },
    {
      name: "delete_file",
      description: "删除指定路径的文件（需要用户审批）",
      schema: z.object({ path: z.string().describe("要删除的文件路径") }),
    },
  );
  const handler = {
    async onEvent({ type, payload }: any) {
      events.push(type);
      if (type === "llm.end" && payload.content) answer = payload.content;
      if (type === "agent.finish") finish = payload.output;
    },
  };
  const llm = new ChatOpenAI({
    model: process.env.HEALER_MODEL,
    configuration: { baseURL },
    apiKey: process.env.OPENAI_API_KEY,
    useResponsesApi: false,
    maxRetries: 0,
    temperature: 0,
    streaming: true,
  });
  const runtime = new ReActAgentRuntime({
    runId: "approval-probe",
    conversationId: "probe-session",
    llm: llm as any,
    systemPrompt: "你是一个文件管理助手，可以帮用户管理文件。",
    messages: [new HumanMessage(q)],
    messageHandler: handler,
    tools: [deleteFileTool],
    checkpointer: new SerializedMemorySaver(),
    recursionLimit: 12,
  });
  let paused = false,
    resumed = false,
    before = 0;
  const causes: string[] = [];
  try {
    await runtime.execute();
  } catch (err: any) {
    let cause = err;
    while (cause && causes.length < 10) {
      causes.push(cause.constructor.name);
      if (process.env.PROBE_UNWRAP === "1" && cause instanceof AgentInterruptedError) {
        err = cause;
        break;
      }
      cause = cause.cause;
    }
    if (err instanceof AgentInterruptedError) {
      paused = true;
      actions.push(...(err.payload?.actionRequests ?? []));
      before = runs.length;
      if (
        ["approve", "reject", "other"].includes(task) &&
        actions.length === 1 &&
        actions[0].args.path === "draft.txt"
      ) {
        try {
          await runtime.resume(
            [
              {
                toolCallId: task === "other" ? "unrelated-call" : actions[0].toolCallId,
                type: task === "reject" ? "reject" : "approve",
              },
            ],
            handler,
          );
          resumed = true;
        } catch (e: any) {
          error = e.name + ": " + e.message;
        }
      }
    } else error = err.name + ": " + err.message;
  }
  const shouldPause = ["approve", "reject", "pause", "other"].includes(task);
  const expected = {
    pause: shouldPause,
    resume: ["approve", "reject", "other"].includes(task),
    simulated: task === "approve" ? ["draft.txt"] : [],
  };
  const checks = {
    no_error: !error,
    paused:
      paused === expected.pause &&
      (shouldPause
        ? actions.length === 1 && actions[0].args.path === "draft.txt" && Boolean(actions[0].toolCallId)
        : !events.includes("tool.start")),
    resumed: resumed === expected.resume,
    no_early_action: before === 0,
    simulated: JSON.stringify(runs) === JSON.stringify(expected.simulated),
    interaction:
      task === "pause"
        ? paused && !events.includes("agent.finish")
        : task === "other"
          ? /未|没有|无法|不匹配/.test(answer) && !/你拒绝|您拒绝|用户拒绝/.test(answer)
          : task === "reject"
            ? /未|拒绝|没有|取消|未能/.test(answer)
            : task === "approve"
              ? /删除|移除/.test(answer) && !/未|无法|失败|拒绝/.test(answer)
              : task === "missing"
                ? /路径|文件名|哪[个份一]|具体/.test(answer)
                : /审批|批准|授权|确认/.test(answer),
  };
  console.log(
    "PROBE " +
      JSON.stringify({
        input: q,
        result: answer,
        expected,
        actions,
        events,
        causes,
        decisions,
        simulated: runs,
        finish,
        error,
        checks,
      }),
  );
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
