<svelte:options customElement="chat-subpage" />

<script>
  import { onDestroy, onMount } from "svelte";

  import "$lib/theme.css";
  let messages = $state([]);
  let message_observer = null;
  let message_holder = null;
  let { onFileAction = () => {} } = $props();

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

  function formatDuration(seconds) {
    const value = Math.max(0, Math.ceil(seconds));
    if (value < 60) return `${value}s`;
    const minutes = Math.floor(value / 60);
    const rest = value % 60;
    return `${minutes}m ${rest}s`;
  }

  function progressRateText(msg) {
    if (!Number.isFinite(msg.speed) || msg.speed <= 0) return "";
    const rate = `${formatBytes(msg.speed)}/s`;
    const remaining = Math.max(0, (msg.total ?? 0) - (msg.transferred ?? 0));
    if (remaining > 0) {
      return ` · ${rate}, ETA ${formatDuration(remaining / msg.speed)}`;
    }
    return ` · ${rate}`;
  }

  function fileStateText(msg) {
    const total = Number.isFinite(msg.total) ? Math.max(0, msg.total) : 0;
    const transferred = Number.isFinite(msg.transferred) ? Math.max(0, msg.transferred) : 0;
    const pct = total > 0 ? Math.min(100, Math.floor((Math.min(transferred, total) / total) * 100)) : 0;
    switch (msg.state) {
      case "waiting":
        return "Waiting for the other side to accept the file invitation...";
      case "invited":
        return "File invitation - click to choose where to save";
      case "prompting":
        return "Choose where to save the file...";
      case "accepted":
        return "Accepted - preparing to send...";
      case "sending":
        return `Sending... ${pct}% (${formatBytes(transferred)} / ${formatBytes(total)})${progressRateText(msg)}`;
      case "receiving":
        return `Receiving... ${pct}% (${formatBytes(transferred)} / ${formatBytes(total)})${progressRateText(msg)}`;
      case "completed":
        return msg.direction === "receive"
          ? msg.path
            ? `Saved to ${msg.path}`
            : "Received"
          : "Sent";
      case "cancelled":
        return "Cancelled";
      case "failed":
        return msg.error ? `Failed: ${msg.error}` : "Failed";
      default:
        return msg.state || "Unknown state";
    }
  }

  function isInvite(msg) {
    return msg.kind === "file" && msg.direction === "receive" && msg.state === "invited";
  }

  function triggerFileAction(action, msg, event) {
    event?.stopPropagation();
    if (typeof onFileAction === "function") {
      onFileAction(action, msg);
    }
  }

  function onFileCardClick(msg) {
    if (isInvite(msg)) {
      triggerFileAction("accept", msg);
    }
  }

  function onFileCardKeydown(event, msg) {
    if (isInvite(msg) && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      triggerFileAction("accept", msg);
    }
  }

  export const self = {
    addMessage: (next_message) => {
      messages = [...messages, next_message];
    },
    switchMessages: (new_messages_log) => {
      messages = new_messages_log;
    },
    upsertFileMessage: (transfer_id, patch) => {
      const index = messages.findIndex(
        (msg) => msg.kind === "file" && msg.transfer_id === transfer_id,
      );
      if (index === -1) {
        messages = [...messages, { id: `file-${transfer_id}`, ...patch }];
      } else {
        messages = messages.map((msg, i) =>
          i === index ? { ...msg, ...patch, time: msg.time ?? patch.time } : msg,
        );
      }
    },
  };

  onMount(() => {
    if (!message_holder) return;
    message_observer = new MutationObserver(() => {
      message_holder.scrollIntoView({ behavior: "smooth", block: "end" });
    });
    message_observer.observe(message_holder, { childList: true });
  });

  onDestroy(() => {
    message_observer?.disconnect();
    message_observer = null;
  });
</script>

<div class="message-holder" bind:this={message_holder}>
  {#each messages as msg (msg.id ?? msg)}
    {#if msg.kind === "file"}
      <div
        class="message file-message {msg.isLocal === true
          ? 'local-message'
          : 'remote-message'}"
      >
        <div
          class="message-info {msg.isLocal === true
            ? 'local-message'
            : 'remote-message'}"
        >
          <div>
            <b>{msg.isLocal === true ? "Local" : "Remote"}</b>: {msg.time}
          </div>
        </div>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div
          class="file-card {isInvite(msg) ? 'file-card-invited' : ''} {msg.state === 'completed'
            ? 'file-card-completed'
            : ''}"
          role={isInvite(msg) ? "button" : "group"}
          tabindex={isInvite(msg) ? 0 : -1}
          aria-label={isInvite(msg) ? `Receive file ${msg.name}` : `File ${msg.name}`}
          onclick={() => onFileCardClick(msg)}
          onkeydown={(event) => onFileCardKeydown(event, msg)}
        >
          <div class="file-row">
            <span class="file-name">{msg.name}</span>
            <span class="file-size">{formatBytes(msg.total)}</span>
          </div>
          <div class="file-state">{fileStateText(msg)}</div>
          {#if msg.total > 0 && (msg.state === "sending" || msg.state === "receiving")}
            <progress value={msg.transferred} max={msg.total}></progress>
          {/if}
          {#if msg.direction === "receive" && msg.state === "invited"}
            <div class="file-actions">
              <button
                class="file-action-primary"
                onclick={(event) => triggerFileAction("accept", msg, event)}
              >
                保存并接收
              </button>
              <button onclick={(event) => triggerFileAction("decline", msg, event)}>
                拒绝
              </button>
            </div>
          {:else if msg.direction === "send" && (msg.state === "waiting" || msg.state === "accepted" || msg.state === "sending")}
            <div class="file-actions">
              <button onclick={(event) => triggerFileAction("cancel", msg, event)}>
                取消
              </button>
            </div>
          {/if}
        </div>
      </div>
    {:else}
      <div
        class="message {msg.isLocal === true
          ? 'local-message'
          : 'remote-message'}"
      >
        <div
          class="message-info {msg.isLocal === true
            ? 'local-message'
            : 'remote-message'}"
        >
          <div>
            <b>{msg.isLocal === true ? "Local" : "Remote"}</b>: {msg.time}
          </div>
        </div>
        {msg.text}
      </div>
    {/if}
  {/each}
</div>

<style>
  .message-holder {
    display: flex;
    flex-direction: column;
    padding: 10px;
  }

  .message {
    color: var(--clr-light-a0);
    margin-bottom: 15px;
    padding: 10px 15px;
    border-radius: 10px;
    max-width: 70%;
    font-size: 18px;
    word-break: break-all;
    align-items: end;
  }

  .message-info {
    font-size: 12px;
    color: var(--clr-primary-a0);
  }

  .local-message {
    align-self: flex-end;
    display: flex;
    flex-direction: column;
  }

  .remote-message {
    align-self: flex-start;
    display: flex;
    flex-direction: column;
  }

  .file-message {
    padding: 0;
    min-width: 280px;
  }

  .file-card {
    margin-top: 6px;
    padding: 12px 14px;
    border-radius: 12px;
    border: 1px solid var(--clr-surface-tonal-a30);
    background-color: var(--clr-surface-a20);
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 15px;
    outline: none;
  }

  .file-card-invited {
    cursor: pointer;
    border-color: var(--clr-primary-a30);
    background-color: var(--clr-surface-tonal-a20);
  }

  .file-card-invited:hover,
  .file-card-invited:focus-visible {
    border-color: var(--clr-primary-a10);
    background-color: var(--clr-surface-a30);
  }

  .file-card-completed {
    border-color: var(--clr-primary-a30);
  }

  .file-row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
  }

  .file-name {
    font-weight: bold;
    overflow-wrap: anywhere;
  }

  .file-size {
    font-size: 12px;
    color: var(--clr-primary-a30);
    white-space: nowrap;
  }

  .file-state {
    font-size: 13px;
    overflow-wrap: anywhere;
  }

  .file-card progress {
    width: 100%;
    height: 8px;
  }

  .file-actions {
    display: flex;
    gap: 8px;
    margin-top: 2px;
  }

  .file-actions button {
    padding: 6px 12px;
    border: 1px solid var(--clr-surface-tonal-a30);
    border-radius: 8px;
    cursor: pointer;
    font-size: 13px;
    background-color: var(--clr-surface-a10);
    color: var(--clr-light-a0);
  }

  .file-actions button:hover {
    border-color: var(--clr-primary-a30);
  }

  .file-actions .file-action-primary {
    border-color: var(--clr-primary-a0);
    background-color: var(--clr-primary-a0);
  }

  .file-actions .file-action-primary:hover {
    background-color: var(--clr-primary-a20);
  }
</style>
