const eventBus = require("../../eventBus");
const mediaRouter = require("./mediaRouter");

eventBus.on("media.render", async (job) => {
  try {
    const result = await mediaRouter.render(job);
    eventBus.emit("media.ready", result);
  } catch (e) {
    eventBus.emit("log.error", { scope: "mediaPipeline.render", error: String(e), job });
  }
});

function startMediaPipeline() {
  eventBus.emit("log.info", { scope: "mediaPipeline", message: "media pipeline started" });
}

module.exports = { startMediaPipeline };
