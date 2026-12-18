const { app, BrowserWindow, ipcMain } = require("electron");
const { logToFile } = require("./svr/main/logger.cjs");
const { createEstacFile, clearEstacFiles, receiveEstacBuffer, receiveEstacUrl, encodeData, decodeData } = require("./svr/main/estac_file_ops.cjs");
const { randomUUID } = require("crypto");
const path = require("path");

// Dev-only helpers (hot reload, devtools) must never run in a production build.
if (process.env.VITE_DEV) {
  require("electron-reload")(__dirname, {
    electron: path.join(__dirname, "node_modules", ".bin", "electron"),
  });
}

const RTC_HOST_REPLY_TIMEOUT_MS = 60 * 1000;

let rtc_host = null;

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

  win.on("closed", () => {
    if (process.platform !== "darwin") {
      clearEstacFiles();
      app.quit();
    }
  });
}

app.whenReady().then(() => {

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
    icon: "./svr/assets/icon/dragclick.png"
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
function proxyToRtcHost(requestChannel, ...args) {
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
    }, RTC_HOST_REPLY_TIMEOUT_MS);
    rtc_host.webContents.send(requestChannel, replyChannel, ...args);
  });
}

ipcMain.handle("rtchost-bstrap-conv", async (event) => {
  assertTrustedSender(event);
  return proxyToRtcHost("rtchost-on-bstrap-conv-request");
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
