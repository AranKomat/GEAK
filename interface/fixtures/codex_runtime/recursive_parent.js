export const meta = { name: "codex-runtime-recursive-parent" };

const childResult = await workflow(
  { scriptPath: "./child.js" },
  { value: args.value, marker: "from-parent" },
);

return {
  parent: args.value,
  child: childResult,
};
