export const meta = { name: "codex-runtime-loose-schema-agent" };

// This mirrors GEAK's real schemas: optional fields and free-form maps are
// intentional, but Codex Structured Outputs only accepts strict object schemas.
const schema = {
  type: "object",
  additionalProperties: true,
  required: ["answer", "metadata"],
  properties: {
    answer: { type: "string" },
    optional_note: { type: "string" },
    metadata: { type: "object", additionalProperties: true },
  },
};

return agent(
  `Return a loose-schema fixture response for ${args.subject}.`,
  {
    label: "loose-schema-fixture",
    phase: "FixtureAgent",
    schema,
  },
);
