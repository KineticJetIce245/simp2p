<svelte:options customElement="chat-subpage" />

<script>
  import { onDestroy, onMount } from "svelte";

  import "$lib/theme.css";
  let messages = $state([]);
  let message_observer = null;

  export const self = {
    addMessage: (next_message) => {
      messages = [...messages, next_message];
    },
    switchMessages: (new_messages_log) => {
      messages = new_messages_log;
    },
  };

  onMount(() => {
    let messageHolder = document.querySelector(".message-holder");
    message_observer = new MutationObserver(() => {
      messageHolder.scrollIntoView({ behavior: "smooth", block: "end" });
    });
    message_observer.observe(messageHolder, { childList: true });
  });

  onDestroy(() => {
    message_observer?.disconnect();
    message_observer = null;
  });
</script>

<div class="message-holder">
  {#each messages as msg (msg)}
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
</style>
