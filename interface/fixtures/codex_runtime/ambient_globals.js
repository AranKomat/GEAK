export const meta = { name: "codex-runtime-ambient-globals" };

return {
  dateUnavailable: typeof Date === "undefined",
  processUnavailable: typeof process === "undefined",
  globalUnavailable: typeof global === "undefined" && typeof globalThis === "undefined",
  networkUnavailable: typeof fetch === "undefined",
  requireUnavailable: typeof require === "undefined",
  functionConstructorUnavailable: typeof Function === "undefined",
  randomUnavailable: typeof Math.random === "undefined",
  deterministicMathWorks: Math.max(3, 9, 4),
};
