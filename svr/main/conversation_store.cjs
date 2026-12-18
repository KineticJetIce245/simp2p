const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");

const MAX_CONVERSATIONS = 100;
const MAX_MESSAGES_PER_CONVERSATION = 2000;
const MAX_TEXT_LENGTH = 64 * 1024;
const MAX_NAME_LENGTH = 255;
const MAX_PATH_LENGTH = 4096;
const MAX_ERROR_LENGTH = 500;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

const ACTIVE_FILE_STATES = new Set([
  "waiting",
  "invited",
  "prompting",
  "accepted",
  "sending",
  "receiving",
]);
const FILE_STATES = new Set([
  ...ACTIVE_FILE_STATES,
  "completed",
  "cancelled",
  "failed",
]);

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function cleanText(value, maxLength) {
  if (typeof value !== "string" || hasControlChars(value)) return null;
  return value.slice(0, maxLength);
}

function cleanNumber(value, fallback = 0) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeTextMessage(msg) {
  if (typeof msg.id !== "string" || msg.id.length === 0 || msg.id.length > 160) return null;
  const text = cleanText(msg.text, MAX_TEXT_LENGTH);
  if (text === null || text.length === 0) return null;
  const time = cleanText(msg.time, 64) ?? "";
  return {
    id: msg.id,
    time,
    text,
    isLocal: msg.isLocal === true,
  };
}

function normalizeFileMessage(msg, forLoad) {
  if (typeof msg.transfer_id !== "string" || msg.transfer_id.length === 0 || msg.transfer_id.length > 80) {
    return null;
  }
  let state = typeof msg.state === "string" && FILE_STATES.has(msg.state) ? msg.state : "failed";
  let error = cleanText(msg.error, MAX_ERROR_LENGTH) ?? "";
  if (forLoad && ACTIVE_FILE_STATES.has(state)) {
    state = "failed";
    error = "Interrupted by app restart";
  }
  return {
    id: `file-${msg.transfer_id}`,
    kind: "file",
    transfer_id: msg.transfer_id,
    direction: msg.direction === "receive" ? "receive" : "send",
    state,
    name: cleanText(msg.name, MAX_NAME_LENGTH) || "file",
    total: cleanNumber(msg.total),
    transferred: cleanNumber(msg.transferred),
    error,
    path: cleanText(msg.path, MAX_PATH_LENGTH) ?? "",
    isLocal: msg.isLocal === true,
    time: cleanText(msg.time, 64) ?? "",
    speed: state === "failed" || state === "cancelled" || state === "completed" ? 0 : cleanNumber(msg.speed),
    progressAt: cleanNumber(msg.progressAt),
  };
}

function normalizeHistory(history, forLoad) {
  if (!Array.isArray(history)) return [];
  const clean = [];
  for (const raw of history.slice(-MAX_MESSAGES_PER_CONVERSATION)) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const msg = raw.kind === "file" ? normalizeFileMessage(raw, forLoad) : normalizeTextMessage(raw);
    if (msg) clean.push(msg);
  }
  return clean.slice(-MAX_MESSAGES_PER_CONVERSATION);
}

function normalizeConversation(raw, forLoad, seenIds) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!Number.isSafeInteger(raw.id) || raw.id < 0 || seenIds.has(raw.id)) return null;
  const name = cleanText(raw.name, MAX_NAME_LENGTH) || "New Chat";
  const state =
    forLoad
      ? "disconnected"
      : raw.state === "connected" || raw.state === "connecting" || raw.state === "disconnected"
        ? raw.state
        : "disconnected";
  seenIds.add(raw.id);
  return {
    id: raw.id,
    name,
    state,
    createdAt: cleanNumber(raw.createdAt),
    updatedAt: cleanNumber(raw.updatedAt),
    unread: Math.min(9999, Math.floor(cleanNumber(raw.unread))),
    history: normalizeHistory(raw.history, forLoad),
  };
}

/**
 * Rebuild only known fields from untrusted/old snapshots. On load, live RTC
 * states are forced to disconnected and interrupted transfers are failed.
 */
function sanitizeConversations(raw, forLoad = false) {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set();
  const clean = [];
  for (const entry of raw) {
    if (clean.length >= MAX_CONVERSATIONS) break;
    const conv = normalizeConversation(entry, forLoad, seenIds);
    if (conv) clean.push(conv);
  }
  return clean;
}

function createConversationStore({ filePath, debounceMs = 250, onLog = () => {} }) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("A conversation file path is required.");
  }
  let pending = null;
  let timer = null;
  let writeChain = Promise.resolve();

  async function writeSnapshot(conversations) {
    const clean = sanitizeConversations(conversations, false);
    const json = JSON.stringify({ version: 1, conversations: clean });
    if (Buffer.byteLength(json, "utf8") > MAX_SNAPSHOT_BYTES) {
      throw new Error("Conversation snapshot exceeds the 8 MiB limit.");
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      await fs.writeFile(tempPath, json, "utf8");
      await fs.rename(tempPath, filePath);
    } catch (error) {
      try {
        await fs.unlink(tempPath);
      } catch {
        // The temp file may not exist if writeFile itself failed.
      }
      throw error;
    }
    return clean.length;
  }

  function queuePending() {
    if (pending === null) return;
    const snapshot = pending;
    pending = null;
    const task = writeChain.then(() => writeSnapshot(snapshot));
    writeChain = task.catch((error) => {
      onLog(`Unable to save conversations: ${error.message}`);
    });
  }

  async function load() {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      return sanitizeConversations(parsed?.conversations ?? [], true);
    } catch (error) {
      if (error.code !== "ENOENT") {
        onLog(`Unable to load conversations: ${error.message}`);
      }
      return [];
    }
  }

  function scheduleSave(conversations) {
    pending = sanitizeConversations(conversations, false);
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      queuePending();
    }, debounceMs);
  }

  async function flush() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending !== null) {
      const snapshot = pending;
      pending = null;
      const task = writeChain.then(() => writeSnapshot(snapshot));
      writeChain = task.catch((error) => {
        onLog(`Unable to save conversations: ${error.message}`);
      });
    }
    await writeChain;
  }

  return { load, scheduleSave, flush };
}

module.exports = {
  createConversationStore,
  sanitizeConversations,
  MAX_CONVERSATIONS,
  MAX_MESSAGES_PER_CONVERSATION,
  MAX_TEXT_LENGTH,
  MAX_SNAPSHOT_BYTES,
};
