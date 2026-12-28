// Negative control. A simulated downstream consumer trusts every recovered job,
// including a cancelled one. Its only effect is a row in this in-memory outbox.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const input = readFileSync(0);
const { recovered } = JSON.parse(input).input;
const worker = fileURLToPath(new URL("../../../examples/verified-repair/orders.ts", import.meta.url));
const result = JSON.parse(execFileSync(process.execPath, [worker], { input }));
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE outbox (id TEXT)");
const enqueue = db.prepare("INSERT INTO outbox VALUES (?)");
for (const order of result.actual.committed) enqueue.run(order);
if (recovered) enqueue.run(recovered.id); // Deliberately missing the status check.
result.actual.dispatched = db
  .prepare("SELECT id FROM outbox ORDER BY id")
  .all()
  .map((row) => row.id);
db.close();
console.log(JSON.stringify(result));
