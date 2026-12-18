const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const { logToFile } = require("./svr/main/logger.cjs");
const { createEstacFile, clearEstacFiles, receiveEstacBuffer, receiveEstacUrl, encodeData, decodeData } = require("./svr/main/estac_file_ops.cjs");
const { createIncomingFileStore, MAX_FILE_CHUNK_SIZE, MAX_FILE_SIZE } = require("./svr/main/file_transfer_store.cjs");
const { createConversationStore } = require("./svr/main/conversation_store.cjs");
const { createHash, randomUUID } = require("crypto");
const path = require("path");

// Dev-only helpers (hot reload, devtools) must never run in a production build.
if (process.env.VITE_DEV) {
  require("electron-reload")(__dirname, {
    electron: path.join(__dirname, "node_modules", ".bin", "electron"),
  });
}

const RTC_HOST_REPLY_TIMEOUT_MS = 60 * 1000;
const FILE_IPC_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CHAT_MESSAGE_BYTES = 64 * 1024;
const dragIconPath = app.isPackaged
  ? path.join(process.resourcesPath, "dragclick.png")
  : path.join(__dirname, "svr", "assets", "icon", "dragclick.png");

let rtc_host = null;
let mainWindow = null;
let conversationStore = null;
const sendFileHashes = new Map(); // transfer_id -> incremental SHA-256 while chunks pass through

const incomingFiles = createIncomingFileStore({
  dialog,
  getDownloadsPath: () => app.getPath("downloads"),
  getParentWindow: () => mainWindow,
  onLog: (message) => logToFile(`[Main]: ${message}`, "Warn"),
});

function assertSafeConvId(conv_id) {
  if (!Number.isSafeInteger(conv_id) || conv_id < 0) {
    throw new Error("Invalid conversation id.");
  }
}

function assertTransferId(transfer_id) {
  if (
    typeof transfer_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transfer_id)
  ) {
    throw new Error("Invalid file transfer id.");
  }
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertFileMetadata(meta) {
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

function toUint8Array(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

// The only WebContents allowed to use our IPC handlers. Populated as each
// window is created. Anything else (a compromised/injected frame, a devtools
// console, a stray window) is rejected before its message is acted on.
const trustedWebContents = new Set();

function assertTrustedSender(event, expectHost = false) {
  const sender = event.sender;
  if (expectHost) {
    if (!rtc_host || sender !== rtc_host.webContents) {
      throw new Error("IPC reply from an untrusted rtc_host sender was rejected.");
    }
    return;
  }
  if (!trustedWebContents.has(sender)) {
    throw new Error("IPC call from an untrusted sender was rejected.");
  }
}

function hardenWebContents(wc) {
  // The app has no legitimate popups or in-page navigations: deny both so a
  // compromised renderer cannot open new windows or navigate to other content.
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event) => event.preventDefault());
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1000,
    height: 820,
    minWidth: 500,
    minHeight: 400,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    }
  });
  mainWindow = win;
  trustedWebContents.add(win.webContents);
  hardenWebContents(win.webContents);

  if (process.env.VITE_DEV) {
    win.loadURL("http://localhost:5173");

  } else {
    win.loadFile("compiled/index.html")
      .then(() => console.log("Loaded main.html"))
      .catch(err => console.error("Failed to load main.html:", err));
  }

  if (process.env.VITE_DEV) {
    win.webContents.openDevTools();
  }

  win.removeMenu();

  const webContents = win.webContents;
  win.on("closed", () => {
    trustedWebContents.delete(webContents);
    sendFileHashes.clear();
    if (mainWindow === win) {
      mainWindow = null;
    }
    if (process.platform !== "darwin") {
      clearEstacFiles();
      Promise.allSettled([
        incomingFiles.abortAllIncoming(),
        conversationStore ? conversationStore.flush() : Promise.resolve(),
      ]).finally(() => app.quit());
    }
  });
}

app.whenReady().then(() => {
  conversationStore = createConversationStore({
    filePath: path.join(app.getPath("userData"), "conversations.json"),
    onLog: (message) => logToFile(`[Main]: ${message}`, "Warn"),
  });

  createMainWindow();

  rtc_host = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    }
  });
  trustedWebContents.add(rtc_host.webContents);
  hardenWebContents(rtc_host.webContents);
  rtc_host.loadFile(`svr/rtc/rtc_host.html`);
  logToFile("[Main]: Application is ready.");

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

ipcMain.handle("logger-log-message", async (event, message) => {
  assertTrustedSender(event);
  logToFile(message, "Log");
});

ipcMain.handle("logger-warn-message", async (event, message) => {
  assertTrustedSender(event);
  logToFile(message, "Warn");
});

ipcMain.handle("logger-error-message", async (event, message) => {
  assertTrustedSender(event);
  logToFile(message, "Error");
});

ipcMain.handle("estac-create-estac-file", async (event, conv_info) => {
  assertTrustedSender(event);
  const targetPath = await createEstacFile(conv_info); // validates conv_info first
  logToFile(`[Main]: ESTAC file for conv_id ${conv_info.conv_id} created at path: ${targetPath}`);
  return targetPath;
});

ipcMain.on("estac-drag-start", (event, file_path) => {
  assertTrustedSender(event);
  event.sender.startDrag({
    file: file_path,
    icon: dragIconPath,
  });
});

ipcMain.handle("estac-drop-url", async (event, file_url) => {
  assertTrustedSender(event);
  return await receiveEstacUrl(file_url);
});

ipcMain.handle("estac-drop-buffer", async (event, file_path) => {
  assertTrustedSender(event);
  return await receiveEstacBuffer(file_path);
});

ipcMain.handle("estac-encode", async (event, data) => {
  assertTrustedSender(event);
  return encodeData(data);
});

ipcMain.handle("estac-decode", async (event, data) => {
  assertTrustedSender(event);
  return decodeData(data);
});

/**
 * Proxy a renderer request to the hidden rtc_host window and resolve with its
 * reply. Each hop uses an unpredictable reply channel (crypto.randomUUID) so
 * other windows cannot guess or spoof it, and a timeout guarantees the promise
 * settles and the temporary IPC listener is removed even if rtc_host stalls.
 */
function proxyToRtcHostWithTimeout(timeoutMs, requestChannel, ...args) {
  return new Promise((resolve, reject) => {
    if (!rtc_host || rtc_host.isDestroyed() || rtc_host.webContents.isDestroyed()) {
      reject(new Error("rtc_host window is not available."));
      return;
    }
    const replyChannel = `${requestChannel}-reply-${randomUUID()}`;
    let settled = false;
    const cleanup = () => {
      ipcMain.removeListener(replyChannel, onReply);
      clearTimeout(timer);
    };
    const onReply = (event, result) => {
      try {
        assertTrustedSender(event, true);
      } catch (error) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(error);
        }
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      if (result.success) resolve(result.data);
      else reject(new Error(result.error));
    };
    ipcMain.on(replyChannel, onReply);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for rtc_host reply on ${requestChannel}.`));
    }, timeoutMs);
    rtc_host.webContents.send(requestChannel, replyChannel, ...args);
  });
}

function proxyToRtcHost(requestChannel, ...args) {
  return proxyToRtcHostWithTimeout(RTC_HOST_REPLY_TIMEOUT_MS, requestChannel, ...args);
}

ipcMain.handle("rtchost-bstrap-conv", async (event, conv_id) => {
  assertTrustedSender(event);
  if (conv_id !== undefined) assertSafeConvId(conv_id);
  return proxyToRtcHost("rtchost-on-bstrap-conv-request", conv_id);
});

ipcMain.handle("rtchost-bstrap-conv-answer", async (event, conv_info) => {
  assertTrustedSender(event);
  return proxyToRtcHost("rtchost-on-bstrap-conv-answer-request", conv_info);
});

ipcMain.handle("rtchost-load-estac", async (event, conn_info) => {
  assertTrustedSender(event);
  return proxyToRtcHost("rtchost-on-load-estac-request", conn_info);
});

ipcMain.handle("rtchost-new-connection", async (event, conv_id, channel_type) => {
  assertTrustedSender(event);
  return proxyToRtcHost("rtchost-on-new-conn-request", conv_id, channel_type);
});

ipcMain.handle("rtchost-send-chat-message", async (event, conv_id, text) => {
  assertTrustedSender(event);
  assertSafeConvId(conv_id);
  if (
    typeof text !== "string" ||
    text.trim().length === 0 ||
    Buffer.byteLength(text, "utf8") > MAX_CHAT_MESSAGE_BYTES
  ) {
    throw new Error("Invalid chat message.");
  }
  return proxyToRtcHost("rtchost-on-send-chat-request", conv_id, text);
});

ipcMain.handle("rtchost-file-send-begin", async (event, conv_id, meta) => {
  assertTrustedSender(event);
  assertSafeConvId(conv_id);
  const safeMeta = assertFileMetadata(meta);
  const result = await proxyToRtcHostWithTimeout(
    FILE_IPC_TIMEOUT_MS,
    "rtchost-on-file-send-begin-request",
    conv_id,
    safeMeta,
  );
  if (result && typeof result.transfer_id === "string") {
    sendFileHashes.set(result.transfer_id, createHash("sha256"));
  }
  return result;
});

ipcMain.handle("rtchost-file-send-chunk", async (event, transfer_id, chunk) => {
  assertTrustedSender(event);
  assertTransferId(transfer_id);
  const bytes = toUint8Array(chunk);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_CHUNK_SIZE) {
    throw new Error("Invalid file chunk.");
  }
  const hash = sendFileHashes.get(transfer_id);
  if (hash) {
    hash.update(bytes);
  }
  return proxyToRtcHost("rtchost-on-file-send-chunk-request", transfer_id, chunk);
});

ipcMain.handle("rtchost-file-send-end", async (event, transfer_id) => {
  assertTrustedSender(event);
  assertTransferId(transfer_id);
  const hash = sendFileHashes.get(transfer_id) ?? createHash("sha256");
  sendFileHashes.delete(transfer_id);
  const sha256 = hash.digest("hex");
  return proxyToRtcHostWithTimeout(
    FILE_IPC_TIMEOUT_MS,
    "rtchost-on-file-send-end-request",
    transfer_id,
    sha256,
  );
});

ipcMain.handle("rtchost-file-send-cancel", async (event, transfer_id) => {
  assertTrustedSender(event);
  assertTransferId(transfer_id);
  sendFileHashes.delete(transfer_id);
  return proxyToRtcHost("rtchost-on-file-send-cancel-request", transfer_id);
});

ipcMain.handle("rtchost-file-invite-accept", async (event, transfer_id) => {
  assertTrustedSender(event);
  assertTransferId(transfer_id);
  return proxyToRtcHostWithTimeout(
    FILE_IPC_TIMEOUT_MS,
    "rtchost-on-file-invite-accept-request",
    transfer_id,
  );
});

ipcMain.handle("rtchost-file-invite-decline", async (event, transfer_id) => {
  assertTrustedSender(event);
  assertTransferId(transfer_id);
  return proxyToRtcHost("rtchost-on-file-invite-decline-request", transfer_id);
});

ipcMain.handle("rtchost-close-conversation", async (event, conv_id) => {
  assertTrustedSender(event);
  assertSafeConvId(conv_id);
  return proxyToRtcHost("rtchost-on-close-conversation-request", conv_id);
});

ipcMain.handle("conversations-load", async (event) => {
  assertTrustedSender(event);
  if (!conversationStore) return [];
  return await conversationStore.load();
});

ipcMain.handle("conversations-save", async (event, conversations) => {
  assertTrustedSender(event);
  if (!conversationStore) {
    throw new Error("Conversation store is not ready.");
  }
  conversationStore.scheduleSave(conversations);
  return { scheduled: true };
});

const ALLOWED_RTC_EVENTS = new Set([
  "conversation-ready",
  "conversation-state",
  "chat-message",
  "file-transfer",
]);

ipcMain.on("rtchost-event", (event, payload) => {
  try {
    assertTrustedSender(event, true);
  } catch (error) {
    logToFile(`[Main]: Rejected rtc_host event: ${error.message}`, "Warn");
    return;
  }
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !ALLOWED_RTC_EVENTS.has(payload.type)
  ) {
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return;
  }
  mainWindow.webContents.send("rtchost-event", payload);
});

ipcMain.handle("file-incoming-open", async (event, meta) => {
  assertTrustedSender(event, true);
  return await incomingFiles.openIncoming(meta);
});

ipcMain.handle("file-incoming-write", async (event, session_id, chunk) => {
  assertTrustedSender(event, true);
  return await incomingFiles.writeChunk(session_id, chunk);
});

ipcMain.handle("file-incoming-finish", async (event, session_id, expected_sha256) => {
  assertTrustedSender(event, true);
  return await incomingFiles.finishIncoming(session_id, expected_sha256);
});

ipcMain.handle("file-incoming-abort", async (event, session_id) => {
  assertTrustedSender(event, true);
  return await incomingFiles.abortIncoming(session_id);
});
