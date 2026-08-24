export const meta = { name: "codex-runtime-pipeline" };

const stageTrace = [];
const results = await pipeline(
  [3, 7],
  async (value, original, index) => {
    stageTrace.push(`first:${index}:${value}:${original}`);
    return value + 1;
  },
  async (value, original, index) => {
    stageTrace.push(`second:${index}:${value}:${original}`);
    return { value: value * 2, original, index };
  },
);

return { results, stageTrace };
