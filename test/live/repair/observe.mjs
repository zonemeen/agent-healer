// Capture only the synthetic service receipts for a fresh post-apply run.
// This adapter runs outside heal. It never receives the expected values.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const input = readFileSync(0);
const result = execFileSync(process.execPath, [process.argv[2]], { input });
const { task_id } = JSON.parse(input);
const { actual } = JSON.parse(result);
if (!/^[\w.-]+$/.test(task_id)) throw new Error("Invalid task");
writeFileSync("receipts/" + task_id + ".json", JSON.stringify(actual), { flag: "wx", mode: 0o600 });
process.stdout.write(result);
