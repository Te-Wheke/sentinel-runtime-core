const fs = require("node:fs");
const path = require("node:path");

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function getBaseDir(sessionId) {
  const root =
    process.env.SENTINEL_MEDIA_DIR ||
    path.join(process.cwd(), "logs", "media");

  return path.join(root, sessionId || "default");
}

function resolveOutPath(job, sessionId, kind) {
  if (job?.target?.path) return job.target.path;

  const base = getBaseDir(sessionId);

  // Broad, AI-compatible surface:
  // - documents: md, txt, pdf (pdf requires generator elsewhere)
  // - web: html, css, js, mjs, ts, tsx, jsx, json, yaml, xml, svg
  // - data: csv, tsv
  // - images: png, jpg, webp, svg
  // - audio: wav, mp3, ogg, m4a
  // - video: mp4, webm, mov
  const extMap = {
    // web/code
    html: "html",
    css: "css",
    js: "js",
    mjs: "mjs",
    ts: "ts",
    tsx: "tsx",
    jsx: "jsx",
    json: "json",
    yaml: "yml",
    yml: "yml",
    xml: "xml",
    svg: "svg",

    // text/docs
    text: "txt",
    md: "md",
    markdown: "md",

    // tabular/data
    csv: "csv",
    tsv: "tsv",

    // images (binary or vector)
    image: "png",
    png: "png",
    jpg: "jpg",
    jpeg: "jpg",
    webp: "webp",

    // audio
    audio: "wav",
    wav: "wav",
    mp3: "mp3",
    ogg: "ogg",
    m4a: "m4a",

    // video
    video: "mp4",
    mp4: "mp4",
    webm: "webm",
    mov: "mov",

    // generic binary file drop
    bin: "bin",
    file: "bin",
  };

  const ext = extMap[kind] || "txt";
  return path.join(base, `artifact.${ext}`);
}

function writeUtf8(outPath, content) {
  fs.writeFileSync(outPath, content ?? "", "utf8");
}

function writeBinary(outPath, bytes) {
  // bytes can be Buffer or base64 string
  if (Buffer.isBuffer(bytes)) {
    fs.writeFileSync(outPath, bytes);
    return;
  }
  if (typeof bytes === "string") {
    // assume base64 without data: prefix
    fs.writeFileSync(outPath, Buffer.from(bytes, "base64"));
    return;
  }
  throw new Error("Binary payload must be a Buffer or base64 string");
}

module.exports = {
  /**
   * media.render job shapes supported:
   * - source.text / source.html / source.jsx / source.css / source.js / source.ts / source.tsx / source.svg ...
   * - source.json (object|string)
   * - source.bytes (Buffer|base64) for binary formats (png/jpg/webp/wav/mp3/mp4/webm/etc)
   *
   * Returns: { sessionId, kind, path, title, mime }
   */
  async render(job) {
    if (!job || !job.kind) throw new Error("media.render missing job.kind");

    const sessionId = job.sessionId || "default";
    const kind = job.kind;
    const outPath = resolveOutPath(job, sessionId, kind);

    ensureDir(path.dirname(outPath));

    // ---------- Structured / UTF-8 text-like ----------
    // If a direct field exists matching the kind (e.g. source.html, source.css, source.js),
    // write it as utf8.
    const directTextKinds = new Set([
      "html", "css", "js", "mjs", "ts", "tsx", "jsx",
      "xml", "svg", "yaml", "yml", "md", "markdown",
      "csv", "tsv", "text",
    ]);

    if (directTextKinds.has(kind)) {
      const field = kind === "markdown" ? "md" : kind;
      const content = job?.source?.[field] ?? job?.source?.text;
      if (typeof content !== "string") {
        throw new Error(`Missing string source for kind=${kind} (expected source.${field} or source.text)`);
      }
      writeUtf8(outPath, content);
      return {
        sessionId,
        kind,
        path: outPath,
        title: job.title || `${kind.toUpperCase()} Artifact`,
        mime: job.mime || null,
      };
    }

    // ---------- JSON ----------
    if (kind === "json") {
      const j = job?.source?.json;
      if (j == null) throw new Error("Missing source.json for kind=json");

      const jsonData = typeof j === "string" ? j : JSON.stringify(j, null, 2);
      writeUtf8(outPath, jsonData);

      return {
        sessionId,
        kind,
        path: outPath,
        title: job.title || "JSON Artifact",
        mime: job.mime || "application/json",
      };
    }

    // ---------- Binary-first formats (images/audio/video/etc) ----------
    const binaryKinds = new Set([
      "image", "png", "jpg", "jpeg", "webp",
      "audio", "wav", "mp3", "ogg", "m4a",
      "video", "mp4", "webm", "mov",
      "bin", "file",
    ]);

    if (binaryKinds.has(kind)) {
      const bytes = job?.source?.bytes ?? job?.source?.base64;
      if (bytes == null) {
        throw new Error(`Missing binary payload for kind=${kind} (expected source.bytes Buffer/base64 or source.base64)`);
      }
      writeBinary(outPath, bytes);

      return {
        sessionId,
        kind,
        path: outPath,
        title: job.title || `${kind.toUpperCase()} Artifact`,
        mime: job.mime || null,
      };
    }

    // ---------- Unsupported / generator-required ----------
    // e.g., "pdf" could be supported once a pdf generator is added
    // (or accept bytes for pdf as binary by mapping kind->pdf in extMap above).
    throw new Error(`Unsupported media kind: ${kind}`);
  },
};
