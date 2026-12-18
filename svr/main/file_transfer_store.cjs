const fs = require("fs/promises");
const path = require("path");
const { createHash, randomUUID } = require("crypto");

// Files are streamed in 256 KiB chunks over the RTC file data channel.
const MAX_FILE_CHUNK_SIZE = 256 * 1024;
const MAX_FILE_SIZE = 64 * 1024 * 1024 * 1024; // 64 GiB

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Turn an incoming peer-supplied name into a safe default filename only.
 * The actual destination is always chosen by the local user through the save dialog.
 */
function sanitizeFileName(name) {
  if (typeof name !== "string") {
    throw new Error("File name must be a string.");
  }
  let safe = name
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .split("")
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f || '<>:"/\\|?*'.includes(ch) ? "_" : ch;
    })
    .join("")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!safe || safe === "." || safe === "..") {
    safe = "received-file";
  }
  if (WINDOWS_RESERVED_NAMES.test(safe)) {
    safe = `_${safe}`;
  }
  return safe.slice(0, 160);
}

function assertIncomingMetadata(meta) {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    throw new Error("File metadata must be an object.");
  }
  if (
    typeof meta.name !== "string" ||
    meta.name.length === 0 ||
    meta.name.length > 255 ||
    hasControlChars(meta.name)
  ) {
    throw new Error("File name is invalid.");
  }
  if (!Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > MAX_FILE_SIZE) {
    throw new Error("File size is invalid.");
  }
  return { name: meta.name, size: meta.size };
}

function toBytes(chunk) {
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new Error("File chunk must be binary data.");
}

async function defaultGetAvailableBytes(directory) {
  const stats = await fs.statfs(directory);
  return stats.bavail * stats.bsize;
}

/**
 * Stores incoming files in the main process. Each transfer writes to a unique
 * temp file beside the user-selected destination and is renamed only after the
 * complete file has been received and flushed.
 */
function createIncomingFileStore({
  dialog,
  getDownloadsPath,
  getParentWindow = () => null,
  getAvailableBytes = defaultGetAvailableBytes,
  onLog = () => {},
}) {
  if (!dialog || typeof dialog.showSaveDialog !== "function") {
    throw new Error("A dialog implementation is required.");
  }
  if (typeof getDownloadsPath !== "function") {
    throw new Error("A downloads path provider is required.");
  }

  const sessions = new Map();
  let dialogQueue = Promise.resolve();

  function showSaveDialog(options) {
    const run = dialogQueue.then(async () => {
      const parentWindow = getParentWindow();
      return parentWindow
        ? await dialog.showSaveDialog(parentWindow, options)
        : await dialog.showSaveDialog(options);
    });
    dialogQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function openIncoming(meta) {
    const { name, size } = assertIncomingMetadata(meta);
    const safeName = sanitizeFileName(name);
    const defaultPath = path.join(getDownloadsPath(), safeName);
    const options = {
      title: "Save received file",
      defaultPath,
      buttonLabel: "Save",
    };
    // Native save dialogs cannot safely overlap; parallel invitations queue here.
    const result = await showSaveDialog(options);

    if (!result || result.canceled || typeof result.filePath !== "string" || result.filePath.length === 0) {
      return { accepted: false, reason: "cancelled" };
    }

    const finalPath = path.resolve(result.filePath);
    let availableBytes = null;
    try {
      availableBytes = await getAvailableBytes(path.dirname(finalPath));
    } catch (error) {
      onLog(`Unable to check free disk space: ${error.code ?? "unknown error"}`);
    }
    if (Number.isFinite(availableBytes) && availableBytes < size) {
      throw new Error("Not enough free disk space at the destination.");
    }
    const tempPath = `${finalPath}.part-${randomUUID()}`;
    let handle;
    try {
      handle = await fs.open(tempPath, "wx");
    } catch (error) {
      onLog(`Unable to create the temporary destination file: ${error.code ?? "unknown error"}`);
      throw new Error("Unable to create the destination file.");
    }

    const sessionId = randomUUID();
    sessions.set(sessionId, {
      finalPath,
      tempPath,
      handle,
      expectedSize: size,
      written: 0,
      closed: false,
      queue: Promise.resolve(),
      hash: createHash("sha256"),
    });
    return { accepted: true, session_id: sessionId };
  }

  async function writeChunk(sessionId, chunk) {
    if (typeof sessionId !== "string") {
      throw new Error("Transfer session id is invalid.");
    }
    const session = sessions.get(sessionId);
    if (!session) {
      throw new Error("Transfer session not found.");
    }
    const bytes = toBytes(chunk);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_CHUNK_SIZE) {
      throw new Error("File chunk size is invalid.");
    }

    // Every chunk is copied to a standalone Buffer because the IPC-backed
    // ArrayBuffer must not be retained past this call.
    const buffer = Buffer.from(bytes);
    const task = session.queue.then(async () => {
      if (session.closed) {
        throw new Error("Transfer session is closed.");
      }
      if (session.written + buffer.length > session.expectedSize) {
        throw new Error("Received file exceeds the declared size.");
      }
      let consumed = 0;
      while (consumed < buffer.length) {
        const { bytesWritten } = await session.handle.write(
          buffer,
          consumed,
          buffer.length - consumed,
          session.written + consumed,
        );
        if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
          throw new Error("Failed to write received file data.");
        }
        consumed += bytesWritten;
      }
      session.written += buffer.length;
      session.hash.update(buffer);
      return session.written;
    });
    session.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return await task;
  }

  async function finishIncoming(sessionId, expectedSha256) {
    if (
      typeof expectedSha256 !== "string" ||
      !/^[0-9a-f]{64}$/i.test(expectedSha256)
    ) {
      throw new Error("Invalid file checksum.");
    }
    const session = sessions.get(sessionId);
    if (!session) {
      throw new Error("Transfer session not found.");
    }
    await session.queue;
    if (session.closed) {
      throw new Error("Transfer session is closed.");
    }
    if (session.written !== session.expectedSize) {
      throw new Error(`Received file is incomplete (${session.written}/${session.expectedSize} bytes).`);
    }
    await session.handle.close();
    session.closed = true;
    const actualSha256 = session.hash.digest("hex");
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      sessions.delete(sessionId);
      try {
        await fs.unlink(session.tempPath);
      } catch (error) {
        if (error.code !== "ENOENT") {
          onLog(`Unable to remove a checksum-mismatched received file: ${error.code ?? "unknown error"}`);
        }
      }
      throw new Error("File checksum mismatch.");
    }
    await fs.rename(session.tempPath, session.finalPath);
    sessions.delete(sessionId);
    return { path: session.finalPath, size: session.written, sha256: actualSha256 };
  }

  async function abortIncoming(sessionId) {
    if (typeof sessionId !== "string") {
      return { discarded: false };
    }
    const session = sessions.get(sessionId);
    if (!session) {
      return { discarded: false };
    }
    sessions.delete(sessionId);
    await session.queue;
    try {
      if (!session.closed) {
        await session.handle.close();
        session.closed = true;
      }
    } catch (error) {
      onLog(`Unable to close an incomplete received file handle: ${error.code ?? "unknown error"}`);
    }
    try {
      await fs.unlink(session.tempPath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        onLog(`Unable to remove an incomplete received file: ${error.code ?? "unknown error"}`);
      }
    }
    return { discarded: true };
  }

  async function abortAllIncoming() {
    const ids = [...sessions.keys()];
    await Promise.allSettled(ids.map((id) => abortIncoming(id)));
    return { discarded: ids.length };
  }

  function hasActiveSessions() {
    return sessions.size > 0;
  }

  return {
    openIncoming,
    writeChunk,
    finishIncoming,
    abortIncoming,
    abortAllIncoming,
    hasActiveSessions,
  };
}

module.exports = {
  createIncomingFileStore,
  sanitizeFileName,
  MAX_FILE_CHUNK_SIZE,
  MAX_FILE_SIZE,
};
