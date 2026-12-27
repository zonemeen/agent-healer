import { z } from "zod";

const count = z.int().nonnegative().optional();
export const usageSchema = z.strictObject({
  tokens: count,
  output_tokens: count,
  tool_calls: count,
  steps: count,
  latency_ms: z.number().nonnegative().optional(),
  cost_usd: z.number().nonnegative().optional(),
});
export type Usage = z.infer<typeof usageSchema>;
export function checkTokenCounts({ tokens, output_tokens }: Usage, id: string) {
  if (tokens != null && output_tokens != null && output_tokens > tokens)
    throw new Error("Output tokens exceed total tokens at " + id);
}
const metric = usageSchema.keyof();
export const usageNames = metric.options;
const limits = z.partialRecord(metric, z.number().nonnegative());
export type CompareOptions = { allowModelChange?: boolean; maxIncrease?: z.infer<typeof limits> };
type Measurement = { measured: number; total: number; mean: number; p95: number };
type Metrics<T> = Partial<Record<keyof Usage, T>>;

export function measure(samples: Usage[]) {
  const summary: Metrics<Measurement> = {};
  for (const name of metric.options) {
    const values = samples
      .map((s) => s[name])
      .filter((n) => n != null)
      .sort((a, b) => a - b);
    const measured = values.length;
    if (!measured) continue;
    const total = values.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(total)) throw new Error("Invalid total for " + name);
    summary[name] = { measured, total, mean: total / measured, p95: values[Math.ceil(measured * 0.95) - 1] };
  }
  return summary;
}

type Delta = { before: number; after: number; change_pct: number | null };
export function compareUsage(
  before: Metrics<Measurement>,
  after: Metrics<Measurement>,
  count: number,
  options: CompareOptions,
) {
  const max = limits.parse(options.maxIncrease ?? {});
  const usage: Metrics<Delta> = {};
  const exceeded = [];
  for (const name of metric.options) {
    const a = before[name],
      b = after[name],
      limit = max[name];
    // Never compare mismatched subsets, or infer that unreported costs were zero.
    if (!a || !b || a.measured !== count || b.measured !== count) {
      if (limit !== undefined) throw new Error("Complete measurement coverage required for " + name);
      continue;
    }
    const field = name === "latency_ms" ? "p95" : "mean";
    const x = a[field],
      y = b[field];
    const change_pct = x === y ? 0 : x === 0 ? null : Number((((y - x) / x) * 100).toPrecision(12));
    usage[name] = { before: x, after: y, change_pct };
    if (limit !== undefined && (change_pct === null || change_pct > limit)) exceeded.push(name);
  }
  return { usage, exceeded };
}

export function comparisonOptions(allowModelChange?: boolean, fields: string[] = []): CompareOptions {
  const maxIncrease: Record<string, number> = {};
  for (const field of fields) {
    const match = field.match(/^(\w+)=(\d+(?:\.\d+)?)%$/);
    if (!match || !metric.safeParse(match[1]).success || Object.hasOwn(maxIncrease, match[1]))
      throw new Error("Use --max-increase tokens=20% once per metric");
    maxIncrease[match[1]] = Number(match[2]);
  }
  return { allowModelChange, maxIncrease: limits.parse(maxIncrease) };
}
export function usageLines({ usage, exceeded }: ReturnType<typeof compareUsage>) {
  return Object.entries(usage).map(([name, d]) => {
    const field = name === "latency_ms" ? "p95" : "mean";
    const change =
      d.change_pct == null
        ? "from zero"
        : (d.change_pct > 0 ? "+" : "") + Number(d.change_pct.toPrecision(5)) + "%";
    return (
      name +
      " " +
      field +
      " · " +
      Number(d.before.toPrecision(6)) +
      " → " +
      Number(d.after.toPrecision(6)) +
      " (" +
      change +
      ")" +
      (exceeded.some((n) => n === name) ? " · over limit" : "")
    );
  });
}
