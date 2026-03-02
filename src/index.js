const Runtime = require("./runtime");
const bus = require("./eventBus");

const runtime = new Runtime({
  model: "black-sentinel-dan",
  baseURL: "http://localhost:11434"
});

bus.on("state:update", (state) => {
  console.clear();

  console.log("=== SENTINEL RUNTIME STATE ===\n");

  console.table({
    status: state.status,
    durationMs: state.durationMs,
    startedAt: state.startedAt
      ? new Date(state.startedAt).toISOString()
      : null,
    finishedAt: state.finishedAt
      ? new Date(state.finishedAt).toISOString()
      : null
  });

  if (state.response) {
    console.log("\n--- MODEL RESPONSE ---\n");
    console.log(state.response);
  }

  if (state.error) {
    console.log("\n--- ERROR ---\n");
    console.error(state.error);
  }
});

(async () => {
  await runtime.start(
    "Explain event-driven runtimes in 5 sentences."
  );
})();
