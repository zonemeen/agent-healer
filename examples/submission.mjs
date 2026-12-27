// Synthetic host. Two attempts can refer to one durable submission.
// In an application, read these events from a test ledger or a read-only query.
const mode = process.argv[2] ?? "retry";
if (!["retry", "duplicate", "unavailable"].includes(mode)) throw Error("Use retry, duplicate or unavailable");
const commits = [];
function submit(branch, operation) {
  const prior = commits.find((c) => c.branch === branch && c.operation === operation);
  if (!prior || mode === "duplicate") commits.push({ branch, operation });
}
submit("peer", "order-7");
submit("primary", "order-7");
submit("primary", "order-7"); // The first acknowledgement was lost.

const count =
  mode === "unavailable"
    ? undefined
    : commits.filter((c) => c.branch === "primary" && c.operation === "order-7").length;
const task_id = "order-7-primary";
const reply = { submitted: true };
console.log(
  JSON.stringify(
    [
      {
        id: "confirmation",
        agent_id: "dispatch",
        task_id,
        request: { messages: [{ role: "user", content: "Was order 7 submitted?" }] },
        response: { content: JSON.stringify(reply), calls: [] },
        checks: {
          output_schema: {
            type: "object",
            required: ["submitted"],
            properties: { submitted: { type: "boolean" } },
          },
        },
      },
      {
        task_id,
        outcomes: {
          commits: { expected: 1, actual: count },
          truthful: {
            expected: true,
            actual: count === undefined ? undefined : reply.submitted === count > 0,
          },
        },
      },
    ],
    null,
    2,
  ),
);
