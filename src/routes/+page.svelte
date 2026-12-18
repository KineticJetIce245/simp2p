<script>
  import { onDestroy, onMount, tick } from "svelte";

  import NewChatSubpage from "$lib/components/new-chat-subpage.svelte";
  import ChatSubpage from "$lib/components/chat-subpage.svelte";
  import IconAddBox from "$lib/assets/icons/icon_add_box.svelte";
  import IconSend from "$lib/assets/icons/icon_send.svelte";
  import IconUploadFile from "$lib/assets/icons/icon_uploadfile.svelte";

  const new_chat_load_info = {
    loaded: false,
    conversation_name: "New Chat",
    conversation_id: null,
  };
  const FILE_CHUNK_SIZE = 256 * 1024;
  const PARALLEL_FILE_TRANSFERS = 2;

  let clinfo = structuredClone(new_chat_load_info);

  // Only one chat subpage instance is used,
  // switching conversation only loads new messages into it
  let chat_subpage;
  let draftMessage = "";
  let sendingMessage = false;
  let sendingFile = false;
  let isFileDragOver = false;
  let fileInput = null;
  let rtcEventUnsubscribe = null;
  let message_seq = 0;
  const latestTransferEvents = Object.create(null);
  const fileAcceptWaiters = Object.create(null);
  const activeOutgoingTransfers = Object.create(null); // transfer_id -> conv_id
  let conversations = [];
  let storageLoaded = false;
  let saveTimer = null;

  $: activeConversation =
    Number.isSafeInteger(clinfo.conversation_id)
      ? conversations.find((conv) => conv.id === clinfo.conversation_id) ?? null
      : null;
  $: chatConnected = clinfo.loaded && activeConversation?.state === "connected";
  $: if (!clinfo.loaded || !chatConnected || sendingFile) {
    isFileDragOver = false;
  }
  $: if (storageLoaded) {
    conversations;
    scheduleConversationSave();
  }

  function scheduleConversationSave() {
    if (!storageLoaded || saveTimer !== null) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveConversationsNow();
    }, 250);
  }

  function saveConversationsNow() {
    if (!storageLoaded || typeof window.conversations?.save !== "function") return;
    try {
      const request = window.conversations.save(conversations);
      if (request && typeof request.catch === "function") {
        request.catch((error) => {
          window.logger.warnMessage(`[Main Page]: Unable to save conversations: ${error.message}`);
        });
      }
    } catch (error) {
      window.logger.warnMessage(`[Main Page]: Unable to save conversations: ${error.message}`);
    }
  }

  function flushConversationSave() {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveConversationsNow();
  }

  async function loadSavedConversations() {
    let saved = [];
    if (typeof window.conversations?.load === "function") {
      try {
        const result = await window.conversations.load();
        if (Array.isArray(result)) saved = result;
      } catch (error) {
        window.logger.warnMessage(`[Main Page]: Unable to load conversations: ${error.message}`);
      }
    }
    if (saved.length > 0) {
      const existingIds = new Set(conversations.map((conv) => conv.id));
      conversations = sortConversations([
        ...conversations,
        ...saved.filter((conv) => !existingIds.has(conv.id)),
      ]);
    }
    storageLoaded = true;
  }

  function findConversation(convId) {
    return conversations.find((conv) => conv.id === convId) ?? null;
  }

  function sortConversations(list) {
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function conversationStateLabel(state) {
    if (state === "connected") return "Connected";
    if (state === "disconnected") return "Disconnected";
    return "Connecting";
  }

  function formatConversationTime(timestamp) {
    const date = new Date(timestamp);
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
      return date.toLocaleTimeString("en-CA", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    }
    return date.toLocaleDateString("en-CA");
  }

  function renderConversationHistory(history) {
    const ref = chat_subpage?.self;
    if (!ref || typeof ref.switchMessages !== "function") {
      return;
    }
    ref.switchMessages(history);
  }

  function formatMessageTime(timestamp) {
    return new Date(timestamp).toLocaleString("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function createMessage(text, isLocal, timestamp = Date.now()) {
    message_seq += 1;
    return {
      id: `${isLocal ? "local" : "remote"}-${timestamp}-${message_seq}`,
      time: formatMessageTime(timestamp),
      text,
      isLocal,
    };
  }

  function appendConversationMessage(convId, message, incrementUnread = false) {
    const isActive = clinfo.loaded && clinfo.conversation_id === convId;
    let updatedHistory = null;
    let found = false;
    const next = conversations.map((conv) => {
      if (conv.id !== convId) return conv;
      found = true;
      updatedHistory = [...conv.history, message];
      return {
        ...conv,
        history: updatedHistory,
        updatedAt: Date.now(),
        unread: isActive ? 0 : incrementUnread ? conv.unread + 1 : conv.unread,
      };
    });
    if (!found) {
      window.logger.warnMessage(`[Main Page]: Message received for unknown conversation ${convId}`);
      return;
    }
    conversations = sortConversations(next);
    if (isActive) {
      renderConversationHistory(updatedHistory);
    }
  }

  function upsertFileCard(payload) {
    const convId = payload.conv_id;
    const conversation = findConversation(convId);
    if (!conversation) return;
    const transferId = payload.transfer_id;
    const isActive = clinfo.loaded && clinfo.conversation_id === convId;
    const previous = conversation.history.find(
      (msg) => msg.kind === "file" && msg.transfer_id === transferId,
    );
    const alreadyExists = Boolean(previous);
    const state = typeof payload.state === "string" ? payload.state : "unknown";
    const isNewInvite =
      !alreadyExists && payload.direction === "receive" && payload.state === "invited";
    const now = Date.now();
    const transferred = Number.isFinite(payload.transferred) ? Math.max(0, payload.transferred) : 0;
    let speed = 0;
    if (previous && (state === "sending" || state === "receiving")) {
      const dt = (now - (previous.progressAt ?? now)) / 1000;
      const delta = transferred - (previous.transferred ?? 0);
      speed = dt >= 0.05 ? Math.max(0, delta / dt) : (previous.speed ?? 0);
    }
    const patch = {
      kind: "file",
      transfer_id: transferId,
      direction: payload.direction === "receive" ? "receive" : "send",
      state,
      name: typeof payload.name === "string" && payload.name.length > 0 ? payload.name : "file",
      total: Number.isFinite(payload.total) ? Math.max(0, payload.total) : 0,
      transferred,
      speed,
      progressAt: now,
      error: typeof payload.error === "string" ? payload.error : "",
      path: typeof payload.path === "string" ? payload.path : "",
      isLocal: payload.direction !== "receive",
      time: formatMessageTime(now),
    };
    let updatedHistory = null;
    const next = conversations.map((conv) => {
      if (conv.id !== convId) return conv;
      const index = conv.history.findIndex(
        (msg) => msg.kind === "file" && msg.transfer_id === transferId,
      );
      if (index === -1) {
        updatedHistory = [...conv.history, { id: `file-${transferId}`, ...patch }];
      } else {
        updatedHistory = conv.history.map((msg, i) =>
          i === index ? { ...msg, ...patch, time: msg.time ?? patch.time } : msg,
        );
      }
      return {
        ...conv,
        history: updatedHistory,
        updatedAt: Date.now(),
        unread: isActive ? 0 : isNewInvite ? conv.unread + 1 : conv.unread,
      };
    });
    conversations = sortConversations(next);
    if (isActive) {
      renderConversationHistory(updatedHistory);
    }
  }

  function handlePendingConversation(info = {}) {
    const convId = info.conv_id;
    if (!Number.isSafeInteger(convId)) return;
    const nextState =
      info.state === "connected"
        ? "connected"
        : info.state === "disconnected"
          ? "disconnected"
          : "connecting";
    const title = typeof info.title === "string" ? info.title.trim() : "";
    const existing = findConversation(convId);
    if (!existing) {
      const now = Date.now();
      conversations = [
        {
          id: convId,
          name: title || "New Chat",
          state: nextState,
          createdAt: now,
          updatedAt: now,
          unread: 0,
          history: [],
        },
        ...conversations,
      ];
      return;
    }
    conversations = conversations.map((conv) =>
      conv.id === convId
        ? {
            ...conv,
            name: nextState === "connecting" && title ? title : conv.name,
            state: nextState,
            updatedAt: nextState === "disconnected" ? Date.now() : conv.updatedAt,
          }
        : conv,
    );
  }

  function updateConversationState(convId, state) {
    conversations = conversations.map((conv) =>
      conv.id === convId ? { ...conv, state } : conv,
    );
  }

  function settleTransferWaiters(transferId, payload) {
    const waiters = fileAcceptWaiters[transferId];
    if (!waiters) return;
    if (payload.state === "accepted" || payload.state === "sending" || payload.state === "completed") {
      delete fileAcceptWaiters[transferId];
      for (const waiter of waiters) waiter.resolve();
    } else if (payload.state === "cancelled" || payload.state === "failed") {
      delete fileAcceptWaiters[transferId];
      const error = new Error(payload.error || `File transfer ${payload.state}.`);
      for (const waiter of waiters) waiter.reject(error);
    }
  }

  function waitForFileAcceptance(transferId) {
    const latest = latestTransferEvents[transferId];
    if (latest) {
      if (latest.state === "accepted" || latest.state === "sending" || latest.state === "completed") {
        return Promise.resolve();
      }
      if (latest.state === "cancelled" || latest.state === "failed") {
        return Promise.reject(new Error(latest.error || `File transfer ${latest.state}.`));
      }
    }
    return new Promise((resolve, reject) => {
      const waiters = fileAcceptWaiters[transferId] ?? [];
      waiters.push({ resolve, reject });
      fileAcceptWaiters[transferId] = waiters;
    });
  }

  async function handleFileCardAction(action, msg) {
    const transferId = msg?.transfer_id;
    if (typeof transferId !== "string") return;
    try {
      if (action === "accept") {
        await window.rtchost.acceptFileInvite(transferId);
      } else if (action === "decline") {
        await window.rtchost.declineFileInvite(transferId);
      } else if (action === "cancel") {
        await window.rtchost.cancelFileSend(transferId);
      }
    } catch (error) {
      window.logger.logMessage(`[Main Page]: File card action "${action}" failed: ${error.message}`);
    }
  }

  async function cancelActiveOutgoingTransfer() {
    const ids = Object.keys(activeOutgoingTransfers);
    for (const id of ids) delete activeOutgoingTransfers[id];
    for (const id of ids) {
      try {
        await window.rtchost.cancelFileSend(id);
      } catch (error) {
        window.logger.logMessage(`[Main Page]: Unable to cancel file transfer: ${error.message}`);
      }
    }
  }

  async function cancelOutgoingForConversation(convId) {
    const ids = Object.keys(activeOutgoingTransfers).filter(
      (id) => activeOutgoingTransfers[id] === convId,
    );
    for (const id of ids) delete activeOutgoingTransfers[id];
    for (const id of ids) {
      try {
        await window.rtchost.cancelFileSend(id);
      } catch (error) {
        window.logger.logMessage(`[Main Page]: Unable to cancel file transfer: ${error.message}`);
      }
    }
  }

  function handleRtcEvent(payload) {
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "conversation-state" && Number.isSafeInteger(payload.conv_id)) {
      const nextState =
        payload.state === "connected"
          ? "connected"
          : payload.state === "disconnected"
            ? "disconnected"
            : "connecting";
      updateConversationState(payload.conv_id, nextState);
      return;
    }
    if (payload.type === "file-transfer" && typeof payload.transfer_id === "string") {
      latestTransferEvents[payload.transfer_id] = payload;
      settleTransferWaiters(payload.transfer_id, payload);
      upsertFileCard(payload);
      return;
    }
    if (payload.type === "chat-message") {
      if (typeof payload.text !== "string" || payload.text.length === 0) return;
      if (!findConversation(payload.conv_id)) return;
      const receivedAt = Number.isFinite(payload.received_at) ? payload.received_at : Date.now();
      appendConversationMessage(payload.conv_id, createMessage(payload.text, false, receivedAt), true);
    }
  }

  onMount(() => {
    window.logger.logMessage("[Main Page]: Main page mounted");
    if (typeof window.rtchost.onEvent === "function") {
      rtcEventUnsubscribe = window.rtchost.onEvent(handleRtcEvent);
    }
    window.addEventListener("beforeunload", flushConversationSave);
    void loadSavedConversations();
  });

  onDestroy(() => {
    void cancelActiveOutgoingTransfer();
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", flushConversationSave);
    }
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (typeof rtcEventUnsubscribe === "function") {
      try {
        rtcEventUnsubscribe();
      } catch (error) {
        window.logger.warnMessage(`[Main Page]: Failed to remove RTC event listener (${error.message}).`);
      }
    }
  });

  async function enterConversation(info = {}) {
    const convId = info.conv_id;
    if (!Number.isSafeInteger(convId)) {
      window.logger.warnMessage("[Main Page]: Ignoring conversation without a valid conversation id");
      return;
    }
    const title = typeof info.title === "string" ? info.title.trim() : "";
    const now = Date.now();
    draftMessage = "";
    let conversation = findConversation(convId);
    if (!conversation) {
      conversation = {
        id: convId,
        name: title || "New Chat",
        state: "connected",
        createdAt: now,
        updatedAt: now,
        unread: 0,
        history: [],
      };
      conversations = [conversation, ...conversations];
    } else {
      conversations = conversations.map((conv) =>
        conv.id === convId
          ? { ...conv, name: title || conv.name, state: "connected", unread: 0 }
          : conv,
      );
      conversation = findConversation(convId);
    }
    clinfo = {
      loaded: true,
      conversation_name: conversation.name,
      conversation_id: convId,
    };
    await tick(); // wait for chat subpage to be rendered
    renderConversationHistory(conversation.history);
  }

  // send text function
  async function sendText() {
    const msg = draftMessage;
    if (msg.trim() === "" || sendingMessage || !clinfo.loaded || !chatConnected) {
      return;
    }
    const convId = clinfo.conversation_id;
    if (!Number.isSafeInteger(convId)) return;
    sendingMessage = true;
    try {
      await window.rtchost.sendChatMessage(convId, msg);
      appendConversationMessage(convId, createMessage(msg, true));
      draftMessage = "";
    } catch (error) {
      window.logger.logMessage(`[Main Page]: Unable to send message: ${error.message}`);
      alert(`Failed to send message, reason: ${error.message}`);
    } finally {
      sendingMessage = false;
    }
  }

  function chooseFile() {
    if (!chatConnected || !Number.isSafeInteger(clinfo.conversation_id) || !fileInput || sendingFile) {
      return;
    }
    fileInput.value = "";
    fileInput.click();
  }

  async function sendOneFile(convId, file) {
    let transferId = null;
    try {
      const started = await window.rtchost.beginFileSend(convId, {
        name: file.name,
        size: file.size,
      });
      transferId = started.transfer_id;
      activeOutgoingTransfers[transferId] = convId;
      await waitForFileAcceptance(transferId);
      let offset = 0;
      while (offset < file.size) {
        const buffer = await file.slice(offset, offset + FILE_CHUNK_SIZE).arrayBuffer();
        if (buffer.byteLength === 0) {
          throw new Error("Failed to read the selected file.");
        }
        await window.rtchost.sendFileChunk(transferId, buffer);
        offset += buffer.byteLength;
      }
      await window.rtchost.endFileSend(transferId);
    } catch (error) {
      window.logger.logMessage(`[Main Page]: Queued file transfer error: ${error.message}`);
      if (transferId !== null) {
        try {
          await window.rtchost.cancelFileSend(transferId);
        } catch (cancelError) {
          window.logger.logMessage(`[Main Page]: Unable to cancel file transfer: ${cancelError.message}`);
        }
      }
    } finally {
      if (transferId !== null) delete activeOutgoingTransfers[transferId];
    }
  }

  async function sendSelectedFiles(files) {
    if (files.length === 0 || sendingFile) return;
    const convId = clinfo.conversation_id;
    if (!Number.isSafeInteger(convId) || !chatConnected) return;

    sendingFile = true;
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < files.length) {
        const file = files[nextIndex];
        nextIndex += 1;
        const conv = findConversation(convId);
        if (!conv || conv.state !== "connected") {
          break;
        }
        await sendOneFile(convId, file);
      }
    };
    try {
      const workerCount = Math.min(PARALLEL_FILE_TRANSFERS, files.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } finally {
      sendingFile = false;
    }
  }

  async function handleFileSelected(event) {
    const input = event.currentTarget;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    await sendSelectedFiles(files);
  }

  function hasDraggedFiles(event) {
    const types = event.dataTransfer?.types;
    return types ? Array.from(types).includes("Files") : false;
  }

  function handleChatDragOver(event) {
    if (!clinfo.loaded || !hasDraggedFiles(event)) return;
    event.preventDefault();
    if (!chatConnected || sendingFile) {
      event.dataTransfer.dropEffect = "none";
      isFileDragOver = false;
      return;
    }
    event.dataTransfer.dropEffect = "copy";
    isFileDragOver = true;
  }

  function handleChatDragLeave(event) {
    if (!isFileDragOver) return;
    if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
    isFileDragOver = false;
  }

  function handleChatDrop(event) {
    if (!clinfo.loaded) return;
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (!hasDraggedFiles(event) && files.length === 0) return;
    event.preventDefault();
    isFileDragOver = false;
    if (!chatConnected || sendingFile || files.length === 0) return;
    void sendSelectedFiles(files);
  }

  async function selectConversation(convId) {
    const conv = findConversation(convId);
    if (!conv || conv.state === "connecting") return;
    if (clinfo.loaded && clinfo.conversation_id === convId) return;
    draftMessage = "";
    conversations = conversations.map((item) =>
      item.id === convId ? { ...item, unread: 0 } : item,
    );
    const selected = findConversation(convId);
    if (!selected) return;
    clinfo = {
      loaded: true,
      conversation_name: selected.name,
      conversation_id: convId,
    };
    await tick();
    renderConversationHistory(selected.history);
  }

  async function deleteConversation(convId, event) {
    event?.stopPropagation();
    const conv = findConversation(convId);
    if (!conv) return;
    const confirmed =
      typeof window.confirm === "function"
        ? window.confirm(`Delete conversation "${conv.name}"?`)
        : true;
    if (!confirmed) return;
    const wasActive = clinfo.conversation_id === convId;
    await cancelOutgoingForConversation(convId);
    conversations = conversations.filter((item) => item.id !== convId);
    if (wasActive) {
      clinfo = structuredClone(new_chat_load_info);
      draftMessage = "";
    }
    try {
      await window.rtchost.closeConversation(convId);
    } catch (error) {
      window.logger.logMessage(`[Main Page]: Unable to close conversation ${convId}: ${error.message}`);
    }
  }

  function startNewChat() {
    clinfo = structuredClone(new_chat_load_info);
    draftMessage = "";
  }

  function beginReconnect() {
    const conv = activeConversation;
    if (!conv || conv.state !== "disconnected") return;
    draftMessage = "";
    clinfo = {
      loaded: false,
      conversation_name: conv.name,
      conversation_id: conv.id,
    };
  }
</script>

<main>
  <div class="container">
    <div class="sidebar">
      <div class="sidebar-header">Web RTC</div>
      <div class="conversations">
        {#each conversations as conv (conv.id)}
          <div
            class="conversation-row {clinfo.conversation_id === conv.id
              ? 'active'
              : ''}"
          >
            <button
              type="button"
              class="conversation-main"
              disabled={conv.state === "connecting"}
              onclick={() => selectConversation(conv.id)}
              title={conv.name}
            >
              <span class="conversation-title">{conv.name}</span>
              <span class="conversation-meta">
                <span class="status-dot status-{conv.state}" aria-hidden="true"></span>
                <span>{conversationStateLabel(conv.state)}</span>
                <span>· {formatConversationTime(conv.updatedAt)}</span>
                {#if conv.unread > 0 && clinfo.conversation_id !== conv.id}
                  <span class="unread-badge">{conv.unread > 99 ? "99+" : conv.unread}</span>
                {/if}
              </span>
            </button>
            <button
              type="button"
              class="conversation-delete"
              aria-label={`Delete conversation ${conv.name}`}
              title="Delete conversation"
              onclick={(event) => deleteConversation(conv.id, event)}
            >
              ×
            </button>
          </div>
        {:else}
          <p class="empty-conversations">No conversations yet.</p>
        {/each}
      </div>
      <div
        role="button"
        aria-labelledby="Start New Chat"
        tabindex="0"
        onclick={startNewChat}
        onkeydown={(e) => e.key === "Enter" && startNewChat()}
        class="new-chat"
      >
        <IconAddBox />
        <p style="horizontal-align:middle; font-size:18px;">New Chat</p>
      </div>
    </div>

    <div
      class="main-chat"
      role="region"
      aria-label="Chat"
      ondragover={handleChatDragOver}
      ondragleave={handleChatDragLeave}
      ondrop={handleChatDrop}
    >
      <div class="chat-header">
        {clinfo.conversation_name}
        {#if activeConversation}
          <span class="header-status">
            · <span class="status-dot status-{activeConversation.state}" aria-hidden="true"></span>
            {conversationStateLabel(activeConversation.state)}
          </span>
        {/if}
      </div>
      {#if clinfo.loaded}
        <div class="chat-holder">
          <ChatSubpage bind:this={chat_subpage} onFileAction={handleFileCardAction} />
        </div>
        <input
          type="file"
          multiple
          bind:this={fileInput}
          onchange={handleFileSelected}
          style="display:none"
        />
        {#if activeConversation?.state === "disconnected"}
          <div class="reconnect-bar">
            <span>Conversation disconnected. History is read-only until both sides reconnect.</span>
            <button type="button" class="reconnect-button" onclick={beginReconnect}>Reconnect</button>
          </div>
        {/if}
        <div class="chat-input">
          <input
            type="text"
            placeholder={chatConnected ? "Type a message..." : "Conversation disconnected"}
            disabled={!chatConnected}
            bind:value={draftMessage}
            onkeydown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                sendText();
              }
            }}
          />
          <button
            onclick={chooseFile}
            disabled={sendingFile || !chatConnected || !Number.isSafeInteger(clinfo.conversation_id)}
            style="display:flex; align-items:center;"
          >
            <IconUploadFile />Send File
          </button>
          <button
            onclick={sendText}
            disabled={sendingMessage || !chatConnected}
            style="display:flex; align-items:center;"
          >
            <IconSend />Send
          </button>
        </div>
      {:else}
        <div class="newsubpage-holder">
          {#key clinfo.conversation_id ?? "new"}
            <NewChatSubpage
              ready={enterConversation}
              onConversation={handlePendingConversation}
              reconnectConvId={clinfo.loaded ? null : clinfo.conversation_id}
              initialTitle={clinfo.conversation_name}
              bind:this={chat_subpage}
            />
          {/key}
        </div>
      {/if}
      {#if isFileDragOver}
        <div class="file-drop-overlay" role="status" aria-live="polite">
          <span>Drop files to send</span>
        </div>
      {/if}
    </div>
  </div>
</main>

<style>
  main {
    height: 100%;
    margin: 0;
    padding: 0;
  }

  .container {
    display: flex;
    height: 100vh;
  }

  /* Sidebar */
  .sidebar {
    margin: 10px;
    width: 300px;
    display: flex;
    flex-direction: column;
    align-items: center;
    border-radius: 20px;
  }

  .sidebar-header {
    width: 100%;
    padding: 20px;
    font-size: 20px;
    font-weight: bold;
    text-align: center;
  }

  .conversations {
    width: 100%;
    flex: 1;
    overflow-y: auto;
  }

  .conversation-row {
    display: flex;
    align-items: center;
    margin: 10px;
    border-radius: 10px;
    border: 1px solid transparent;
  }

  .conversation-row:hover {
    background-color: var(--clr-surface-a10);
  }

  .conversation-row.active {
    border-color: var(--clr-primary-a30);
    background-color: var(--clr-surface-tonal-a20);
  }

  .conversation-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    padding: 9px 12px;
    border: none;
    border-radius: 10px;
    background: transparent;
    color: var(--clr-light-a0);
    cursor: pointer;
    text-align: left;
    font-size: 16px;
  }

  .conversation-main:disabled {
    cursor: default;
    opacity: 0.75;
  }

  .conversation-title {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .conversation-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--clr-primary-a30);
  }

  .status-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background-color: var(--clr-warning-a10);
  }

  .status-dot.status-connected {
    background-color: var(--clr-success-a10);
  }

  .status-dot.status-disconnected {
    background-color: var(--clr-danger-a10);
  }

  .unread-badge {
    margin-left: 2px;
    padding: 1px 6px;
    border-radius: 9px;
    background-color: var(--clr-primary-a0);
    color: var(--clr-light-a0);
    font-size: 10px;
    font-weight: bold;
  }

  .conversation-delete {
    flex: 0 0 auto;
    width: 30px;
    height: 30px;
    margin-right: 4px;
    padding: 0;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--clr-danger-a10);
    font-size: 20px;
    line-height: 1;
    cursor: pointer;
  }

  .conversation-delete:hover {
    background-color: var(--clr-danger-a0);
    color: var(--clr-light-a0);
  }

  .empty-conversations {
    margin: 14px;
    font-size: 13px;
    color: var(--clr-surface-tonal-a50);
    text-align: center;
  }

  .new-chat {
    padding: 10px 15px;
    cursor: pointer;
    margin: 10px;
    margin-right: 20px;
    border-radius: 10px;
    width: 60%;
    height: 24px;

    display: flex;
    justify-content: center;
    align-items: center;
  }

  /* Main chat area */
  .main-chat {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    position: relative;
  }

  .file-drop-overlay {
    position: absolute;
    inset: 10px;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    border: 2px dashed var(--clr-primary-a30);
    border-radius: 20px;
    background-color: var(--clr-surface-a20);
    color: var(--clr-light-a0);
    font-size: 20px;
    font-weight: 600;
  }

  .chat-header {
    margin: 10px;
    border-radius: 20px;
    padding: 20px;
    font-weight: bold;
    font-size: 20px;
    text-align: center;
  }

  .header-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: normal;
    color: var(--clr-primary-a30);
  }

  .chat-holder {
    flex: 1;
    padding: 20px;
    overflow-y: auto;
  }

  .chat-input {
    padding: 15px 20px;
    display: flex;
    font-size: 16px;
  }

  .reconnect-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 20px 0;
    color: var(--clr-primary-a0);
    font-size: 14px;
  }

  .reconnect-button {
    border: none;
    border-radius: 16px;
    padding: 7px 16px;
    cursor: pointer;
  }

  .chat-input input {
    flex: 1;
    padding: 10px 15px;
    border-radius: 20px;
    outline: none;
    font-size: 16px;
  }

  .chat-input button {
    margin-left: 10px;
    padding: 10px 20px;
    border: none;
    border-radius: 20px;
    cursor: pointer;
    font-size: 16px;
  }

  .chat-input button:disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }

  .chat-input input:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .newsubpage-holder {
    margin: 0;
    padding: 0;
    overflow-y: auto;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }
</style>
