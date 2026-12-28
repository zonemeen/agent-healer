import { homedir } from "node:os";
import { getText, type Request } from "./protocol.js";

export const transport = new Set([
  "user",
  "metadata",
  "extra_headers",
  "extra_query",
  "api_key",
  "cache_key",
  "prompt_cache_key",
]);

// Keep evaluation credentials out of local recordings, including arbitrary tool
// output. Short placeholders for local servers can also be ordinary words.
export function maskKey(text: string, key = process.env.HEALER_OPENAI_API_KEY) {
  if (!key) return text;
  if (text === key) return "<SECRET>";
  return key.length >= 8 ? text.replaceAll(key, "<SECRET>") : text;
}

// Keep package versions such as pnpm@11.9.0 when masking email addresses.
export function clean(text: string, root: string): string {
  return maskKey(text)
    .replaceAll(root, "<WORKSPACE>")
    .replaceAll(homedir() + "/", "<HOME>/")
    .replace(/(?:\/Users\/|\/home\/)[^\s/"'\\]+\/[^\s/"'\\]+/g, "<WORKSPACE>")
    .replace(/\b((?:set-)?cookie)\s*[:=][^\r\n]*/gi, "$1: <SECRET>")
    .replace(/\b(Bearer|authorization\s*[:=]\s*Basic)\s+[^"'\s,;\\]+/gi, "$1 <TOKEN>")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{3,}/gi, "<TOKEN>")
    .replace(
      /((?:api[_-]?key|password|secret|(?:access[_-]?|refresh[_-]?)?token|authorization)\s*["']?\s*[:=]\s*["']?)[^\s"'&,;\\]+/gi,
      "$1<SECRET>",
    )
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (s) => (/@\d+\.\d+\.\d+$/.test(s) ? s : "<EMAIL>"))
    .replace(/(?<!\d)(?:(?:\+?86[- ]?)?1[3-9]\d{9}|\+\d[\d -]{8,14}\d)(?!\d)/g, "<PHONE>");
}
const mediaParts = new Set(["file", "input_file", "image_url", "input_image", "input_audio"]);
export function scrub<T>(v: T, root: string): T {
  function visit(value: unknown): unknown {
    if (typeof value === "number" && /^1[3-9]\d{9}$/.test(String(value))) return "<PHONE>";
    if (typeof value === "string") {
      // Chat tool arguments and outputs are often JSON encoded inside another string.
      if (/^\s*[\[{]/.test(value)) {
        try {
          const parsed = JSON.parse(value);
          const safe = JSON.stringify(visit(parsed));
          return safe === JSON.stringify(parsed) ? value : safe;
        } catch {
          /* ordinary message text */
        }
      }
      return clean(value, root);
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") {
      const request = "messages" in value && Array.isArray(value.messages);
      const message = "role" in value && typeof value.role === "string";
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => (!request || !transport.has(key)) && !(message && key === "audio"))
          .map(([k, x]) => [
            clean(k, root),
            message && k === "content" && Array.isArray(x)
              ? x.map((part) =>
                  mediaParts.has(part?.type) ? { type: "text", text: "[media omitted]" } : visit(part),
                )
              : /^(?:authorization|password|secret|access_token|refresh_token|api[_-]?key|x-api-key|cookie|set-cookie|token)$/i.test(
                    k,
                  ) &&
                  (typeof x === "string" || typeof x === "number")
                ? "<SECRET>"
                : visit(x),
          ]),
      );
    }
    return value;
  }
  return visit(v) as T;
}
// Keep complete assistant/tool groups. The unabridged request stays in the local trace.
export function slice(req: Request, root: string, full = false): Request {
  // Saved audit spans are already redacted. Choose the window and truncate
  // receipts on that same representation for both creation and restoration.
  const copy = scrub(req, root);
  const last = copy.messages.findLastIndex((m) => m.role === "user");
  const index = copy.messages.findLastIndex(
    (m, i) => i < last && m.role === "user" && getText(m.content).length > 12,
  );
  const start = last >= 0 && getText(copy.messages[last].content).length < 18 && index >= 0 ? index : last;
  if (!full)
    copy.messages = copy.messages.filter((m, i) => i >= start || ["system", "developer"].includes(m.role));
  for (const m of copy.messages) {
    if (!full && m.role === "tool" && typeof m.content === "string" && m.content.length > 6000)
      m.content = m.content.slice(0, 4000) + "\n[…truncated…]\n" + m.content.slice(-1500);
  }
  delete copy.stream;
  delete copy.stream_options;
  return copy;
}
