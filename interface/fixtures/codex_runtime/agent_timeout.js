export const meta = { name: "codex-runtime-agent-timeout" };

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "count"],
  properties: {
    answer: { type: "string" },
    count: { type: "integer" },
  },
};

const firstTimedOut = (await agent.withTimeout(
  "timeout-first fixture response",
  { label: "timeout-first", schema },
  100,
)) === null;

// With max concurrency 1 this only starts if the timed-out process released
// its semaphore permit.
const second = await agent(
  "Return a fixture response for timeout-second.",
  { label: "timeout-second", schema },
);

return { firstTimedOut, second };
