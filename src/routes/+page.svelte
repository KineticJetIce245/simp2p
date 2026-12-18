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
  const FILE_CHUNK_SIZE = 64 * 1024;

  let clinfo = structuredClone(new_chat_load_info);

  // Only one chat subpage instance is used,
  // switching conversation only loads new messages into it
  let chat_subpage;
  let csubref;
  let draftMessage = "";
  let sendingMessage = false;
  let sendingFile = false;
  let fileInput = null;
  let transferStatus = null;
  let rtcEventUnsubscribe = null;
  let message_seq = 0;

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

  function addMessageToChat(message) {
    const ref = chat_subpage?.self;
    if (!ref || typeof ref.addMessage !== "function") {
      window.logger.logMessage(
        "[Main Page]: Unable to load message on the chat subpage: subpage reference is not defined",
      );
      throw new Error("Chat subpage reference is not defined");
    }
    csubref = ref;
    ref.addMessage(message);
  }

  function formatBytes(bytes) {
    const value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
    if (value < 1024) return `${value} B`;
    const units = ["KiB", "MiB", "GiB"];
    let scaled = value;
    let unitIndex = -1;
    do {
      scaled /= 1024;
      unitIndex += 1;
    } while (scaled >= 1024 && unitIndex < units.length - 1);
    return `${scaled.toFixed(scaled >= 10 ? 1 : 2)} ${units[unitIndex]}`;
  }

  function transferStatusText(status) {
    const name = status.name || "file";
    const total = status.total;
    const transferred = total > 0 ? Math.min(status.transferred, total) : status.transferred;
    const pct = total > 0 ? Math.min(100, Math.floor((transferred / total) * 100)) : 0;
    switch (status.state) {
      case "waiting":
        return status.direction === "receive"
          ? `Incoming file "${name}" (${formatBytes(total)}): choose where to save it...`
          : `Waiting for the other side to accept "${name}" (${formatBytes(total)})...`;
      case "sending":
        return `Sending "${name}": ${pct}% (${formatBytes(transferred)} / ${formatBytes(total)})`;
      case "receiving":
        return `Receiving "${name}": ${pct}% (${formatBytes(transferred)} / ${formatBytes(total)})`;
      case "completed":
        return status.direction === "receive"
          ? `Received "${name}" (${formatBytes(total)}) and saved to ${status.path}`
          : `Sent "${name}" (${formatBytes(total)}).`;
      case "cancelled":
        return `File transfer cancelled: "${name}".`;
      case "failed":
        return `File transfer failed for "${name}": ${status.error || "unknown error"}`;
      default:
        return `File transfer status: ${status.state}`;
    }
  }

  function handleRtcEvent(payload) {
    if (!payload || typeof payload !== "object") return;
    if (!clinfo.loaded || payload.conv_id !== clinfo.conversation_id) return;
    if (payload.type === "chat-message") {
      if (typeof payload.text !== "string" || payload.text.length === 0) return;
      const receivedAt = Number.isFinite(payload.received_at) ? payload.received_at : Date.now();
      try {
        addMessageToChat(createMessage(payload.text, false, receivedAt));
      } catch (error) {
        window.logger.warnMessage(`[Main Page]: ${error.message}`);
      }
      return;
    }
    if (payload.type === "file-transfer") {
      transferStatus = {
        conv_id: payload.conv_id,
        transfer_id: payload.transfer_id,
        direction: payload.direction === "receive" ? "receive" : "send",
        state: typeof payload.state === "string" ? payload.state : "unknown",
        name: typeof payload.name === "string" ? payload.name : "",
        total: Number.isFinite(payload.total) ? payload.total : 0,
        transferred: Number.isFinite(payload.transferred) ? payload.transferred : 0,
        error: typeof payload.error === "string" ? payload.error : "",
        path: typeof payload.path === "string" ? payload.path : "",
      };
    }
  }

  onMount(() => {
    window.logger.logMessage("[Main Page]: Main page mounted");
    if (typeof window.rtchost.onEvent === "function") {
      rtcEventUnsubscribe = window.rtchost.onEvent(handleRtcEvent);
    }
  });

  onDestroy(() => {
    if (typeof rtcEventUnsubscribe === "function") {
      try {
        rtcEventUnsubscribe();
      } catch (error) {
        window.logger.warnMessage(`[Main Page]: Failed to remove RTC event listener (${error.message}).`);
      }
    }
  });

  async function enterConversation(info = {}) {
    const title = typeof info.title === "string" ? info.title.trim() : "";
    draftMessage = "";
    transferStatus = null;
    clinfo = {
      loaded: true,
      conversation_name: title || "New Chat",
      conversation_id: info.conv_id ?? null,
    };
    await tick(); // wait for chat subpage to be rendered
    csubref = chat_subpage.self;
  }

  // send text function
  async function sendText() {
    const msg = draftMessage;
    if (msg.trim() === "" || sendingMessage || !clinfo.loaded) {
      return;
    }
    sendingMessage = true;
    try {
      if (Number.isSafeInteger(clinfo.conversation_id)) {
        await window.rtchost.sendChatMessage(clinfo.conversation_id, msg);
      }
      await tick();
      addMessageToChat(createMessage(msg, true));
      draftMessage = "";
    } catch (error) {
      window.logger.logMessage(`[Main Page]: Unable to send message: ${error.message}`);
      alert(`Failed to send message, reason: ${error.message}`);
    } finally {
      sendingMessage = false;
    }
  }

  function chooseFile() {
    if (!Number.isSafeInteger(clinfo.conversation_id) || !fileInput || sendingFile) {
      return;
    }
    fileInput.value = "";
    fileInput.click();
  }

  async function handleFileSelected(event) {
    const input = event.currentTarget;
    const file = input.files && input.files[0] ? input.files[0] : null;
    input.value = "";
    if (!file || sendingFile) return;
    const convId = clinfo.conversation_id;
    if (!Number.isSafeInteger(convId)) return;

    sendingFile = true;
    let transferId = null;
    try {
      const started = await window.rtchost.beginFileSend(convId, {
        name: file.name,
        size: file.size,
      });
      transferId = started.transfer_id;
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
      window.logger.logMessage(`[Main Page]: File transfer error: ${error.message}`);
      if (transferId !== null) {
        try {
          await window.rtchost.cancelFileSend(transferId);
        } catch (cancelError) {
          window.logger.logMessage(`[Main Page]: Unable to cancel file transfer: ${cancelError.message}`);
        }
      }
    } finally {
      sendingFile = false;
    }
  }

  let testText = `Lorem ipsum dolor sit amet,
  consectetur adipiscing elit, sed do eiusmod
  tempor incididunt ut labore et dolore magna aliqua.
  Ut enim ad minim veniam, quis nostrud exercitation ullamco
  laboris nisi ut aliquip ex ea commodo consequat. Duis
  aute irure dolor in reprehenderit in voluptate velit esse
  cillum dolore eu fugiat nulla pariatur. Excepteur sint
  occaecat cupidatat non proident, sunt in culpa qui
  officia deserunt mollit anim id est laborum.`;

  async function switchConversation() {
    let newMessagesLog = [
      { id: "1", text: testText, isLocal: false },
      { id: "2", text: "Hi! How are you?", isLocal: true },
    ];
    draftMessage = "";
    transferStatus = null;
    clinfo = {
      loaded: true,
      conversation_name: "Conversation 1",
      conversation_id: null,
    };
    await tick(); // wait for any re-rendering
    csubref = chat_subpage.self; // reference is lost if component is re-rendered
    if (csubref && csubref.switchMessages) {
      csubref.switchMessages(newMessagesLog);
    } else {
      console.error("switchMessagesRef is not defined");
    }
  }

  function startNewChat() {
    clinfo = structuredClone(new_chat_load_info);
    draftMessage = "";
    transferStatus = null;
  }
</script>

<main>
  <div class="container">
    <div class="sidebar">
      <div class="sidebar-header">Web RTC</div>
      <div class="conversations">
        <div
          role="button"
          aria-labelledby="Load Conversations"
          tabindex="0"
          onclick={switchConversation}
          onkeydown={(e) => e.key === "Enter" && switchConversation()}
          class="conversation"
        >
          Conversation 1
        </div>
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

    <div class="main-chat">
      <div class="chat-header">
        {clinfo.conversation_name}
      </div>
      {#if clinfo.loaded}
        <div class="chat-holder">
          <ChatSubpage bind:this={chat_subpage} />
        </div>
        {#if transferStatus}
          <div class="transfer-status" role="status" aria-live="polite">
            <span>{transferStatusText(transferStatus)}</span>
            {#if transferStatus.total > 0 && (transferStatus.state === "sending" || transferStatus.state === "receiving")}
              <progress value={transferStatus.transferred} max={transferStatus.total}></progress>
            {/if}
          </div>
        {/if}
        <input
          type="file"
          bind:this={fileInput}
          onchange={handleFileSelected}
          style="display:none"
        />
        <div class="chat-input">
          <input
            type="text"
            placeholder="Type a message..."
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
            disabled={sendingFile || !Number.isSafeInteger(clinfo.conversation_id)}
            style="display:flex; align-items:center;"
          >
            <IconUploadFile />Send File
          </button>
          <button
            onclick={sendText}
            disabled={sendingMessage}
            style="display:flex; align-items:center;"
          >
            <IconSend />Send
          </button>
        </div>
      {:else}
        <div class="newsubpage-holder">
          <NewChatSubpage ready={enterConversation} bind:this={chat_subpage} />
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

  .conversation {
    padding: 10px 15px;
    margin: 10px;
    border-radius: 10px;
    cursor: pointer;
    font-size: 18px;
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
  }

  .chat-header {
    margin: 10px;
    border-radius: 20px;
    padding: 20px;
    font-weight: bold;
    font-size: 20px;
  }

  .chat-holder {
    flex: 1;
    padding: 20px;
    overflow-y: auto;
  }

  .transfer-status {
    margin: 0 20px;
    padding: 10px 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 14px;
    color: var(--clr-light-a0);
    word-break: break-word;
  }

  .transfer-status progress {
    width: 100%;
    height: 8px;
  }

  .chat-input {
    padding: 15px 20px;
    display: flex;
    font-size: 16px;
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
