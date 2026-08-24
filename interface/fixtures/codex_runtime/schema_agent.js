export const meta = { name: "codex-runtime-schema-agent" };

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "count"],
  properties: {
    answer: { type: "string" },
    count: { type: "integer" },
  },
};

const response = await agent(
  `Return a fixture response for ${args.subject}.`,
  {
    label: "schema-fixture",
    phase: "FixtureAgent",
    effort: "low",
    schema,
  },
);

return response;
