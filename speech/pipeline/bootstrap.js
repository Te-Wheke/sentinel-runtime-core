const bus = require("../../eventBus");
const { startSpeechPipeline } = require("./speechPipeline");
const { startMediaPipeline } = require("./mediaPipeline");

function startPipelines() {
  startSpeechPipeline();
  startMediaPipeline();
  bus.emit("log.info", { scope: "pipelines", message: "speech+media pipelines started" });
}

module.exports = { startPipelines };
