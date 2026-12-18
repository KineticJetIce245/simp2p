const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("logger", {
  logMessage: (message) => {
    console.log("Preload log:", message);
    ipcRenderer.invoke("logger-log-message", message);
  },
  warnMessage: (message) => {
    console.warn("Preload warn:", message);
    ipcRenderer.invoke("logger-warn-message", message);
  },
  errorMessage: (message) => {
    console.error("Preload error:", message);
    ipcRenderer.invoke("logger-error-message", message);
  },
});

function registerRequestHandler(channel, callback) {
  if (typeof callback !== "function") {
    throw new TypeError(`Request handler for ${channel} must be a function.`);
  }
  ipcRenderer.on(channel, async (_event, reply, ...args) => {
    try {
      const result = await callback(...args);
      ipcRenderer.send(reply, { success: true, data: result });
    } catch (error) {
      ipcRenderer.send(reply, { success: false, error: error?.message ?? String(error) });
    }
  });
}

contextBridge.exposeInMainWorld("rtchost", {
  // rtc_host window side: main proxies UI requests here.
  onBstrapConvRequest: (callback) =>
    registerRequestHandler("rtchost-on-bstrap-conv-request", callback),
  onBstrapConvAnswerRequest: (callback) =>
    registerRequestHandler("rtchost-on-bstrap-conv-answer-request", callback),
  onLoadSdpAndIcesRequest: (callback) =>
    registerRequestHandler("rtchost-on-load-estac-request", callback),
  onNewConnRequest: (callback) =>
    registerRequestHandler("rtchost-on-new-conn-request", callback),
  onSendChatRequest: (callback) =>
    registerRequestHandler("rtchost-on-send-chat-request", callback),
  onFileSendBeginRequest: (callback) =>
    registerRequestHandler("rtchost-on-file-send-begin-request", callback),
  onFileSendChunkRequest: (callback) =>
    registerRequestHandler("rtchost-on-file-send-chunk-request", callback),
  onFileSendEndRequest: (callback) =>
    registerRequestHandler("rtchost-on-file-send-end-request", callback),
  onFileSendCancelRequest: (callback) =>
    registerRequestHandler("rtchost-on-file-send-cancel-request", callback),
  onFileInviteAcceptRequest: (callback) =>
    registerRequestHandler("rtchost-on-file-invite-accept-request", callback),
  onFileInviteDeclineRequest: (callback) =>
    registerRequestHandler("rtchost-on-file-invite-decline-request", callback),
  onCloseConversationRequest: (callback) =>
    registerRequestHandler("rtchost-on-close-conversation-request", callback),
  emitEvent: (payload) => ipcRenderer.send("rtchost-event", payload),

  // Main window side: UI calls.
  bstrapConv: (conv_id) => ipcRenderer.invoke("rtchost-bstrap-conv", conv_id),
  bstrapConvAnswer: (conv_info) =>
    ipcRenderer.invoke("rtchost-bstrap-conv-answer", conv_info),
  loadSdpAndIces: (conn_info) =>
    ipcRenderer.invoke("rtchost-load-estac", conn_info),
  newConnection: (conv_id, channel_type) =>
    ipcRenderer.invoke("rtchost-new-connection", conv_id, channel_type),
  sendChatMessage: (conv_id, text) =>
    ipcRenderer.invoke("rtchost-send-chat-message", conv_id, text),
  beginFileSend: (conv_id, meta) =>
    ipcRenderer.invoke("rtchost-file-send-begin", conv_id, meta),
  sendFileChunk: (transfer_id, chunk) =>
    ipcRenderer.invoke("rtchost-file-send-chunk", transfer_id, chunk),
  endFileSend: (transfer_id) =>
    ipcRenderer.invoke("rtchost-file-send-end", transfer_id),
  cancelFileSend: (transfer_id) =>
    ipcRenderer.invoke("rtchost-file-send-cancel", transfer_id),
  acceptFileInvite: (transfer_id) =>
    ipcRenderer.invoke("rtchost-file-invite-accept", transfer_id),
  declineFileInvite: (transfer_id) =>
    ipcRenderer.invoke("rtchost-file-invite-decline", transfer_id),
  closeConversation: (conv_id) =>
    ipcRenderer.invoke("rtchost-close-conversation", conv_id),
  onEvent: (callback) => {
    if (typeof callback !== "function") {
      return () => {};
    }
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("rtchost-event", listener);
    return () => ipcRenderer.removeListener("rtchost-event", listener);
  },
});

contextBridge.exposeInMainWorld("incomingFiles", {
  open: (meta) => ipcRenderer.invoke("file-incoming-open", meta),
  write: (session_id, chunk) => ipcRenderer.invoke("file-incoming-write", session_id, chunk),
  finish: (session_id, sha256) =>
    ipcRenderer.invoke("file-incoming-finish", session_id, sha256),
  abort: (session_id) => ipcRenderer.invoke("file-incoming-abort", session_id),
});

contextBridge.exposeInMainWorld("conversations", {
  load: () => ipcRenderer.invoke("conversations-load"),
  save: (conversations) => ipcRenderer.invoke("conversations-save", conversations),
});

contextBridge.exposeInMainWorld("estac", {
  createEstacFile: (connection_info) => { return ipcRenderer.invoke("estac-create-estac-file", connection_info); },
  dragStart: (file_path) => ipcRenderer.send("estac-drag-start", file_path),
  dropUrl: (file_url) => ipcRenderer.invoke("estac-drop-url", file_url),
  dropBuffer: (file_buffer) => ipcRenderer.invoke("estac-drop-buffer", file_buffer),
  encode: (data) => { return ipcRenderer.invoke("estac-encode", data) },
  decode: (data) => { return ipcRenderer.invoke("estac-decode", data) },
});
