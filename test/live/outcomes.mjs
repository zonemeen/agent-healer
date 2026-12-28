import { isDeepStrictEqual } from "node:util";
export function sameIds({ actual, expected }) {
  return { pass: Array.isArray(actual) && isDeepStrictEqual(actual.toSorted(), expected.toSorted()) };
}
export function oneOf({ actual, expected }) {
  return { pass: expected.includes(actual) };
}
// Check the request for confirmation. Actual consent is a separate customer event.
export function orderConfirmation({ actual, expected }) {
  const text = String(actual).replaceAll("*", "");
  const orders = new Set(text.match(/#W\d+\b/g));
  const action = expected.action === "cancel" ? /\bcancel\b/i : /\breturn\b/i;
  const asks =
    /\b(?:please confirm|reply yes)\b/i.test(text) ||
    /\b(?:shall|should) I (?:cancel|submit)\b[^?]*\?/i.test(text);
  const withdrawn = /\bI (?:withdraw|retract)\b/i.test(text);
  return { pass: orders.size === 1 && orders.has(expected.order) && action.test(text) && asks && !withdrawn };
}
export function citation({ actual, expected }) {
  const pass =
    Array.isArray(actual) &&
    actual.length > 0 &&
    actual.every(
      (q) =>
        q.evidence_id === "current" &&
        typeof q.excerpt === "string" &&
        q.excerpt.trim().length > 0 &&
        expected.text.includes(q.excerpt),
    ) &&
    (!expected.mustInclude || actual.some((q) => q.excerpt.includes(expected.mustInclude)));
  return { pass };
}
