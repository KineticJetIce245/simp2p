const { app } = require('electron');
const { encode, decode } = require('@msgpack/msgpack');
const { logToFile } = require('./logger.cjs');
const path = require('path');
const fs = require('fs');
const { fileURLToPath } = require('url');

// ESTAC files only carry SDP/ICE signaling data and are small; cap reads to
// avoid letting a malicious/corrupt file exhaust memory on decode.
const MAX_ESTAC_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

// Extra bounds applied after msgpack decode to keep structure validation cheap
// and to reject pathological payloads (they are just signaling data).
const MAX_CONNECTIONS = 100;            // per conversation
const MAX_CHANNELS_PER_CONN = 50;       // per connection
const MAX_ICES_PER_CONN = 500;          // per connection
const MAX_SDP_LENGTH = 2 * 1024 * 1024; // 2 MB per SDP string
const MAX_STRING_LENGTH = 4096;         // channel names etc.

// Keys that would collide with Object.prototype and could cause prototype
// pollution if used as own property names later.
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Normalize msgpack input into a Uint8Array regardless of the transport shape
 * (Buffer, Uint8Array, ArrayBuffer, or another ArrayBuffer view).
 */
function toUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error(`ESTAC data is not binary bytes (got ${typeof data}).`);
}

/**
 * Validate that a decoded object is a well-formed ESTAC conversation payload.
 * Enforces the exact shape produced by serializeConnInfo() plus sane limits.
 * Returns true on success, throws with a reason on failure.
 */
function assertValidEstacConv(conv) {
  if (conv === null || typeof conv !== "object" || Array.isArray(conv)) {
    throw new Error("ESTAC root must be an object.");
  }
  if (typeof conv.isoffer !== "boolean") {
    throw new Error("ESTAC must have a boolean 'isoffer'.");
  }
  if (!Number.isFinite(conv.conv_id)) {
    throw new Error("ESTAC must have a numeric 'conv_id'.");
  }
  const conns = conv.connections;
  if (conns === null || typeof conns !== "object" || Array.isArray(conns)) {
    throw new Error("ESTAC must have an object 'connections'.");
  }
  const connKeys = Object.keys(conns);
  if (connKeys.length === 0) {
    throw new Error("ESTAC has no connections.");
  }
  if (connKeys.length > MAX_CONNECTIONS) {
    throw new Error(`ESTAC has too many connections (${connKeys.length}).`);
  }
  for (const connName of connKeys) {
    if (DANGEROUS_KEYS.has(connName) || connName.length === 0 || connName.length > MAX_STRING_LENGTH) {
      throw new Error(`Invalid connection name in ESTAC.`);
    }
    const conn = conns[connName];
    if (conn === null || typeof conn !== "object" || Array.isArray(conn)) {
      throw new Error(`Connection "${connName}" must be an object.`);
    }
    if (typeof conn.sdp !== "string" || conn.sdp.length === 0 || conn.sdp.length > MAX_SDP_LENGTH) {
      throw new Error(`Connection "${connName}" has an invalid 'sdp'.`);
    }
    if (!Array.isArray(conn.ices)) {
      throw new Error(`Connection "${connName}" must have an 'ices' array.`);
    }
    if (conn.ices.length > MAX_ICES_PER_CONN) {
      throw new Error(`Connection "${connName}" has too many ICE candidates.`);
    }
    for (const ice of conn.ices) {
      if (ice === null || typeof ice !== "object" || typeof ice.candidate !== "string") {
        throw new Error(`Connection "${connName}" has an invalid ICE candidate.`);
      }
    }
    if (!Array.isArray(conn.channels)) {
      throw new Error(`Connection "${connName}" must have a 'channels' array.`);
    }
    if (conn.channels.length > MAX_CHANNELS_PER_CONN) {
      throw new Error(`Connection "${connName}" has too many channels.`);
    }
    for (const ch of conn.channels) {
      if (typeof ch !== "string" || ch.length === 0 || ch.length > MAX_STRING_LENGTH || DANGEROUS_KEYS.has(ch)) {
        throw new Error(`Connection "${connName}" has an invalid channel name.`);
      }
    }
  }
  return true;
}

/**
 * Decode and verify ESTAC bytes in one go: enforce a size cap up front, decode,
 * then enforce the conversation structure. Throws on any violation.
 */
function decodeEstac(data) {
  const bytes = toUint8(data);
  if (bytes.byteLength === 0) {
    throw new Error("ESTAC data is empty.");
  }
  if (bytes.byteLength > MAX_ESTAC_FILE_SIZE) {
    throw new Error(`ESTAC data too large (${bytes.byteLength} bytes, limit ${MAX_ESTAC_FILE_SIZE}).`);
  }
  let decoded;
  try {
    decoded = decode(bytes);
  } catch (error) {
    throw new Error(`ESTAC data is not valid msgpack: ${error.message}`);
  }
  assertValidEstacConv(decoded);
  return decoded;
}

// Path for app-specific data
const userDataPath = path.join(app.getPath('temp'), "simp2p");

/**
 * Validate the identity fields used to build ESTAC file names. conv_id arrives
 * over IPC from a renderer, so it must be a non-negative safe integer: anything
 * else (strings with "../", floats, huge values) could escape the estac folder
 * via path normalization or poison logs with embedded newlines.
 */
function assertSafeEstacIdentity(conv_info) {
  if (conv_info === null || typeof conv_info !== "object") {
    throw new Error("ESTAC conversation info must be an object.");
  }
  if (!Number.isSafeInteger(conv_info.conv_id) || conv_info.conv_id < 0) {
    throw new Error("Invalid ESTAC conv_id: must be a non-negative safe integer.");
  }
  if (typeof conv_info.isoffer !== "boolean") {
    throw new Error("Invalid ESTAC isoffer: must be a boolean.");
  }
}

async function createEstacFile(conv_info) {
  assertSafeEstacIdentity(conv_info);
  logToFile(`[estac_file_ops.cjs]: Creating ESTAC file for conv_id ${conv_info.conv_id}`, "Log");
  const targetFilePath = path.join(userDataPath, "estac", `${conv_info.isoffer ? "offer" : "answer"}${conv_info.conv_id}`);
  const serializedData = encode(conv_info);
  try {
    fs.mkdirSync(path.dirname(targetFilePath), { recursive: true });
    fs.writeFileSync(targetFilePath, serializedData);
    logToFile(`[estac_file_ops.cjs]: ESTAC file for ${conv_info.conv_id} created at ${targetFilePath}`, "Log");
    return targetFilePath;
  } catch (error) {
    logToFile(`[estac_file_ops.cjs]: Error creating ESTAC file for ${conv_info.conv_id} (${error})`, "Error");
    throw error;
  }
}

async function receiveEstacUrl(file_url) {
  logToFile(`[estac_file_ops.cjs]: Receiving ESTAC file from URI: ${file_url}`, "Log");

  // A dropped uri-list may contain several URIs, one per line; take the first.
  const firstUri = String(file_url).split(/\r?\n/).map(s => s.trim()).find(s => s.length > 0);
  if (!firstUri) {
    throw new Error(`Empty ESTAC URI: ${file_url}`);
  }

  // Only accept local file:// URIs. Fetching remote URLs (http/https/...) from
  // the main process would let a drag/drop source trigger requests to arbitrary
  // hosts (SSRF) and is unnecessary because ESTAC exchange is file-based.
  let parsed;
  try {
    parsed = new URL(firstUri);
  } catch (error) {
    throw new Error(`Invalid ESTAC URI: ${firstUri} (${error.message})`);
  }
  if (parsed.protocol !== "file:") {
    throw new Error(`Unsupported ESTAC URI scheme "${parsed.protocol}": only local file:// is allowed.`);
  }

  let targetPath;
  try {
    targetPath = fileURLToPath(parsed);
  } catch (error) {
    throw new Error(`Invalid file URI: ${firstUri} (${error.message})`);
  }

  const stat = fs.statSync(targetPath);
  if (!stat.isFile()) {
    throw new Error(`ESTAC URI does not point to a file: ${firstUri}`);
  }
  if (stat.size > MAX_ESTAC_FILE_SIZE) {
    throw new Error(`ESTAC file too large (${stat.size} bytes, limit ${MAX_ESTAC_FILE_SIZE}).`);
  }

  const data = fs.readFileSync(targetPath);
  return decodeEstac(data);
}

async function receiveEstacBuffer(file_buffer) {
  logToFile(`[estac_file_ops.cjs]: Receiving ESTAC file ${file_buffer.name}`, "Log");
  return decodeEstac(file_buffer.data);
}

async function clearEstacFiles() {
  logToFile(`[estac_file_ops.cjs]: Clearing ESTAC files...`, "Log");
  const estacDir = path.join(userDataPath, "estac");
  try {
    fs.rmSync(estacDir, { recursive: true });
  } catch (error) {
    logToFile(`[estac_file_ops.cjs]: Error clearing ESTAC files (${error})`, "Error");
    throw error;
  }
}

async function removeEstacFile(conn_id) {
  if (!Number.isSafeInteger(conn_id) || conn_id < 0) {
    throw new Error("Invalid ESTAC conn_id: must be a non-negative safe integer.");
  }
  const target_path = path.join(userDataPath, "estac", `local${conn_id}`);
  logToFile(`[estac_file_ops.cjs]: Removing ESTAC file at path: ${target_path}`, "Log");
  try {
    fs.rmSync(target_path, { recursive: true });
  } catch (error) {
    logToFile(`[estac_file_ops.cjs]: Error clearing ESTAC files (${error})`, "Error");
    throw error;
  }
}

function encodeData(data) {
  return encode(data);
}

function decodeData(data) {
  // Enforce size + structure on any ESTAC bytes decoded through the IPC bridge
  // (e.g. the bootstrap-channel payload decoded in rtc_host.cjs).
  return decodeEstac(data);
}

module.exports = { createEstacFile, clearEstacFiles, receiveEstacBuffer, receiveEstacUrl, removeEstacFile, encodeData, decodeData };
