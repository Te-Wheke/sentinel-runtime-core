let rustMediaEngineClient = null;

function setRustMediaEngineClient(client) {
  rustMediaEngineClient = client || null;
}

function getRustMediaEngineClient() {
  return rustMediaEngineClient;
}

function clearRustMediaEngineClient() {
  rustMediaEngineClient = null;
}

module.exports = {
  setRustMediaEngineClient,
  getRustMediaEngineClient,
  clearRustMediaEngineClient
};
