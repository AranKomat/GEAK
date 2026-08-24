export const meta = { name: "codex-runtime-child" };

phase("ChildPhase");

return {
  doubled: args.value * 2,
  marker: args.marker,
};
