<svelte:options customElement="new-chat-subpage" />

<script>
  import "$lib/theme.css";
  import IconGensdp from "$lib/assets/icons/icon_gensdp.svelte";
  import IconHourglass from "$lib/assets/icons/icon_hourglass.svelte";
  import IconDragclick from "$lib/assets/icons/icon_dragclick.svelte";
  import IconOpenfile from "$lib/assets/icons/icon_openfile.svelte";
  import IconBlock from "$lib/assets/icons/icon_block.svelte";
  import IconCheck from "$lib/assets/icons/icon_check.svelte";
  import { onDestroy, onMount } from "svelte";
  import { browser } from "$app/environment";

  export let ready = () => {};
  export let onConversation = () => {};
  export let reconnectConvId = null;
  export let initialTitle = "";
  const FILE_LANE_COUNT = 2;

  // Single source of truth for the ESTAC handshake UI.
  // OFFER_READY / ANSWER_READY represent the same "file is ready to drag" step
  // for the caller (offer) and the callee (answer) respectively.
  const Phase = Object.freeze({
    IDLE: "idle",
    GENERATING_OFFER: "generating-offer",
    OFFER_READY: "offer-ready",
    GENERATING_ANSWER: "generating-answer",
    ANSWER_READY: "answer-ready",
    READING_DROP: "reading-drop",
    VALIDATING_ANSWER: "validating-answer",
    CONNECTED: "connected",
    DROP_INVALID: "drop-invalid",
  });

  let phase = Phase.IDLE;
  let dropInvalidFallback = Phase.IDLE;
  let dropRecoveryTimer = null;
  let dropErrorText = "";
  let isDragOver = false;
  let title = typeof initialTitle === "string" ? initialTitle : "";
  let conversation_id = null;
  let estac_path = "";
  let isValidConversation = false;
  let handshakeAwaitingChat = false;
  let chatReadySignal = false;
  let readySent = false;
  let awaitingChatTimer = null;
  let offRtcEvents = null;
  const HANDSHAKE_READY_TIMEOUT_MS = 60 * 1000;

  // While a rejected drop is being shown, the generation panel keeps showing
  // whichever state the user was in before the drop.
  $: panelPhase = phase === Phase.DROP_INVALID ? dropInvalidFallback : phase;
  $: dragFilePath =
    panelPhase === Phase.OFFER_READY || panelPhase === Phase.ANSWER_READY
      ? estac_path
      : null;
  $: genClass =
    panelPhase === Phase.OFFER_READY || panelPhase === Phase.ANSWER_READY
      ? "gen-sdp-allow-drag"
      : panelPhase === Phase.IDLE
        ? "gen-sdp-enabled"
        : "gen-sdp-disabled";
  $: dropClass =
    phase === Phase.DROP_INVALID
      ? "drop-sdp-illegal-drop"
      : phase === Phase.READING_DROP
        ? "drop-sdp-dropping"
        : phase === Phase.IDLE || phase === Phase.OFFER_READY
          ? isDragOver
            ? "drop-sdp-enabled-dragover"
            : "drop-sdp-enabled"
          : "drop-sdp-disabled";

  $: genHelp =
    panelPhase === Phase.IDLE
      ? "Click here to generate Estac file."
      : panelPhase === Phase.GENERATING_OFFER ||
          panelPhase === Phase.GENERATING_ANSWER
        ? "Estac file generation in progress."
        : panelPhase === Phase.OFFER_READY || panelPhase === Phase.ANSWER_READY
          ? "Drag and drop the Estac file"
          : panelPhase === Phase.READING_DROP
            ? "Reading dropped Estac file..."
            : panelPhase === Phase.VALIDATING_ANSWER
              ? "Establishing connection..."
              : panelPhase === Phase.CONNECTED
                ? "Conversation established."
                : "Click here to generate Estac file.";
  $: dropHelp =
    phase === Phase.IDLE || phase === Phase.OFFER_READY
      ? isDragOver
        ? "Release to drop the Estac file here."
        : "Drop the Estac file here to receive Estac file."
      : phase === Phase.READING_DROP
        ? "Receiving Estac file..."
        : phase === Phase.DROP_INVALID
          ? dropErrorText || "Wrong or corrupted file dropped."
          : phase === Phase.GENERATING_OFFER
            ? "Waiting for Estac file generation..."
            : "Estac file received successfully.";

  function resetStates() {
    if (conversation_id !== null && !isValidConversation) {
      notifyConversationState("disconnected", conversation_id);
    }
    clearTimeout(dropRecoveryTimer);
    dropRecoveryTimer = null;
    dropErrorText = "";
    clearTimeout(awaitingChatTimer);
    awaitingChatTimer = null;
    phase = Phase.IDLE;
    dropInvalidFallback = Phase.IDLE;
    isDragOver = false;
    conversation_id = null;
    estac_path = "";
    isValidConversation = false;
    handshakeAwaitingChat = false;
    chatReadySignal = false;
    readySent = false;
  }

  function notifyConversationState(state, convId = conversation_id) {
    if (convId === null || convId === undefined) return;
    try {
      onConversation({ conv_id: convId, title: title.trim(), state });
    } catch (error) {
      window.logger.warnMessage(
        `[New Chat Subpage]: Failed to notify conversation state: ${error.message}`,
      );
    }
  }

  function maybeEnterChat() {
    if (readySent || !handshakeAwaitingChat || !chatReadySignal || conversation_id === null) {
      return;
    }
    readySent = true;
    isValidConversation = true;
    phase = Phase.CONNECTED;
    clearTimeout(awaitingChatTimer);
    awaitingChatTimer = null;
    try {
      ready({ conv_id: conversation_id, title: title.trim() });
    } catch (error) {
      window.logger.errorMessage(
        `[New Chat Subpage]: Error entering conversation: ${error.message}`,
      );
    }
  }

  function handleRtcEvent(payload) {
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "conversation-ready" && payload.conv_id === conversation_id) {
      chatReadySignal = true;
      maybeEnterChat();
    }
  }

  function waitForCallerChatChannel() {
    handshakeAwaitingChat = true;
    maybeEnterChat();
    if (readySent) return;
    clearTimeout(awaitingChatTimer);
    awaitingChatTimer = setTimeout(() => {
      awaitingChatTimer = null;
      if (!readySent) {
        window.logger.logMessage("[New Chat Subpage]: Timed out waiting for the chat channel.");
        alert("Failed to establish the connection, reason: timed out waiting for the chat channel.");
        resetStates();
      }
    }, HANDSHAKE_READY_TIMEOUT_MS);
  }

  function markDropInvalid(fallbackPhase, message = "") {
    clearTimeout(dropRecoveryTimer);
    dropInvalidFallback = fallbackPhase;
    dropErrorText = message;
    isDragOver = false;
    phase = Phase.DROP_INVALID;
    dropRecoveryTimer = setTimeout(() => {
      dropRecoveryTimer = null;
      dropErrorText = "";
      if (phase === Phase.DROP_INVALID) {
        phase = dropInvalidFallback;
      }
    }, 2500);
  }

  async function genSDPOnClick() {
    if (phase === Phase.GENERATING_OFFER || phase === Phase.GENERATING_ANSWER) {
      window.logger.warnMessage(
        "[New Chat Subpage]: Generation of SDP is already disabled.",
      );
      return;
    }
    if (phase !== Phase.IDLE) {
      return;
    }

    phase = Phase.GENERATING_OFFER; // also guards against re-entry
    window.logger.logMessage("[New Chat Subpage]: Generating SDP...");
    try {
      const result =
        reconnectConvId !== null
          ? await window.rtchost.bstrapConv(reconnectConvId)
          : await window.rtchost.bstrapConv();
      window.logger.logMessage(
        `[New Chat Subpage]: SDP generated successfully at: ${result.estac_path}.`,
      );
      conversation_id = result.conv_id;
      estac_path = result.estac_path;
      phase = Phase.OFFER_READY;
      notifyConversationState("connecting");
    } catch (error) {
      window.logger.logMessage(
        `[New Chat Subpage]: Error during SDP generation: (${error.message}).`,
      );
      alert(`Failed to generate the Estac file, reason: ${error.message}`);
      resetStates();
    }
  }

  function onDragStart(event) {
    event.preventDefault();
    if (!dragFilePath) {
      return;
    }
    window.logger.logMessage(
      "[New Chat Subpage]: Setting drag-and-drop for file: " + dragFilePath,
    );
    window.estac.dragStart(dragFilePath);
  }

  async function generateAnswer(conversation_info) {
    conversation_id = conversation_info.conv_id;
    phase = Phase.GENERATING_ANSWER;
    window.logger.logMessage(
      "[New Chat Subpage]: Generating SDP, this is the first time...",
    );

    try {
      const result = await window.rtchost.bstrapConvAnswer(conversation_info);
      window.logger.logMessage(
        `[New Chat Subpage]: SDP generated successfully at: ${result.estac_path}.`,
      );
      estac_path = result.estac_path;
      phase = Phase.ANSWER_READY;
      notifyConversationState("connecting");
      handshakeAwaitingChat = true;
      maybeEnterChat();
    } catch (error) {
      window.logger.logMessage(
        `[New Chat Subpage]: Error during SDP generation on drop: ${error.message}`,
      );
      alert(`Failed to generate the Estac file, reason: ${error.message}`);
      resetStates();
    }
  }

  async function validateConversation(conversation_info) {
    window.logger.logMessage(
      "[New Chat Subpage]: Checking validity of dropped conversation info...",
    );
    if (conversation_id !== conversation_info.conv_id) {
      window.logger.logMessage(
        "[New Chat Subpage]: Invalid conversation info received.",
      );
      throw new Error(
        `Answer does not match the current offer (expected ${conversation_id}, got ${conversation_info.conv_id}).`,
      );
    }

    window.logger.logMessage(
      "[New Chat Subpage]: Valid conversation info received.",
    );
    phase = Phase.VALIDATING_ANSWER;
    try {
      await window.rtchost.loadSdpAndIces(conversation_info);
    } catch (error) {
      window.logger.logMessage(
        `[New Chat Subpage]: Error loading SDP and ICEs: ${error.message}`,
      );
      alert(`Failed to load the Estac file, reason: ${error.message}`);
      resetStates();
      return;
    }

    // At here, the connection should be established
    try {
      await window.rtchost.newConnection(conversation_id, "chat");
      for (let lane = 0; lane < FILE_LANE_COUNT; lane += 1) {
        await window.rtchost.newConnection(conversation_id, "file");
      }
    } catch (error) {
      window.logger.logMessage(
        `[New Chat Subpage]: Error establishing new connection: ${error.message}`,
      );
      alert(`Failed to establish the connection, reason: ${error.message}`);
      resetStates();
      return;
    }

    waitForCallerChatChannel();
  }

  function isDropEnabled() {
    return phase === Phase.IDLE || phase === Phase.OFFER_READY;
  }

  function onDragOver(event) {
    event.preventDefault();
    if (!isDropEnabled()) {
      return;
    }
    isDragOver = true;
  }

  function onDragLeave(event) {
    event.preventDefault();
    if (!isDropEnabled()) {
      return;
    }
    isDragOver = false;
  }

  async function onDrop(event) {
    event.preventDefault();
    if (!isDropEnabled()) {
      return;
    }

    const dropPhase = phase; // IDLE = callee side, OFFER_READY = caller side
    dropErrorText = "";
    isDragOver = false;
    phase = Phase.READING_DROP;
    window.logger.logMessage(
      "[New Chat Subpage]: Setting drop area for receiving SDP.",
    );
    try {
      let conversation_info = null;
      if (event.dataTransfer.files.length > 0) {
        const file = event.dataTransfer.files[0];
        conversation_info = await window.estac.dropBuffer({
          name: file.name,
          data: await file.arrayBuffer(),
        });
      } else {
        const url = event.dataTransfer.getData("text/uri-list");
        conversation_info = await window.estac.dropUrl(url);
      }

      if (!conversation_info) {
        throw new Error("No valide information obtained from dropped SDP.");
      }

      window.logger.logMessage(
        `[New Chat Subpage]: SDP dropped successfully: ${conversation_info.conv_id}.`,
      );

      if (dropPhase === Phase.IDLE) {
        // No generation yet: this is the callee side
        if (conversation_info.isoffer !== true) {
          throw new Error(
            "This is an answer file, not an offer. Drop it on the page that is waiting for the answer.",
          );
        }
        await generateAnswer(conversation_info);
      } else {
        // Offer already generated: assume the dropped file is the answer
        if (conversation_info.isoffer !== false) {
          throw new Error(
            "This is an offer file. Only the matching answer can be dropped here.",
          );
        }
        await validateConversation(conversation_info);
      }
    } catch (error) {
      window.logger.logMessage(
        `[New Chat Subpage]: Error during SDP drop: (${error.message})`,
      );
      markDropInvalid(dropPhase, error.message);
    }
  }

  onMount(() => {
    if (typeof window.rtchost.onEvent === "function") {
      offRtcEvents = window.rtchost.onEvent(handleRtcEvent);
    }
  });

  onDestroy(() => {
    clearTimeout(dropRecoveryTimer);
    clearTimeout(awaitingChatTimer);
    if (typeof offRtcEvents === "function") {
      try {
        offRtcEvents();
      } catch (error) {
        window.logger.warnMessage(`[New Chat Subpage]: Failed to remove RTC event listener (${error.message}).`);
      }
    }
    if (browser) {
      if (!isValidConversation && conversation_id) {
        window.logger.logMessage(
          `[New Chat Subpage]: Cleaning up invalid conversation ID: ${conversation_id}`,
        );
        notifyConversationState("disconnected", conversation_id);
      }
    }
  });
</script>

<div class="form-container">
  <p class="title">Conversation</p>
  <hr class="sepline" />
  <div class="conversation-info-form">
    <p class="subTitle">Title</p>
    <input
      id="title-input"
      placeholder="Title of the converstation goes to here..."
      bind:value={title}
      readonly={reconnectConvId !== null}
    />
  </div>
  <p class="title">Generate Estac</p>
  <hr class="sepline" />
  <div
    role="button"
    aria-labelledby="Generate SDP"
    tabindex=""
    onclick={genSDPOnClick}
    onkeydown={(e) => e.key === "Enter" && genSDPOnClick()}
    class="gen-sdp-base {genClass}"
    draggable={dragFilePath !== null ? "true" : "false"}
    ondragstart={onDragStart}
  >
    {#if dragFilePath !== null}
      <IconDragclick scale="2" />
    {:else if panelPhase === Phase.IDLE}
      <IconGensdp scale="2" />
    {:else if panelPhase === Phase.CONNECTED}
      <IconCheck scale="2" />
    {:else}
      <IconHourglass scale="2" />
    {/if}
    <p class="help-text">{genHelp}</p>
  </div>
  <p class="title">Receive Estac</p>
  <hr class="sepline" />
  <div
    class="drop-sdp-base {dropClass}"
    role="region"
    aria-label="Receive Estac file"
    ondragover={onDragOver}
    ondragleave={onDragLeave}
    ondrop={onDrop}
  >
    {#if dropClass === "drop-sdp-enabled"}
      <IconOpenfile scale="2" />
    {:else if dropClass === "drop-sdp-enabled-dragover"}
      <IconDragclick scale="2" />
    {:else if dropClass === "drop-sdp-disabled"}
      <IconCheck scale="2" />
    {:else if dropClass === "drop-sdp-illegal-drop"}
      <IconBlock scale="2" />
    {:else if dropClass === "drop-sdp-dropping"}
      <IconHourglass scale="2" />
    {/if}
    <p class="help-text">{dropHelp}</p>
  </div>
</div>

<style>
  .form-container {
    padding: 40px;
    font-size: 24px;
    min-width: 400px;
    width: 80%;
    max-width: 600px;
    align-self: center;
    margin: 20px;
    border-radius: 20px;
    background-color: var(--clr-surface-a20);
  }

  .title {
    margin: 0;
    font-size: 30px;
    font-weight: bold;
    color: var(--clr-light-a0);
  }

  .sepline {
    margin: 0;
    padding: 0;
    border-width: 1px;
    border-color: var(--clr-light-a10);
  }

  .conversation-info-form {
    margin: 0;
    padding: 10px 0px 10px 0px;
    width: 100%;
  }

  .subTitle {
    margin: 0;
    padding: 0;
    font-size: 20px;
    color: var(--clr-light-a0);
    font-weight: bold;
  }

  #title-input {
    padding: 7px 10px 7px 10px;
    border-radius: 8px;
    outline: none;
    font-size: 15px;
    border: 1px solid var(--clr-surface-tonal-a30);
    background-color: var(--clr-surface-a20);
    color: var(--clr-light-a0);
    width: calc(100% - 20px);
    align-self: center;
  }

  #title-input:focus {
    border: 1px solid var(--clr-primary-a0);
  }

  .gen-sdp-base {
    margin: 20px;
    border-radius: 15px;
    height: 150px;
    display: flex;
    align-items: center;
    justify-content: space-evenly;
  }

  .gen-sdp-enabled {
    border: 2px dashed var(--clr-surface-tonal-a30);
    cursor: pointer;
    background-color: var(--clr-surface-tonal-a10);
    color: var(--clr-surface-tonal-a30);
    fill: var(--clr-surface-tonal-a30);
  }

  .gen-sdp-enabled:hover {
    border: 2px dashed var(--clr-primary-a10);
    background-color: var(--clr-surface-tonal-a20);
    color: var(--clr-primary-a30);
    fill: var(--clr-primary-a30);
  }

  .gen-sdp-disabled {
    border: 2px dashed var(--clr-surface-tonal-a30);
    cursor: not-allowed;
    background-color: var(--clr-surface-tonal-a10);
    color: var(--clr-surface-tonal-a30);
    fill: var(--clr-surface-tonal-a30);
  }

  .gen-sdp-allow-drag {
    border: 2px dashed var(--clr-primary-a30);
    background-color: var(--clr-surface-a20);
    color: var(--clr-primary-a30);
    fill: var(--clr-primary-a30);
  }

  .drop-sdp-base {
    margin: 20px;
    border-radius: 15px;
    height: 150px;
    display: flex;
    align-items: center;
    justify-content: space-evenly;
  }

  .drop-sdp-enabled {
    border: 2px dashed var(--clr-surface-tonal-a30);
    background-color: var(--clr-surface-tonal-a10);
    color: var(--clr-surface-tonal-a30);
    fill: var(--clr-surface-tonal-a30);
  }

  .drop-sdp-illegal-drop {
    cursor: not-allowed;
    border: 2px dashed var(--clr-danger-a10);
    background-color: var(--clr-danger-a0);
    color: var(--clr-danger-a10);
    fill: var(--clr-danger-a10);
  }

  .drop-sdp-enabled-dragover {
    border: 2px dashed var(--clr-primary-a30);
    background-color: var(--clr-surface-tonal-a20);
    color: var(--clr-primary-a30);
    fill: var(--clr-primary-a30);
  }

  .drop-sdp-disabled {
    border: 2px dashed var(--clr-primary-a30);
    background-color: var(--clr-surface-tonal-a20);
    color: var(--clr-primary-a30);
    fill: var(--clr-primary-a30);
  }

  .drop-sdp-dropping {
    border: 2px dashed var(--clr-primary-a30);
    background-color: var(--clr-surface-tonal-a20);
    color: var(--clr-primary-a30);
    fill: var(--clr-primary-a30);
  }

  .help-text {
    font-size: 18px;
  }
</style>
