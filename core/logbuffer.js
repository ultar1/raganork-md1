// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under version 3 of the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

const fs = require("fs");

const MAX_BUFFER_BYTES = 512 * 1024;
const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_LINE_CHARS = 64 * 1024;

const buffers = { out: [], err: [] };
const sizes = { out: 0, err: 0 };
const pendingLines = { out: "", err: "" };
const lineListeners = new Set();
let installed = false;

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

function toText(chunk) {
  if (typeof chunk === "string") return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString("utf8");
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
  }
  return String(chunk);
}

function push(kind, chunk) {
  const text = toText(chunk);
  if (!text) return;
  const stamped = `[${new Date().toISOString()}] ${text}`;
  buffers[kind].push(stamped);
  sizes[kind] += stamped.length;
  while (sizes[kind] > MAX_BUFFER_BYTES && buffers[kind].length > 1) {
    sizes[kind] -= buffers[kind].shift().length;
  }
}

function notifyLines(kind, chunk) {
  const parts = `${pendingLines[kind]}${toText(chunk)}`.split(/\r?\n/);
  pendingLines[kind] = parts.pop() || "";
  if (pendingLines[kind].length > MAX_PENDING_LINE_CHARS) {
    pendingLines[kind] = pendingLines[kind].slice(-MAX_PENDING_LINE_CHARS);
  }
  for (const line of parts) {
    for (const listener of lineListeners) {
      try {
        listener(line, kind);
      } catch {}
    }
  }
}

function onLine(listener) {
  if (typeof listener !== "function") throw new TypeError("Log line listener must be a function");
  lineListeners.add(listener);
  return () => lineListeners.delete(listener);
}

function hook(stream, kind) {
  const original = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    try {
      push(kind, chunk);
      notifyLines(kind, chunk);
    } catch {}
    return original(chunk, ...rest);
  };
}

function install() {
  if (installed) return;
  installed = true;
  hook(process.stdout, "out");
  hook(process.stderr, "err");
}

function lastLines(text, lines) {
  const all = stripAnsi(text).split("\n");
  if (all.length && all[all.length - 1] === "") all.pop();
  return all.slice(-lines).join("\n");
}

function readFileTail(filePath, lines) {
  let fd;
  try {
    const { size } = fs.statSync(filePath);
    const length = Math.min(size, MAX_FILE_READ_BYTES);
    const buf = Buffer.alloc(length);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, length, size - length);
    let text = buf.toString("utf8");
    if (length < size) text = text.slice(text.indexOf("\n") + 1);
    return lastLines(text, lines);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// pm2 files survive restarts, so they win over the in-memory tail
function getLogs(kind, lines = 300, env = process.env) {
  const filePath = kind === "err" ? env.pm_err_log_path : env.pm_out_log_path;
  if (filePath && fs.existsSync(filePath)) {
    const text = readFileTail(filePath, lines);
    if (text !== null) return { text, source: "pm2" };
  }
  return { text: lastLines(buffers[kind].join(""), lines), source: "memory" };
}

module.exports = { install, getLogs, onLine, _push: push };
