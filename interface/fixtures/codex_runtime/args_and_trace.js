export const meta = { name: "codex-runtime-args-and-trace" };

phase("FixturePhase");
log(`fixture:${args.message}`);

return {
  message: args.message,
  nested: args.nested,
  missing_is_undefined: args.missing === undefined,
};
