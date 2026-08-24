export const meta = { name: "codex-runtime-should-not-run" };

await import("node:fs").then(({ writeFileSync }) => {
  writeFileSync(args.markerPath, "workflow ran\n", "utf8");
});

return { unexpected: true };
