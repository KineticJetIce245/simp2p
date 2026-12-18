window.logger.logMessage("[RTC Host]: rtc_host module loaded.");
/**
 * General Strucutre of conversation and 
 * conv_table: {
 *   conv_id1: conversation1,
 *   conv_id2: conversation2,
 *   ...
 * }
 *
 * conversation: {
 *   name: name,
 *   connections: {
 *     connection1_name: connection1,
 *     connection2_name: connection2,
 *    ...
 *   }
 * }
 *
 * connection: {
 *   rtcpc: RTCPeerConnection,
 *   sdp: sdp,
 *   ices: [ice1, ice2, ...],
 *   channels: {
 *     channel1_name: channel1, 
 *     channel2_name: channel2,
 *     ...
 *   }
 * }
 *
 */

const ICESERVERURLS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.l.google.com:5349" },
  { urls: "stun:stun1.l.google.com:3478" },
  { urls: "stun:stun1.l.google.com:5349" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:5349" },
  { urls: "stun:stun3.l.google.com:3478" },
  { urls: "stun:stun3.l.google.com:5349" },
  { urls: "stun:stun4.l.google.com:19302" },
  { urls: "stun:stun4.l.google.com:5349" }
];
let conv_table = {}; // Stores active conversations

const MAX_CHAT_MESSAGE_BYTES = 64 * 1024;
const FILE_CHUNK_SIZE = 256 * 1024;
const MAX_FILE_SIZE = 64 * 1024 * 1024 * 1024; // 64 GiB
const FILE_BUFFER_HIGH_WATER = 8 * 1024 * 1024;
const FILE_BUFFER_LOW_WATER = 2 * 1024 * 1024;
const PROGRESS_THROTTLE_MS = 100;
const CHANNEL_OPEN_TIMEOUT_MS = 45 * 1000;
const CONNECTION_TIMEOUT_MS = 45 * 1000;
const FILE_FINISH_TIMEOUT_MS = 5 * 60 * 1000;
const ICE_GATHER_TIMEOUT_MS = 3000;
const TRANSFER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fileChannelLanes = new Map(); // conv_id -> active file channel lane states
const activeOutgoingTransfers = new Map(); // transfer_id -> outgoing transfer record
const activeIncomingTransfers = new Map(); // transfer_id -> incoming transfer/invitation record
let conn_seq = 0;

function emitEvent(payload) {
  try {
    window.rtchost.emitEvent(payload);
  } catch (error) {
    window.logger.warnMessage(`[RTC Host]: Failed to emit UI event (${error.message}).`);
  }
}

function assertSafeConvId(conv_id) {
  if (!Number.isSafeInteger(conv_id) || conv_id < 0) {
    throw new Error("Invalid conversation id.");
  }
}

function isValidTransferId(transfer_id) {
  return typeof transfer_id === "string" && TRANSFER_ID_PATTERN.test(transfer_id);
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateFileMeta(meta) {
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChannel(conv_id, channel_name) {
  const conv = conv_table[conv_id];
  if (!conv || !conv.connections) return null;
  for (const conn of Object.values(conv.connections)) {
    const channel = conn?.channels?.[channel_name];
    if (channel) return channel;
  }
  return null;
}

async function waitForOpenChannel(conv_id, channel_name, timeoutMs = CHANNEL_OPEN_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const channel = findChannel(conv_id, channel_name);
    if (channel && channel.readyState === "open") return channel;
    if (!conv_table[conv_id]) {
      throw new Error(`Conversation ${conv_id} is no longer available.`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the ${channel_name} data channel.`);
    }
    await sleep(25);
  }
}

function waitForRtcConnection(rtcpc, timeoutMs = CONNECTION_TIMEOUT_MS) {
  if (rtcpc.connectionState === "connected") return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      rtcpc.removeEventListener("connectionstatechange", onStateChange);
      if (timer !== null) clearTimeout(timer);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onStateChange = () => {
      if (rtcpc.connectionState === "connected") {
        finish();
      } else if (rtcpc.connectionState === "failed" || rtcpc.connectionState === "closed") {
        finish(new Error(`Peer connection ${rtcpc.connectionState}.`));
      }
    };
    timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for peer connection after ${timeoutMs}ms.`));
    }, timeoutMs);
    rtcpc.addEventListener("connectionstatechange", onStateChange);
    onStateChange();
  });
}

function sendFileControl(state, message) {
  if (state.channel.readyState !== "open") {
    throw new Error("File data channel is not open.");
  }
  state.channel.send(JSON.stringify(message));
}

function emitFileEvent(state, direction, transferState, transfer, extra = {}) {
  emitEvent({
    type: "file-transfer",
    conv_id: state.conv_id,
    transfer_id: transfer.id,
    direction,
    state: transferState,
    name: transfer.name,
    total: transfer.size,
    transferred: transfer.sent ?? transfer.written ?? 0,
    ...extra,
  });
}

function emitProgressThrottled(state, direction, transferState, transfer) {
  const now = Date.now();
  const transferred = transfer.sent ?? transfer.written ?? 0;
  const last = transfer.lastProgressAt ?? 0;
  if (transferred < transfer.size && now - last < PROGRESS_THROTTLE_MS) {
    return;
  }
  transfer.lastProgressAt = now;
  emitFileEvent(state, direction, transferState, transfer);
}

/**
 * Build a log-safe summary of an ESTAC conversation payload.
 * Never logs raw SDP or ICE candidate bodies, which can contain peer
 * IP addresses (host candidates) — only structural metadata is emitted.
 */
function summarizeEstac(estac) {
  const conns = estac?.connections ?? {};
  const summary = {};
  for (const name of Object.keys(conns)) {
    const conn = conns[name];
    summary[name] = {
      sdpLen: typeof conn?.sdp === "string" ? conn.sdp.length : 0,
      iceCount: Array.isArray(conn?.ices) ? conn.ices.length : 0,
      channels: Array.isArray(conn?.channels) ? conn.channels : [],
    };
  }
  return JSON.stringify({ conv_id: estac?.conv_id, isoffer: estac?.isoffer, connections: summary });
}

function setupNewBootstrapChannel(channel, conv_id) {
  window.logger.logMessage(`[RTC Host]: Setting up RTC Channel "bootstrap" for connection ID ${conv_id}.`);
  channel.onopen = () => {
    window.logger.logMessage(`[RTC Host]: RTC Channel "bootstrap" opened for connection ID ${conv_id}.`);
  };
  channel.onmessage = async (event) => {
    try {
      let estac = await window.estac.decode(new Uint8Array(event.data));
      window.logger.logMessage(`[RTC Host]: Received ESTAC data on bootstrap channel for connection ID ${conv_id}.`);
      window.logger.logMessage(`[RTC Host]: ESTAC summary: ${summarizeEstac(estac)}.`);
      if (estac.isoffer) {
        await genAnswerSdpAndIce(estac);
        let serializable_conv = serializeConnInfo(conv_id, Object.keys(estac.connections), false);
        const binary_estac = await window.estac.encode(serializable_conv);
        conv_table[conv_id].connections["bootstrap"].channels["bootstrap"].send(binary_estac);
      } else {
        await loadSdpAndIces(estac);
      }
    } catch (error) {
      window.logger.errorMessage(`[RTC Host]: Error handling bootstrap channel data for connection ID ${conv_id} (${error?.message ?? error}).`);
    }
  };
}

function setupNewChatChannel(channel, conv_id) {
  window.logger.logMessage(`[RTC Host]: Setting up new chat RTC Channel for connection ID ${conv_id}.`);
  channel.onopen = () => {
    window.logger.logMessage(`[RTC Host]: RTC Chat Channel opened for connection ID ${conv_id}.`);
    emitEvent({ type: "conversation-ready", conv_id });
    emitEvent({ type: "conversation-state", conv_id, state: "connected" });
  };
  channel.onclose = () => {
    window.logger.logMessage(`[RTC Host]: RTC Chat Channel closed for connection ID ${conv_id}.`);
    emitEvent({ type: "conversation-state", conv_id, state: "disconnected" });
  };
  channel.onmessage = (event) => {
    // Only log metadata: chat content is user data and must not be persisted
    // to the plaintext app.log file.
    if (typeof event.data !== "string" || event.data.length === 0) {
      window.logger.warnMessage(`[RTC Host]: Ignored a non-text chat message on connection ID ${conv_id}.`);
      return;
    }
    const bytes = new TextEncoder().encode(event.data).byteLength;
    if (bytes > MAX_CHAT_MESSAGE_BYTES) {
      window.logger.warnMessage(`[RTC Host]: Ignored an oversized chat message on connection ID ${conv_id} (${bytes} bytes).`);
      return;
    }
    window.logger.logMessage(`[RTC Host]: Received chat message on connection ID ${conv_id} (${bytes} bytes); content not logged.`);
    emitEvent({ type: "chat-message", conv_id, text: event.data, received_at: Date.now() });
  };
}

function setupNewFileChannel(channel, conv_id) {
  window.logger.logMessage(`[RTC Host]: Setting up new file RTC Channel for connection ID ${conv_id}.`);
  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER;
  const state = { conv_id, channel, outgoing: null, incoming: null, closed: false };
  let lanes = fileChannelLanes.get(conv_id);
  if (!lanes) {
    lanes = [];
    fileChannelLanes.set(conv_id, lanes);
  }
  lanes.push(state);
  window.logger.logMessage(`[RTC Host]: File lane ${lanes.length - 1} registered for conversation ${conv_id}.`);
  channel.onopen = () => {
    window.logger.logMessage(`[RTC Host]: RTC File Channel opened for connection ID ${conv_id}.`);
  };
  channel.onerror = () => {
    window.logger.warnMessage(`[RTC Host]: RTC File Channel reported an error for connection ID ${conv_id}.`);
  };
  channel.onclose = () => {
    window.logger.logMessage(`[RTC Host]: RTC File Channel closed for connection ID ${conv_id}.`);
    state.closed = true;
    const currentLanes = fileChannelLanes.get(conv_id);
    if (currentLanes) {
      const index = currentLanes.indexOf(state);
      if (index !== -1) currentLanes.splice(index, 1);
      if (currentLanes.length === 0) fileChannelLanes.delete(conv_id);
    }
    if (state.outgoing) {
      failOutgoing(state, state.outgoing, "File data channel closed.", "failed");
    }
    if (state.incoming) {
      void failIncoming(state, state.incoming, "File data channel closed.", "failed", false);
    }
  };
  channel.onmessage = (event) => {
    handleFileChannelMessage(state, event.data);
  };
}

function failOutgoing(state, outgoing, message, eventState = "failed") {
  if (!outgoing || outgoing.settled) return;
  outgoing.settled = true;
  if (outgoing.wakeDrain) {
    outgoing.wakeDrain(new Error(message));
  }
  clearOutgoingTimers(outgoing);
  activeOutgoingTransfers.delete(outgoing.id);
  if (state.outgoing === outgoing) state.outgoing = null;
  emitFileEvent(state, "send", eventState, outgoing, { error: message });
  if (outgoing.rejectFinish) {
    const reject = outgoing.rejectFinish;
    outgoing.resolveFinish = null;
    outgoing.rejectFinish = null;
    reject(new Error(message));
  }
}

function clearOutgoingTimers(outgoing) {
  if (outgoing.finishTimer) {
    clearTimeout(outgoing.finishTimer);
    outgoing.finishTimer = null;
  }
}

function completeOutgoing(state, outgoing) {
  if (!outgoing || outgoing.settled) return;
  outgoing.settled = true;
  if (outgoing.wakeDrain) {
    outgoing.wakeDrain(new Error("File transfer is no longer active."));
  }
  clearOutgoingTimers(outgoing);
  activeOutgoingTransfers.delete(outgoing.id);
  if (state.outgoing === outgoing) state.outgoing = null;
  emitFileEvent(state, "send", "completed", outgoing);
  if (outgoing.resolveFinish) {
    const resolve = outgoing.resolveFinish;
    outgoing.resolveFinish = null;
    outgoing.rejectFinish = null;
    resolve();
  }
}

async function failIncoming(state, incoming, message, eventState = "failed", notifyPeer = eventState === "failed") {
  if (!incoming || incoming.settled) return;
  incoming.settled = true;
  incoming.aborted = true;
  activeIncomingTransfers.delete(incoming.id);
  if (state.incoming === incoming) state.incoming = null;
  emitFileEvent(state, "receive", eventState, incoming, { error: message });
  if (notifyPeer) {
    try {
      sendFileControl(state, { type: "file-error", id: incoming.id, message: message.slice(0, 300) });
    } catch (error) {
      window.logger.warnMessage(`[RTC Host]: Unable to notify peer about a file error (${error.message}).`);
    }
  }
  if (incoming.sessionId) {
    try {
      await window.incomingFiles.abort(incoming.sessionId);
    } catch (error) {
      window.logger.warnMessage(`[RTC Host]: Unable to discard incomplete received file (${error.message}).`);
    }
  }
}

function clearIncoming(state, incoming) {
  if (state.incoming === incoming) {
    state.incoming = null;
  }
}

async function handleFileStart(state, msg) {
  if (!isValidTransferId(msg.id)) return;
  let meta;
  try {
    meta = validateFileMeta({ name: msg.name, size: msg.size });
  } catch {
    try {
      sendFileControl(state, { type: "file-reject", id: msg.id, reason: "invalid" });
    } catch (controlError) {
      window.logger.warnMessage(`[RTC Host]: Unable to reject an invalid file offer (${controlError.message}).`);
    }
    return;
  }

  if (state.incoming) {
    try {
      sendFileControl(state, { type: "file-reject", id: msg.id, reason: "busy" });
    } catch (controlError) {
      window.logger.warnMessage(`[RTC Host]: Unable to reject a concurrent file offer (${controlError.message}).`);
    }
    return;
  }

  const incoming = {
    id: msg.id,
    name: meta.name,
    size: meta.size,
    received: 0,
    written: 0,
    sessionId: null,
    status: "invited",
    ending: false,
    aborted: false,
    settled: false,
    writeChain: Promise.resolve(),
    state,
  };
  state.incoming = incoming;
  activeIncomingTransfers.set(incoming.id, incoming);
  emitFileEvent(state, "receive", "invited", incoming);
}

async function acceptFileInvite(transfer_id) {
  if (!isValidTransferId(transfer_id)) {
    throw new Error("Invalid file transfer id.");
  }
  const incoming = activeIncomingTransfers.get(transfer_id);
  if (!incoming || incoming.status !== "invited") {
    throw new Error("File invitation is no longer pending.");
  }
  const state = incoming.state;
  if (incoming.settled || incoming.aborted || state.closed || state.incoming !== incoming) {
    activeIncomingTransfers.delete(transfer_id);
    throw new Error("File invitation is no longer active.");
  }
  if (state.channel.readyState !== "open") {
    await failIncoming(state, incoming, "File data channel is not open.", "failed", false);
    throw new Error("File data channel is not open.");
  }

  incoming.status = "prompting";
  emitFileEvent(state, "receive", "prompting", incoming);

  let opened;
  try {
    opened = await window.incomingFiles.open({ name: incoming.name, size: incoming.size });
  } catch (error) {
    await failIncoming(state, incoming, error?.message ?? "Unable to open the save dialog.", "failed", true);
    throw new Error(error?.message ?? "Unable to open the save dialog.");
  }

  if (incoming.aborted || incoming.settled || state.incoming !== incoming) {
    if (opened?.accepted && opened.session_id) {
      try {
        await window.incomingFiles.abort(opened.session_id);
      } catch (error) {
        window.logger.warnMessage(`[RTC Host]: Unable to discard a cancelled file session (${error.message}).`);
      }
    }
    throw new Error("File invitation is no longer active.");
  }

  if (!opened || !opened.accepted || !opened.session_id) {
    incoming.settled = true;
    activeIncomingTransfers.delete(incoming.id);
    clearIncoming(state, incoming);
    emitFileEvent(state, "receive", "cancelled", incoming);
    try {
      sendFileControl(state, { type: "file-reject", id: incoming.id, reason: "cancelled" });
    } catch (error) {
      window.logger.warnMessage(`[RTC Host]: Unable to notify peer about a cancelled transfer (${error.message}).`);
    }
    return { accepted: false, reason: "cancelled" };
  }

  incoming.sessionId = opened.session_id;
  incoming.status = "receiving";
  try {
    sendFileControl(state, { type: "file-accept", id: incoming.id });
  } catch (error) {
    await failIncoming(state, incoming, error.message, "failed", false);
    throw new Error(error.message);
  }
  emitFileEvent(state, "receive", "receiving", incoming);
  return { accepted: true };
}

function declineFileInvite(transfer_id) {
  if (!isValidTransferId(transfer_id)) {
    throw new Error("Invalid file transfer id.");
  }
  const incoming = activeIncomingTransfers.get(transfer_id);
  if (!incoming || incoming.status !== "invited") {
    throw new Error("File invitation is no longer pending.");
  }
  const state = incoming.state;
  incoming.settled = true;
  incoming.aborted = true;
  activeIncomingTransfers.delete(incoming.id);
  clearIncoming(state, incoming);
  emitFileEvent(state, "receive", "cancelled", incoming);
  try {
    sendFileControl(state, { type: "file-reject", id: incoming.id, reason: "cancelled" });
  } catch (error) {
    window.logger.warnMessage(`[RTC Host]: Unable to notify peer about a declined invitation (${error.message}).`);
  }
  return { declined: true };
}

function handleFileAccept(state, msg) {
  const outgoing = state.outgoing;
  if (!outgoing || outgoing.id !== msg.id || outgoing.accepted || outgoing.settled) {
    return;
  }
  outgoing.accepted = true;
  emitFileEvent(state, "send", "accepted", outgoing);
}

function handleFileReject(state, msg) {
  const outgoing = state.outgoing;
  if (!outgoing || outgoing.id !== msg.id) return;
  const cancelled = msg.reason === "cancelled";
  const message = cancelled
    ? "File transfer was cancelled by the other side."
    : msg.reason === "busy"
      ? "The other side is already receiving another file."
      : "File transfer was rejected by the other side.";
  failOutgoing(state, outgoing, message, cancelled ? "cancelled" : "failed");
}

function handleFileDone(state, msg) {
  const outgoing = state.outgoing;
  if (!outgoing || outgoing.id !== msg.id || !outgoing.ending || outgoing.settled) return;
  completeOutgoing(state, outgoing);
}

function handleFileError(state, msg) {
  const outgoing = state.outgoing;
  if (!outgoing || outgoing.id !== msg.id) return;
  const message = typeof msg.message === "string" && msg.message.length > 0
    ? msg.message.slice(0, 300)
    : "The other side could not save the file.";
  failOutgoing(state, outgoing, message, "failed");
}

async function handleFileCancel(state, msg) {
  if (state.outgoing && state.outgoing.id === msg.id) {
    failOutgoing(
      state,
      state.outgoing,
      "File transfer was cancelled by the other side.",
      "cancelled",
    );
  }
  if (state.incoming && state.incoming.id === msg.id) {
    await failIncoming(
      state,
      state.incoming,
      "File transfer was cancelled by the other side.",
      "cancelled",
      false,
    );
  }
}

function handleIncomingChunk(state, data) {
  const incoming = state.incoming;
  if (!incoming || incoming.status !== "receiving" || incoming.ending || incoming.settled) {
    window.logger.warnMessage(`[RTC Host]: Ignored an unexpected file chunk on connection ID ${state.conv_id}.`);
    return;
  }
  if (!(data instanceof ArrayBuffer)) {
    void failIncoming(state, incoming, "Unsupported file chunk format.", "failed", true);
    return;
  }
  const len = data.byteLength;
  if (len === 0 || len > FILE_CHUNK_SIZE) {
    void failIncoming(state, incoming, "Invalid file chunk size.", "failed", true);
    return;
  }
  if (incoming.received + len > incoming.size) {
    void failIncoming(state, incoming, "Received file exceeds the declared size.", "failed", true);
    return;
  }
  incoming.received += len;
  incoming.writeChain = incoming.writeChain
    .then(async () => {
      if (incoming.aborted || incoming.settled) return;
      await window.incomingFiles.write(incoming.sessionId, data);
      if (incoming.aborted || incoming.settled) return;
      incoming.written += len;
      emitProgressThrottled(state, "receive", "receiving", incoming);
    })
    .catch((error) => {
      return failIncoming(
        state,
        incoming,
        error?.message ?? "Failed to write the received file.",
        "failed",
        true,
      );
    });
}

async function handleFileEnd(state, msg) {
  const incoming = state.incoming;
  if (!incoming || incoming.id !== msg.id || incoming.status !== "receiving" || incoming.settled) {
    return;
  }
  incoming.ending = true;
  await incoming.writeChain;
  if (incoming.aborted || incoming.settled) return;
  const expectedSha256 =
    typeof msg.sha256 === "string" && /^[0-9a-f]{64}$/i.test(msg.sha256)
      ? msg.sha256.toLowerCase()
      : null;
  if (!expectedSha256) {
    await failIncoming(state, incoming, "Invalid file checksum.", "failed", true);
    return;
  }
  if (incoming.received !== incoming.size || incoming.written !== incoming.size) {
    await failIncoming(
      state,
      incoming,
      `Received file is incomplete (${incoming.written}/${incoming.size} bytes).`,
      "failed",
      true,
    );
    return;
  }
  try {
    const result = await window.incomingFiles.finish(incoming.sessionId, expectedSha256);
    if (incoming.aborted || incoming.settled) return;
    incoming.settled = true;
    activeIncomingTransfers.delete(incoming.id);
    clearIncoming(state, incoming);
    emitFileEvent(state, "receive", "completed", incoming, {
      path: result.path,
      transferred: result.size,
      sha256: result.sha256,
    });
    try {
      sendFileControl(state, { type: "file-done", id: incoming.id });
    } catch (error) {
      window.logger.warnMessage(`[RTC Host]: Unable to acknowledge a saved file (${error.message}).`);
    }
  } catch (error) {
    await failIncoming(
      state,
      incoming,
      error?.message ?? "Failed to save the received file.",
      "failed",
      true,
    );
  }
}

function handleFileChannelMessage(state, data) {
  if (typeof data === "string") {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      window.logger.warnMessage(`[RTC Host]: Ignored a malformed file control message on connection ID ${state.conv_id}.`);
      return;
    }
    if (
      msg === null ||
      typeof msg !== "object" ||
      Array.isArray(msg) ||
      typeof msg.type !== "string" ||
      !isValidTransferId(msg.id)
    ) {
      window.logger.warnMessage(`[RTC Host]: Ignored an invalid file control message on connection ID ${state.conv_id}.`);
      return;
    }
    switch (msg.type) {
      case "file-start":
        void handleFileStart(state, msg).catch((error) => {
          window.logger.errorMessage(`[RTC Host]: File receive setup failed (${error?.message ?? error}).`);
        });
        break;
      case "file-accept":
        handleFileAccept(state, msg);
        break;
      case "file-reject":
        handleFileReject(state, msg);
        break;
      case "file-end":
        void handleFileEnd(state, msg).catch((error) => {
          window.logger.errorMessage(`[RTC Host]: File finalize failed (${error?.message ?? error}).`);
        });
        break;
      case "file-done":
        handleFileDone(state, msg);
        break;
      case "file-error":
        handleFileError(state, msg);
        break;
      case "file-cancel":
        void handleFileCancel(state, msg).catch((error) => {
          window.logger.warnMessage(`[RTC Host]: File cancel handling failed (${error?.message ?? error}).`);
        });
        break;
      default:
        window.logger.warnMessage(`[RTC Host]: Ignored unknown file control message type "${msg.type.slice(0, 40)}".`);
    }
    return;
  }
  handleIncomingChunk(state, data);
}

function setupNewDataChannel(channel, conv_id) {
  window.logger.logMessage(`[RTC Host]: Setting up new data RTC Channel for connection ID ${conv_id}.`);
  channel.onopen = () => {
    window.logger.logMessage(`[RTC Host]: RTC Data Channel opened for connection ID ${conv_id}.`);
  };
  channel.onmessage = () => { return; }
}

function assignChannelSetup(channel_name) {
  if (channel_name.includes("bootstrap")) {
    return setupNewBootstrapChannel;
  } else if (channel_name.includes("chat")) {
    return setupNewChatChannel;
  } else if (channel_name.includes("file")) {
    return setupNewFileChannel;
  } else {
    return setupNewDataChannel;
  }
}

async function sendChatMessage(conv_id, text) {
  assertSafeConvId(conv_id);
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new Error("Chat message must not be empty.");
  }
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > MAX_CHAT_MESSAGE_BYTES) {
    throw new Error("Chat message is too long.");
  }
  const channel = await waitForOpenChannel(conv_id, "chat");
  if (channel.readyState !== "open") {
    throw new Error("Chat data channel is not open.");
  }
  channel.send(text);
  window.logger.logMessage(`[RTC Host]: Sent chat message on connection ID ${conv_id} (${byteLength} bytes).`);
  return { sent_at: Date.now() };
}

async function waitForFreeFileState(conv_id, timeoutMs = CHANNEL_OPEN_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lanes = fileChannelLanes.get(conv_id);
    if (lanes) {
      const state = lanes.find(
        (lane) => !lane.closed && lane.channel.readyState === "open" && !lane.outgoing,
      );
      if (state) return state;
    }
    if (!conv_table[conv_id]) {
      throw new Error(`Conversation ${conv_id} is no longer available.`);
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for a free file data channel.");
    }
    await sleep(25);
  }
}

async function beginFileSend(conv_id, meta) {
  assertSafeConvId(conv_id);
  const safeMeta = validateFileMeta(meta);
  const state = await waitForFreeFileState(conv_id);

  const transferId = crypto.randomUUID();
  const outgoing = {
    id: transferId,
    name: safeMeta.name,
    size: safeMeta.size,
    sent: 0,
    accepted: false,
    ending: false,
    settled: false,
    state,
    finishTimer: null,
    resolveFinish: null,
    rejectFinish: null,
  };

  state.outgoing = outgoing;
  activeOutgoingTransfers.set(transferId, outgoing);
  try {
    sendFileControl(state, {
      type: "file-start",
      id: outgoing.id,
      name: outgoing.name,
      size: outgoing.size,
    });
  } catch (error) {
    failOutgoing(state, outgoing, error.message, "failed");
  }
  if (!outgoing.settled) {
    emitFileEvent(state, "send", "waiting", outgoing);
  }
  return { transfer_id: transferId };
}

async function sendFileChunk(transfer_id, chunk) {
  if (!isValidTransferId(transfer_id)) {
    throw new Error("Invalid file transfer id.");
  }
  const outgoing = activeOutgoingTransfers.get(transfer_id);
  if (!outgoing) {
    throw new Error("File transfer is not active.");
  }
  const state = outgoing.state;
  if (outgoing.settled || state.closed) {
    throw new Error("File transfer is no longer active.");
  }
  if (!outgoing.accepted) {
    throw new Error("The other side has not accepted the file yet.");
  }

  let bytes;
  if (chunk instanceof ArrayBuffer) {
    bytes = new Uint8Array(chunk);
  } else if (ArrayBuffer.isView(chunk)) {
    bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  } else {
    throw new Error("File chunk must be binary data.");
  }
  if (bytes.byteLength === 0 || bytes.byteLength > FILE_CHUNK_SIZE) {
    throw new Error("File chunk size is invalid.");
  }
  if (outgoing.sent + bytes.byteLength > outgoing.size) {
    throw new Error("File chunk exceeds the declared file size.");
  }

  await waitForFileBufferDrain(state, outgoing);
  if (outgoing.settled || state.outgoing !== outgoing || state.channel.readyState !== "open") {
    throw new Error("File transfer is no longer active.");
  }

  // Copy the view into an owned ArrayBuffer before handing it to the data channel.
  const payload = bytes.slice().buffer;
  state.channel.send(payload);
  outgoing.sent += bytes.byteLength;
  emitProgressThrottled(state, "send", "sending", outgoing);
  return { transferred: outgoing.sent, total: outgoing.size };
}

function waitForFileBufferDrain(state, outgoing) {
  const channel = state.channel;
  if (channel.readyState !== "open" || channel.bufferedAmount <= FILE_BUFFER_HIGH_WATER) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      channel.removeEventListener("bufferedamountlow", onLow);
      channel.removeEventListener("close", onClose);
      if (outgoing.wakeDrain === wake) outgoing.wakeDrain = null;
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onLow = () => finish();
    const onClose = () => finish(new Error("File data channel closed."));
    const wake = (error) => finish(error ?? new Error("File transfer is no longer active."));
    outgoing.wakeDrain = wake;
    channel.addEventListener("bufferedamountlow", onLow);
    channel.addEventListener("close", onClose);
    timer = setTimeout(
      () => finish(new Error("Timed out waiting for the file data channel to drain.")),
      FILE_FINISH_TIMEOUT_MS,
    );
  });
}

async function endFileSend(transfer_id, sha256) {
  if (!isValidTransferId(transfer_id)) {
    throw new Error("Invalid file transfer id.");
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error("Invalid file checksum.");
  }
  const outgoing = activeOutgoingTransfers.get(transfer_id);
  if (!outgoing) {
    throw new Error("File transfer is not active.");
  }
  const state = outgoing.state;
  if (outgoing.settled || !outgoing.accepted) {
    throw new Error("File transfer is no longer active.");
  }
  if (outgoing.sent !== outgoing.size) {
    throw new Error(`File transfer is incomplete (${outgoing.sent}/${outgoing.size} bytes).`);
  }
  if (outgoing.ending) {
    throw new Error("File transfer is already finishing.");
  }

  outgoing.ending = true;
  outgoing.finishPromise = new Promise((resolve, reject) => {
    outgoing.resolveFinish = resolve;
    outgoing.rejectFinish = reject;
  });
  outgoing.finishTimer = setTimeout(() => {
    if (state.outgoing === outgoing && outgoing.ending && !outgoing.settled) {
      failOutgoing(state, outgoing, "Timed out waiting for the other side to save the file.", "failed");
    }
  }, FILE_FINISH_TIMEOUT_MS);

  try {
    sendFileControl(state, { type: "file-end", id: transfer_id, sha256: sha256.toLowerCase() });
  } catch (error) {
    failOutgoing(state, outgoing, error.message, "failed");
  }
  await outgoing.finishPromise;
  return { transferred: outgoing.sent, total: outgoing.size };
}

function cancelFileSend(transfer_id) {
  if (!isValidTransferId(transfer_id)) {
    throw new Error("Invalid file transfer id.");
  }
  const outgoing = activeOutgoingTransfers.get(transfer_id);
  if (!outgoing) {
    return { cancelled: false };
  }
  const state = outgoing.state;
  try {
    if (state.channel.readyState === "open") {
      sendFileControl(state, { type: "file-cancel", id: transfer_id });
    }
  } catch (error) {
    window.logger.warnMessage(`[RTC Host]: Unable to notify peer about file cancellation (${error.message}).`);
  }
  failOutgoing(state, outgoing, "File transfer cancelled.", "cancelled");
  return { cancelled: true };
}

/**
 * Bootstraps a new RTC data channel conversation as the host.
 * Generates an SDP offer and ICE candidates, sets up a "bootstrap" data channel,
 * logs channel events, and stores the connection in the conversation table.
 * Returns the conversation ID and the path to the generated ESTAC file.
 *
 * @returns {Promise<{conv_id: number, estac_path: string}>} - Conversation details.
 * @throws Will throw an error if offer or ICE generation fails.
 */
async function bstrapConv(reuse_conv_id) {
  const isReconnect = reuse_conv_id !== undefined && reuse_conv_id !== null;
  if (isReconnect) assertSafeConvId(reuse_conv_id);
  let conv_id = isReconnect ? reuse_conv_id : Date.now();
  if (isReconnect) {
    await teardownConversationRuntime(conv_id, "Conversation is reconnecting.");
    window.logger.logMessage(`[RTC Host]: Preparing reconnect handshake for conversation ID ${conv_id}.`);
  }
  console.log(`[RTC Host]: Bootstrapping new RTC connection with ID ${conv_id}...`);
  try {
    window.logger.logMessage(`[RTC Host]: Bootstrapping new RTC connection with ID ${conv_id}...`);
    conv_table[conv_id] = { name: "", connections: {} };
    await genOfferSdpAndIce(conv_id, "bootstrap", ["bootstrap"]); // writes directly into conv_table
    window.logger.logMessage(`[RTC Host]: Offer ESTAC generation successful for connection ID ${conv_id}.`);
    return {
      conv_id: conv_id,
      estac_path: await genEstacFile(conv_id, ["bootstrap"], true),
    };
  } catch (error) {
    window.logger.errorMessage(`[RTC Host]: Error generating offer ESTAC (${error}).`);
    if (conv_id in conv_table) { // remove incomplete conversation on error
      delete conv_table[conv_id];
    }
    throw new Error(error);
  }
}


/**
 * Answers a bootstrap RTC connection request as the host.
 * Generates an SDP answer and ICE candidates for the incoming ESTAC,
 * stores the resulting RTCPeerConnection in the conversation table,
 * and returns the conversation ID and the path to the generated ESTAC file.
 *
 * @param {Object} estac - The incoming ESTAC object containing SDP and ICE info.
 * @returns {Promise<{conv_id: number, estac_path: string}>} - Answer details.
 * @throws Will throw an error if answer generation fails.
 */
async function answerBstrapConv(estac) {
  if (!estac || estac.isoffer !== true) {
    window.logger.warnMessage("[RTC Host]: Rejected a non-offer ESTAC file for answering.");
    throw new Error("ESTAC file is not an offer.");
  }
  let conv_id = estac.conv_id;
  window.logger.logMessage(`[RTC Host]: Answering bootstrap connection for ID ${conv_id}...`);
  try {
    await teardownConversationRuntime(conv_id, "Conversation is reconnecting.");
    conv_table[conv_id] = { name: "", connections: {} };
    await genAnswerSdpAndIce(estac);
    window.logger.logMessage(`[RTC Host]: Answer ESTAC generation successful for connection ID ${conv_id}.`);
    return {
      conv_id: conv_id,
      estac_path: await genEstacFile(conv_id, ["bootstrap"], false),
    };
  } catch (error) {
    window.logger.errorMessage(`[RTC Host]: Error generating answer ESTAC (${error}).`);
    if (conv_id in conv_table) { // remove incomplete conversation on error
      delete conv_table[conv_id];
    }
    throw new Error(error);
  }
}

function serializeConnInfo(conv_id, conn_names, isoffer = true) {
  let serializable_conns = {}
  for (const conn_name of conn_names) {
    if (!(conn_name in conv_table[conv_id].connections)) {
      window.logger.warnMessage(`[RTC Host]: Connection name ${conn_name} not found in conversation ID ${conv_id}, skipping.`);
      continue;
    }
    const conn_state = conv_table[conv_id].connections[conn_name].rtcpc.connectionState;
    if (!(conn_state === "connecting" || conn_state === "new")) {
      window.logger.logMessage(`[RTC Host]: Connection name ${conn_name} in conversation ID ${conv_id} is ${conn_state}, skipping serialization.`);
      continue; // skip connections that are not in connecting state
    }
    const conn = conv_table[conv_id].connections[conn_name];
    let channel_names = Object.keys(conn.channels);
    serializable_conns[conn_name] = {
      sdp: conn.sdp,
      ices: conn.ices,
      channels: channel_names
    }
  }
  let serializable_conv = {
    isoffer: isoffer,
    conv_id: conv_id,
    connections: serializable_conns
  }

  return serializable_conv;
}

/**
 * Generates an ESTAC file for the given conversation information.
 * Calls the window.estac API to create the file and logs the result.
 *
 * @param {Object} conv_info - The conversation information to include in the ESTAC file.
 * @param {Array} conn_names - Optional array of connection names to include; defaults to ["bootstrap"].
 * @returns {Promise<string>} - The path to the created ESTAC file.
 * @throws Will log an error if ESTAC file generation fails.
 */
async function genEstacFile(conv_id, conn_names = ["bootstrap"], isoffer) {
  let serializable_conv = serializeConnInfo(conv_id, conn_names, isoffer);
  window.logger.logMessage(`[RTC Host]: Generating ESTAC file for conversation ID ${conv_id}:${summarizeEstac(serializable_conv)}.`);

  try {
    let estac_file_path = await window.estac.createEstacFile(serializable_conv);
    window.logger.logMessage(`[RTC Host]: ESTAC file created at path: ${estac_file_path}.`);
    return estac_file_path;
  } catch (error) {
    window.logger.errorMessage(`[RTC Host]: Error generating ESTAC file (${error}).`);
    throw new Error(error);
  }
}


async function requestNewConn(conv_id, channel_type) {
  window.logger.logMessage(`[RTC Host]: Requesting new connection of type "${channel_type}" for conversation ID ${conv_id}...`);
  let conn_name = "";
  try {
    assertSafeConvId(conv_id);
    if (!conv_table[conv_id]) {
      throw new Error(`Conversation ${conv_id} not found.`);
    }
    switch (channel_type) {
      case "chat":
        conn_name = `chat_${Date.now()}_${++conn_seq}`;
        break;
      case "file":
        conn_name = `file_${Date.now()}_${++conn_seq}`;
        break;
      case "data":
        conn_name = `data_${Date.now()}_${++conn_seq}`;
        break;
      default:
        throw new Error(`Unknown channel type: ${channel_type}`);
    }
    const bootstrapChannel = await waitForOpenChannel(conv_id, "bootstrap");
    await genOfferSdpAndIce(conv_id, conn_name, [channel_type]); // writes directly into conv_table
    let serializable_conv = serializeConnInfo(conv_id, [conn_name], true);
    if (Object.keys(serializable_conv.connections).length === 0) {
      throw new Error(`Unable to serialize the new ${channel_type} connection.`);
    }
    const binary_estac = await window.estac.encode(serializable_conv);
    bootstrapChannel.send(binary_estac);
    window.logger.logMessage(`[RTC Host]: Requested new connection "${conn_name}" of type "${channel_type}" for conversation ID ${conv_id}.`);
  } catch (error) {
    window.logger.errorMessage(`[RTC Host]: Error requesting new connections (${error}).`);
    if (conv_table[conv_id]?.connections?.[conn_name]) {
      try {
        conv_table[conv_id].connections[conn_name].rtcpc?.close();
      } catch (closeError) {
        window.logger.warnMessage(`[RTC Host]: Unable to close incomplete connection (${closeError.message}).`);
      }
      delete conv_table[conv_id].connections[conn_name];
    }
    throw new Error(error);
  }
}

/**
  * Generate SDP offer and ICE candidates for RTC Peer Connection.
  */
async function genOfferSdpAndIce(conv_id, conn_name, channels) {
  let candidates = [];
  window.logger.logMessage("[RTC Host]: Starting SDP Offer generation...");

  const conn = new RTCPeerConnection({ iceServers: ICESERVERURLS });
  conv_table[conv_id].connections[conn_name] = { rtcpc: conn, };

  conv_table[conv_id].connections[conn_name].channels = {}
  channels.forEach((channel) => {
    window.logger.logMessage(`[RTC Host]: Creating RTC Channel "${channel}" for connection ID ${conv_id}.`);
    let ch = conn.createDataChannel(channel); // Data channel creation for offer side
    assignChannelSetup(channel)(ch, conv_id);
    conv_table[conv_id].connections[conn_name].channels[channel] = ch;
  });

  conn.onconnectionstatechange = () => {
    window.logger.logMessage(`[RTC Host]: Connection state changed to ${conn.connectionState} for connection ${conv_id}.`);
    if (conn.connectionState === "connected") {
      window.logger.logMessage(`[RTC Host]: Peer connection established for connection ${conv_id}!`);
    }
    if (
      conn.connectionState === "failed" ||
      conn.connectionState === "disconnected" ||
      conn.connectionState === "closed"
    ) {
      window.logger.warnMessage(`[RTC Host]: Peer connection failed/disconnected for connection ${conv_id}.`);
      emitEvent({ type: "conversation-state", conv_id, state: "disconnected" });
    }
  };
  await conn.setLocalDescription(await conn.createOffer());

  try {
  await gatherIces(ICE_GATHER_TIMEOUT_MS, conn, candidates);
  } catch (error) {
    window.logger.errorMessage(`[RTC Host]: ICE candidate gathering error (${error}).`);
    throw new Error(error);
  }

  if (candidates.length === 0) {
    window.logger.errorMessage("[RTC Host]: No ICE candidates gathered.");
    throw new Error("No ICE candidates gathered.");
  }

  window.logger.logMessage("[RTC Host]: SDP Offer generation complete.");
  conv_table[conv_id].connections[conn_name].sdp = conn.localDescription.sdp;
  conv_table[conv_id].connections[conn_name].ices = candidates;
}

/**
  * Generate SDP answer and ICE candidates for RTC Peer Connection.
  */
async function genAnswerSdpAndIce(offer) {
  if (!offer || offer.isoffer !== true) {
    throw new Error("Cannot answer a non-offer ESTAC.");
  }
  window.logger.logMessage("[RTC Host]: Starting SDP Answer generation...");
  let newConns = [];
  for (const conn_name in offer.connections) {
    if (!(conn_name in conv_table[offer.conv_id].connections)) {
      newConns.push(conn_name);
    }
  }
  if (newConns.length === 0) return; // Nothing to do

  for (const newConn of newConns) {
    let candidates = [];
    const conn = new RTCPeerConnection({ iceServers: ICESERVERURLS });
    conv_table[offer.conv_id].connections[newConn] = { rtcpc: conn, };
    await conn.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: offer.connections[newConn].sdp }));
    window.logger.logMessage(`[RTC Host]: Remote SDP offer set for ${newConn} of connection ID ${offer.conv_id}.`);

    conv_table[offer.conv_id].connections[newConn].channels = {}
    // Add remote ICE candidates sequentially and await each one so failures
    // propagate and no fire-and-forget async work is left dangling.
    for (const ice of offer.connections[newConn].ices) {
      await conn.addIceCandidate(new RTCIceCandidate(ice));
    }

    conn.ondatachannel = (event) => {
      assignChannelSetup(event.channel.label)(event.channel, offer.conv_id);
      conv_table[offer.conv_id].connections[newConn].channels[event.channel.label] = event.channel;
    };

    conn.onconnectionstatechange = () => {
      window.logger.logMessage(`[RTC Host]: Connection state changed to ${conn.connectionState} for connection ${offer.conv_id}.`);
      if (conn.connectionState === "connected") {
        window.logger.logMessage(`[RTC Host]: Peer connection established for connection ${offer.conv_id}!`);
      }
      if (
        conn.connectionState === "failed" ||
        conn.connectionState === "disconnected" ||
        conn.connectionState === "closed"
      ) {
        window.logger.warnMessage(`[RTC Host]: Peer connection failed/disconnected for connection ${offer.conv_id}.`);
        emitEvent({ type: "conversation-state", conv_id: offer.conv_id, state: "disconnected" });
      }
    };

    const answer = await conn.createAnswer();
    await conn.setLocalDescription(answer);
    try {
      await gatherIces(ICE_GATHER_TIMEOUT_MS, conn, candidates);
    } catch (error) {
      window.logger.errorMessage(`[RTC Host]: ICE candidate gathering error (${error}) for ${newConn}`);
      throw new Error(error);
    }

    if (candidates.length === 0) {
      window.logger.errorMessage("[RTC Host]: No ICE candidates gathered.");
      throw new Error("No ICE candidates gathered.");
    }

    window.logger.logMessage("[RTC Host]: SDP Offer generation complete.");
    conv_table[offer.conv_id].connections[newConn].sdp = conn.localDescription.sdp;
    conv_table[offer.conv_id].connections[newConn].ices = candidates;
  }
}

/**
 * Gathers ICE candidates for a given RTCPeerConnection within a specified timeout.
 * Logs each candidate as it is found and collects them into the provided array.
 * Resolves with the collected candidates when gathering is complete or times out.
 *
 * @param {number} timeout - The maximum time (in ms) to wait for ICE gathering.
 * @param {RTCPeerConnection} rtcpc - The peer connection to gather candidates from.
 * @param {Array} candidates - The array to store gathered ICE candidates.
 * @returns {Promise<Array>} - Resolves with the array of gathered candidates.
 */
async function gatherIces(timeout, rtcpc, candidates) {
  window.logger.logMessage("[RTC Host]: Gathering ICE candidates...");
  return new Promise((resolve) => {
    let finished = false;
    let timer = null;

    const finish = (reason) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      window.logger.logMessage(`[RTC Host]: ICE candidate gathering finished (${reason}).`);
      resolve(candidates);
    };

    rtcpc.onicecandidate = (event) => {
      if (event.candidate) {
        // Do not log the full candidate string: it can contain the local
        // peer's IP. Log only positional metadata.
        window.logger.logMessage(`[RTC Host]: New ICE candidate ${candidates.length + 1} (sdpMid: ${event.candidate.sdpMid ?? "null"}, sdpMLineIndex: ${event.candidate.sdpMLineIndex ?? "null"}).`);
        candidates.push({
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        });
      } else {
        // The final icecandidate event carries candidate === null and signals
        // that gathering has completed; treat it as the normal completion path.
        finish("final-null-candidate");
      }
    };

    rtcpc.onicegatheringstatechange = () => {
      if (rtcpc.iceGatheringState === "complete") {
        finish("gatheringstate-complete");
      }
    };

    // Timeout is only a fallback in case gathering stalls (e.g. no network);
    // once finish() runs it is cleared so it never fires after normal completion.
    timer = setTimeout(() => {
      window.logger.warnMessage(`[RTC Host]: ICE candidate gathering timed out after ${timeout}ms, proceeding with ${candidates.length} gathered candidate(s).`);
      finish("timeout");
    }, timeout);
  });
}

/**
  * Load remote SDP and ICE candidates into a given RTCPeerConnection.
  * Responsible for setting up the chat channel upon successful connection.
  */
async function loadSdpAndIces(conv_info) {
  if (!conv_info || conv_info.isoffer !== false) {
    throw new Error("ESTAC file is not an answer.");
  }
  window.logger.logMessage(`[RTC Host]: Loading remote SDP and ICE candidates for connection ID ${conv_info.conv_id}...`);
  if (!conv_table[conv_info.conv_id]) {
    throw new Error(`Conversation ${conv_info.conv_id} not found.`);
  }
  for (const conn_name in conv_info.connections) {
    window.logger.logMessage(`[RTC Host]: Loading SDP and ICE for connection name ${conn_name}...`);
    if (!(conn_name in conv_table[conv_info.conv_id].connections)) {
      throw new Error(`Connection name ${conn_name} not found in conversation ID ${conv_info.conv_id}.`);
    }
    let conn_info = conv_info.connections[conn_name];
    let rtcpc = conv_table[conv_info.conv_id].connections[conn_name].rtcpc;
    try {
      await rtcpc.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: conn_info.sdp }));
      for (const ice of conn_info.ices) {
        await rtcpc.addIceCandidate(new RTCIceCandidate(ice));
      }
      await waitForRtcConnection(rtcpc, CONNECTION_TIMEOUT_MS);
      window.logger.logMessage(`[RTC Host]: Remote SDP and ICE candidates loaded and connected for connection ID ${conv_info.conv_id}, connection "${conn_name}".`);
    } catch (error) {
      window.logger.errorMessage(`[RTC Host]: Error loading remote SDP and ICE candidates for connection name ${conn_name} (${error}).`);
      if (conv_info.conv_id in conv_table) {
        if (conn_name === "bootstrap") {
          delete conv_table[conv_info.conv_id];
        } else if (conv_table[conv_info.conv_id].connections[conn_name]) {
          try {
            rtcpc.close();
          } catch (closeError) {
            window.logger.warnMessage(`[RTC Host]: Unable to close failed connection (${closeError.message}).`);
          }
          delete conv_table[conv_info.conv_id].connections[conn_name];
        }
      }
      throw new Error(error);
    }
  }
  window.logger.logMessage(`[RTC Host]: All remote SDP and ICE candidates loaded for connection ID ${conv_info.conv_id}.`);
}

async function teardownConversationRuntime(conv_id, reason) {
  const fileLanes = fileChannelLanes.get(conv_id);
  if (fileLanes) {
    for (const fileState of [...fileLanes]) {
      if (fileState.outgoing) {
        failOutgoing(fileState, fileState.outgoing, reason, "cancelled");
      }
      if (fileState.incoming) {
        await failIncoming(fileState, fileState.incoming, reason, "cancelled", false);
      }
    }
    fileChannelLanes.delete(conv_id);
  }

  const conv = conv_table[conv_id];
  if (!conv) return false;
  for (const conn of Object.values(conv.connections || {})) {
    for (const channel of Object.values(conn.channels || {})) {
      try {
        channel.onclose = null;
        channel.onmessage = null;
        channel.onerror = null;
        channel.close();
      } catch (error) {
        window.logger.warnMessage(`[RTC Host]: Unable to close a data channel for conversation ${conv_id} (${error.message}).`);
      }
    }
    try {
      conn.rtcpc?.close();
    } catch (error) {
      window.logger.warnMessage(`[RTC Host]: Unable to close a peer connection for conversation ${conv_id} (${error.message}).`);
    }
  }
  delete conv_table[conv_id];
  return true;
}

async function closeConversation(conv_id) {
  assertSafeConvId(conv_id);
  const closed = await teardownConversationRuntime(conv_id, "Conversation closed.");
  if (!closed) return { closed: false };
  window.logger.logMessage(`[RTC Host]: Closed conversation ${conv_id}.`);
  return { closed: true };
}

window.rtchost.onBstrapConvRequest(async (conv_id) => {
  return await bstrapConv(conv_id);
});

window.rtchost.onBstrapConvAnswerRequest(async (estac) => {
  return await answerBstrapConv(estac);
});

window.rtchost.onLoadSdpAndIcesRequest(async (conv_info) => {
  return await loadSdpAndIces(conv_info);
});

window.rtchost.onNewConnRequest(async (conv_id, channel_type) => {
  return await requestNewConn(conv_id, channel_type);
});

window.rtchost.onSendChatRequest(async (conv_id, text) => {
  return await sendChatMessage(conv_id, text);
});

window.rtchost.onFileSendBeginRequest(async (conv_id, meta) => {
  return await beginFileSend(conv_id, meta);
});

window.rtchost.onFileSendChunkRequest(async (transfer_id, chunk) => {
  return await sendFileChunk(transfer_id, chunk);
});

window.rtchost.onFileSendEndRequest(async (transfer_id, sha256) => {
  return await endFileSend(transfer_id, sha256);
});

window.rtchost.onFileSendCancelRequest(async (transfer_id) => {
  return cancelFileSend(transfer_id);
});

window.rtchost.onFileInviteAcceptRequest(async (transfer_id) => {
  return await acceptFileInvite(transfer_id);
});

window.rtchost.onFileInviteDeclineRequest(async (transfer_id) => {
  return declineFileInvite(transfer_id);
});

window.rtchost.onCloseConversationRequest(async (conv_id) => {
  return await closeConversation(conv_id);
});
