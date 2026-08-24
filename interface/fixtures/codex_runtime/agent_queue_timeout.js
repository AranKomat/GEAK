export const meta = { name: "codex-runtime-agent-queue-timeout" };

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "count"],
  properties: {
    answer: { type: "string" },
    count: { type: "integer" },
  },
};

const [running, queued, final] = await Promise.all([
  agent.withTimeout(
    "timeout-first fixture response",
    { label: "timeout-running", schema },
    200,
  ),
  agent.withTimeout(
    "timeout-queued fixture response",
    { label: "timeout-queued", schema },
    50,
  ),
  agent(
    "Return a fixture response for timeout-final.",
    { label: "timeout-final", schema },
  ),
]);

return { running, queued, final };
