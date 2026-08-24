export const meta = { name: "codex-runtime-parallel" };

const results = await parallel([
  async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return "slow-first";
  },
  async () => {
    throw new Error("intentional parallel fixture failure");
  },
  async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return "fast-third";
  },
]);

return results;
