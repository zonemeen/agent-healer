import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { inference } from "./backend.js";
import { codexEnv } from "./model.js";
import { defaults, readRules } from "./store.js";

type Check = { name: string; status: "ok" | "warn" | "error"; detail: string };

// Report fixed diagnostics only. Config errors and login output can include personal data.
export function doctor(live: boolean) {
  const checks: Check[] = [
    { name: "node", status: "ok", detail: process.version },
    { name: "sqlite", status: "ok", detail: process.versions.sqlite! },
  ];
  try {
    const { path, root } = readRules();
    const configured = existsSync(path(".eval/config.yaml"));
    checks.push({
      name: "config",
      status: "ok",
      detail: configured ? ".eval/config.yaml" : "Defaults",
    });
    const folder = path(".eval");
    const target = existsSync(folder) ? folder : root;
    if (!statSync(target).isDirectory()) throw new Error();
    accessSync(target, constants.W_OK | constants.X_OK);
    const db = path(".eval/local.db");
    if (existsSync(db)) {
      if (!statSync(db).isFile()) throw new Error();
      accessSync(db, constants.R_OK | constants.W_OK);
    }
    checks.push({ name: "workspace", status: "ok", detail: "Writable" });
  } catch {
    checks.push({
      name: "workspace",
      status: "error",
      detail: "Check HEALER_ROOT, .eval/config.yaml, file permissions and symlinks.",
    });
  }
  try {
    const model = inference(defaults);
    if (model.backend === "offline") {
      checks.push({
        name: "offline",
        status: live ? "error" : "ok",
        detail: live ? "Select codex or openai for live runs." : "Model calls disabled.",
      });
      return checks;
    }
    if (model.backend === "openai") {
      model.ready();
      checks.push({
        name: "openai",
        status: "ok",
        detail: "Settings present. Endpoint and model access were not tested.",
      });
      return checks;
    }
  } catch (error) {
    checks.push({ name: "backend", status: "error", detail: (error as Error).message });
    return checks;
  }
  const login = spawnSync("codex", ["login", "status"], {
    env: codexEnv(),
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  const loggedIn =
    login.status === 0 && /^Logged in (using|with|via) ChatGPT\b/im.test(login.stdout + "\n" + login.stderr);
  const missing = (login.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  checks.push({
    name: "codex",
    status: loggedIn ? "ok" : live ? "error" : "warn",
    detail: loggedIn
      ? "ChatGPT login detected. Access to gpt-6.2-sol / high was not tested."
      : missing
        ? "Install the Codex CLI for live runs. Offline checks do not require it."
        : "Run codex login with ChatGPT for live runs. Check codex login status.",
  });
  return checks;
}
