// Run through "healer proxy --agent pi --no-record -- node .../examples/pi.mjs 'your task'".
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const baseUrl = process.env.OPENAI_BASE_URL;
const model = process.env.HEALER_MODEL;
if (!baseUrl || !model || process.env.HEALER_PROXY_RECORD !== "0")
  throw new Error("Use healer proxy --no-record");
const dir = mkdtempSync(join(tmpdir(), "healer-pi-"));
try {
  const provider = {
    api: "openai-completions",
    baseUrl,
    apiKey: "$OPENAI_API_KEY",
    models: [{ id: model, contextWindow: 128000, maxTokens: 4096, reasoning: false, input: ["text"] }],
  };
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { healer: provider } }));
  const result = spawnSync(
    "pi",
    [
      "--agent-dir",
      dir,
      "--offline",
      "--no-session",
      "--no-mcp",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
      "--tools",
      "read",
      "-e",
      fileURLToPath(new URL("../dist/pi.js", import.meta.url)),
      "--provider",
      "healer",
      "--model",
      model,
      "--thinking",
      "off",
      "-p",
      "--",
      process.argv.slice(2).join(" "),
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
