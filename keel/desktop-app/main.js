/* Keel Desktop — Electron shell.
   Spawns the keel sidecar (Python bridge on 127.0.0.1), waits for its
   printed URL line on stderr, then loads it in a framed BrowserWindow.
   Fully offline/self-contained: no network calls beyond 127.0.0.1 and the
   provider the user configures. */
import { app, BrowserWindow, shell, Menu, ipcMain } from "electron";
import { spawn, execFileSync } from "child_process";
import {
  randomBytes, createHash, createPublicKey, verify as verifyEd25519,
} from "crypto";
import { join, dirname, basename } from "path";
import {
  existsSync, createWriteStream, writeFileSync, unlinkSync, mkdirSync, readFileSync,
  renameSync,
} from "fs";
import http from "http";
import https from "https";
import net from "net";
import { fileURLToPath } from "url";
// Agent F owns this module. Contract:
//   resolveRenderer({ resourcesPath, env }) ->
//     { mode: "unified"|"legacy"|"mirror", uiDir: string|null, reason: string }
import { resolveRenderer } from "./renderer-policy.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

let mainWindow = null;
let splash = null;
let failureWindow = null;
let sidecar = null;
let uiServer = null;
let sidecarPort = 0;
let sidecarToken = "";
let quitting = false;
let shuttingDown = false;
let uiExitNotified = false;

const LOG = () => join(app.getPath("userData"), "sidecar.log");
const UI_LOG = () => join(app.getPath("userData"), "ui-server.log");

function readyTimeoutMs() {
  const raw = Number(process.env.KEEL_RENDERER_READY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 30000;
}

// Diagnostics only. Never write a token value to a log; at most its length
// and a four-character prefix, as required by the integration contract.
function appendLog(file, line) {
  try {
    createWriteStream(file, { flags: "a" }).end(`${line}\n`);
  } catch {
    /* logging must never break startup */
  }
}

// Single place that stops a spawned child. Every exit path must go through
// here: window close, before-quit, and the startup-failure path (which can
// close the app without emitting before-quit).
function stopChild(proc) {
  if (!proc) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      // The PyInstaller one-file sidecar launches a child process that owns
      // the listening socket. TerminateProcess (what proc.kill() does on
      // Windows) only kills the bootloader and leaves that child orphaned —
      // this is what previously kept keel.exe holding the built artifact
      // open. /T walks the whole tree; /F forces it. The same applies to the
      // Fleet Next server, which can spawn its own worker processes.
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"],
                   { stdio: "ignore", windowsHide: true, timeout: 5000 });
    } else {
      proc.kill("SIGTERM");
    }
  } catch {
    try { proc.kill(); } catch { /* already gone */ }
  }
}

function stopSidecar() {
  if (!sidecar) return;
  const proc = sidecar;
  sidecar = null;
  stopChild(proc);
}

function stopUiServer() {
  if (!uiServer) return;
  const proc = uiServer;
  uiServer = null;
  stopChild(proc);
}

function stopAllChildren() {
  // Mark shutdown first so child "exit" listeners do not mistake an
  // intentional teardown for a crash and pop up a second error dialog.
  shuttingDown = true;
  // Stop the bridge first so the UI server cannot keep issuing requests to a
  // dying upstream, then tear down the UI server. Both are idempotent.
  stopSidecar();
  stopUiServer();
}

function bundledSidecar() {
  const res = process.resourcesPath;
  const candidates = [
    join(res, "keel", "keel.exe"),
    join(res, "keel", "keel"),
    join(res, "sidecar", "keel.exe"),
    join(res, "sidecar", "keel"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

// The packaged desktop product MUST render the full local UI (desktop/ui),
// not the restricted browser-only mirror (site/app.html). The mirror is kept
// only as an explicit rollback/diagnostic path:
//   KEEL_UI_PROFILE=mirror  -> force resources/site (legacy behaviour)
//   KEEL_UI_DIR=<dir>       -> explicit override (advanced; must have index.html)
// Returning null is intentional: it lets the frozen sidecar serve the
// desktop/ui it bundles itself (sidecar.spec:29) when no local root is shipped.
function uiRoot() {
  const res = process.resourcesPath;
  const explicit = process.env.KEEL_UI_DIR;
  if (explicit && existsSync(join(explicit, "index.html"))) return explicit;
  if (String(process.env.KEEL_UI_PROFILE || "").toLowerCase() === "mirror") {
    const mirror = join(res, "site");
    if (existsSync(join(mirror, "index.html"))) return mirror;
  }
  const candidates = [
    join(res, "desktop", "ui"), // full local UI (shipped in production)
    join(res, "ui"),            // legacy local layout
  ];
  for (const c of candidates) if (existsSync(join(c, "index.html"))) return c;
  return null;
}

async function waitForSidecarUrl(proc, ms = 30000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => fail(new Error("sidecar did not print its URL within 30s")), ms);

    // Remove only our own listeners. removeAllListeners("data") would also
    // detach the pipe(log) stream installed in startSidecar(), silencing the
    // diagnostic log for the rest of the session.
    function cleanup() {
      clearTimeout(timer);
      proc.stdout.removeListener("data", onData);
      proc.stderr.removeListener("data", onData);
      proc.removeListener("error", onError);
      proc.removeListener("exit", onExit);
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }
    function onData(chunk) {
      buf += chunk.toString();
      const m = buf.match(/keel webapp running at (\S+)/);
      if (!m) return;
      let url;
      try {
        url = new URL(m[1]); // accepts any token charset; validates loopback + token
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("bad url");
        if (!url.searchParams.get("t")) throw new Error("missing token");
      } catch {
        fail(new Error(`sidecar printed an invalid URL: ${m[1]}`));
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(m[1]); // preserve the exact token string from the bridge
    }
    function onError(err) { fail(err); }
    function onExit(code) { fail(new Error(`sidecar exited early (code ${code})`)); }

    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("error", onError);
    proc.on("exit", onExit);
  });
}

// `uiDir` comes from renderer-policy.js and is non-null only for legacy /
// mirror. Unified mode passes null: the standalone Next app owns `/`, and the
// sidecar is used purely as the API bridge.
function startSidecar(uiDir) {
  sidecarToken = randomBytes(18).toString("base64url");
  const env = {
    ...process.env,
    KEEL_TOKEN: sidecarToken,
    KEEL_NO_BANNER: "1",
  };

  const bin = bundledSidecar();
  let cmd, args;
  if (bin) {
    // production: bundled PyInstaller binary, fully self-contained
    env.KEEL_UI_DIR = uiDir || undefined;
    cmd = bin;
    args = ["serve", "--port", "0"];
  } else if (process.env.KEEL_SIDE_CAR) {
    // developer override: path to a keel.py bundle. `undefined` removes the
    // variable entirely; null would be stringified to "null" by spawn().
    env.KEEL_UI_DIR = uiDir || undefined;
    cmd = process.env.KEEL_SIDE_CAR;
    args = ["serve", "--port", "0"];
  } else {
    // day-to-day development: system Python running the repo
    const repoRoot = join(
      process.env.KEEL_REPO || join(process.cwd(), ".."),
    );
    env.PYTHONPATH = join(repoRoot, "src");
    env.KEEL_UI_DIR = uiDir || join(repoRoot, "desktop", "ui");
    cmd = process.env.KEEL_PYTHON || "python";
    args = ["-m", "keel", "serve", "--port", "0"];
  }

  // tee stderr/stdout into userData for diagnosis
  try {
    const log = createWriteStream(LOG(), { flags: "a" });
    env.PYTHONIOENCODING = "utf-8";
    sidecar = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    sidecar.stdout.pipe(log);
    sidecar.stderr.pipe(log);
  } catch (err) {
    throw new Error(`failed to spawn sidecar: ${err.message}`);
  }
  // --port 0: the bridge binds an ephemeral loopback port and prints the real
  // one, which waitForSidecarUrl already parses. No choose/bind race.
  return waitForSidecarUrl(sidecar, readyTimeoutMs());
}

// ---------------------------------------------------------------------------
// Unified renderer host: packaged Fleet Next standalone server.
// The sidecar stays the only credential holder; its token is handed to the
// Next process through the environment and injected by its BFF. Electron only
// ever loads a token-free loopback URL, so no credential can reach the loaded
// HTML/JS or localStorage.
// ---------------------------------------------------------------------------

// Ask the OS for a free loopback port instead of guessing one. The socket is
// released before the child binds it; the readiness probe below confirms the
// child actually owns the port before any window is opened.
function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function fleetNextRuntimeDir(uiDir) {
  const candidates = [
    process.env.KEEL_RENDERER_UNIFIED_DIR, // contract §4.2 diagnostic override
    uiDir,                                 // from renderer-policy.js
    join(process.resourcesPath, "fleet-next"),
  ];
  for (const dir of candidates) {
    if (typeof dir === "string" && dir && existsSync(join(dir, "server.js"))) {
      return dir;
    }
  }
  return null;
}

// No system Node is shipped with the packaged app. The Electron executable
// becomes a plain Node host via ELECTRON_RUN_AS_NODE, set in the CHILD env
// only (contract §1.3).
function nodeExecutable() {
  return process.execPath;
}

function nextPort() {
  const raw = Number(process.env.KEEL_RENDERER_PORT);
  if (Number.isInteger(raw) && raw > 0 && raw < 65536) return raw;
  return null;
}

// Resolve only when the server really answers HTTP on the chosen port. A
// stdout "ready" line is captured for diagnostics but is not trusted on its
// own: a process can print it before the listener is up.
function waitForUiServer(proc, port, ms = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let output = "";
    const url = `http://127.0.0.1:${port}/`;

    function cleanup() {
      clearTimeout(timer);
      clearInterval(poll);
      proc.stdout.removeListener("data", onData);
      proc.stderr.removeListener("data", onData);
      proc.removeListener("error", onError);
      proc.removeListener("exit", onExit);
    }
    function done(err) {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err); else resolve(url);
    }
    function onData(chunk) {
      output += chunk.toString();
      if (output.length > 8000) output = output.slice(-4000);
    }
    function onError(err) {
      done(new Error(`failed to start the Keel UI server: ${err.message}`));
    }
    function onExit(code, signal) {
      const tail = output.trim().slice(-300);
      done(new Error(`the Keel UI server exited before it was ready ` +
                     `(code ${code === null ? signal : code})` +
                     (tail ? `: ${tail}` : "")));
    }
    function probe() {
      if (settled) return;
      const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 1000 },
                           (res) => {
        res.resume();
        // 200 is the standalone server's real ready signal. A 404 here means
        // the wrong process owns the port or static chunks were not shipped.
        if (res.statusCode === 200) done(null);
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => { /* not listening yet — keep polling */ });
    }

    const timer = setTimeout(() => {
      const tail = output.trim().slice(-300);
      done(new Error(`the Keel UI server did not become ready within ${ms / 1000}s ` +
                     `on 127.0.0.1:${port}` + (tail ? `: ${tail}` : "")));
    }, ms);
    const poll = setInterval(probe, 100);

    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("error", onError);
    proc.on("exit", onExit);
    probe();
  });
}

async function startUiServer(sidecarUrl, uiDir) {
  const parsed = new URL(sidecarUrl); // already validated by waitForSidecarUrl
  const token = parsed.searchParams.get("t") || "";
  if (!token) {
    throw new Error("the sidecar returned an unusable bridge token");
  }
  appendLog(UI_LOG(), `bridge token accepted: length=${token.length} prefix=${token.slice(0, 4)}…`);

  const runtimeDir = fleetNextRuntimeDir(uiDir);
  if (!runtimeDir) {
    throw new Error(
      "the Fleet Next standalone runtime is missing: expected server.js at " +
      join(process.resourcesPath, "fleet-next", "server.js"));
  }
  for (const required of [".next/static", "public"]) {
    if (!existsSync(join(runtimeDir, required))) {
      throw new Error(`the Fleet Next runtime is incomplete: missing ${required} in ${runtimeDir}`);
    }
  }

  const node = nodeExecutable();
  const script = join(runtimeDir, "server.js");
  const timeout = readyTimeoutMs();
  const maxAttempts = 2; // one retry for the reserve/release port race

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const port = nextPort() || await reserveLoopbackPort();
    const env = {
      ...process.env,
      // No token in the URL: the BFF injects it server-side as a header.
      KEEL_BRIDGE_URL: `http://127.0.0.1:${parsed.port}`,
      KEEL_BRIDGE_TOKEN: token,
      // Generated Next standalone server.js reads HOSTNAME (default 0.0.0.0),
      // not HOST. Setting HOST alone would expose the UI on all interfaces.
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      ELECTRON_RUN_AS_NODE: "1", // CHILD env only — never in the main process
    };

    let proc;
    try {
      proc = spawn(node, [script], {
        env,
        cwd: runtimeDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      throw new Error(`failed to spawn the Keel UI server (${node} ${script}): ${err.message}`);
    }
    uiServer = proc;

    try {
      const log = createWriteStream(UI_LOG(), { flags: "a" });
      proc.stdout.pipe(log);
      proc.stderr.pipe(log);
    } catch {
      // Losing the diagnostic log must never prevent the UI from starting.
    }
    // An unhandled spawn 'error' crashes the whole shell (main.js:207-209).
    const spawnError = (err) => {
      appendLog(UI_LOG(), `spawn error: ${err.name}`);
    };
    proc.on("error", spawnError);

    try {
      await waitForUiServer(proc, port, timeout);
    } catch (err) {
      proc.removeListener("error", spawnError);
      stopUiServer();
      const earlyExit = proc.exitCode !== null || proc.signalCode !== null;
      if (attempt < maxAttempts && earlyExit && !nextPort()) {
        appendLog(UI_LOG(), `UI server exited during startup on port ${port}; retrying once`);
        continue;
      }
      throw err;
    }
    proc.removeListener("error", spawnError);

    // A post-ready crash is reported honestly; it never silently falls back
    // to another renderer.
    proc.on("exit", (code, signal) => {
      if (shuttingDown || uiExitNotified) return;
      uiExitNotified = true;
      appendLog(UI_LOG(), `UI server exited after ready: ${code === null ? signal : code}`);
      if (!mainWindow) return;
      import("electron").then(({ dialog }) => {
        dialog.showErrorBox(
          "Keel interface stopped",
          "The Keel interface server stopped unexpectedly. Restart Keel to continue.");
      });
    });

    return `http://127.0.0.1:${port}/`;
  }
  throw new Error("the Keel UI server could not be started after two attempts");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

// Branded, readable failure screen. Keeping the app alive until the user
// dismisses it guarantees we never leave a blank window behind.
async function showFailureScreen(err) {
  const message = String((err && err.message) || err || "Unknown error");
  const { dialog } = await import("electron");
  const file = join(app.getPath("userData"), "startup-failure.html");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Keel — could not start</title>
<style>
  :root { color-scheme: dark; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { height: 100%; overflow: hidden; }
  body {
    font-family: "Segoe UI", system-ui, sans-serif;
    background: radial-gradient(1200px 700px at 50% -10%, #2a150c 0%, #080604 60%);
    color: #e8e0d4; display: grid; place-items: center; user-select: none;
  }
  .card { width: min(560px, 88vw); text-align: center; }
  .mark { width: 72px; height: 72px; display: block; margin: 0 auto 12px; }
  .mark path { stroke: #e07a4f; }
  h1 { font-size: 24px; font-weight: 600; }
  .sub { margin-top: 6px; font-size: 13px; color: #9a8f82; }
  .detail { margin-top: 18px; padding: 14px 16px; border: 1px solid rgba(224,122,79,.35);
    border-radius: 8px; background: rgba(8,6,4,.65); font: 12px/1.5 Consolas, monospace;
    color: #e8c3b1; text-align: left; white-space: pre-wrap; word-break: break-word;
    max-height: 180px; overflow: auto; }
  .note { margin-top: 18px; font-size: 12px; color: #6f655a; }
</style></head><body><div class="card">
  <svg class="mark" viewBox="0 0 48 48" fill="none" aria-label="Keel">
    <g stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
      <path d="M20 3v9M20 28v9M3 20h9M28 20h9M8 8l6.5 6.5M25.5 25.5L32 32M32 8l-6.5 6.5M14.5 25.5L8 32" />
      <path d="M12 4.6l3.7 8M24.3 27.4l3.7 8M35.4 12l-8 3.7M12.6 24.3l-8 3.7M28 4.6l-3.7 8M15.7 27.4L12 35.4M35.4 28l-8-3.7M12.6 15.7l-8 3.7" stroke-width="2.4" />
    </g>
  </svg>
  <h1>Keel could not start</h1>
  <p class="sub">your agents, your files, your machine</p>
  <div class="detail">${escapeHtml(message)}</div>
  <p class="note">Close this window to quit. Check sidecar.log / ui-server.log in your Keel data folder.</p>
</div></body></html>`;

  try {
    writeFileSync(file, html, "utf8");
    failureWindow = new BrowserWindow({
      width: 620,
      height: 400,
      resizable: false,
      backgroundColor: "#080604",
      title: "Keel — could not start",
      icon: join(__dirname, "build", "icon.ico"),
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    failureWindow.setMenuBarVisibility(false);
    failureWindow.webContents.on("did-fail-load", () => {
      if (failureWindow) failureWindow.close();
      stopAllChildren(); // app.exit() bypasses before-quit — clean up here too
      dialog.showErrorBox("Keel failed to start", message);
      app.exit(1);
    });
    failureWindow.on("closed", () => {
      failureWindow = null;
      stopAllChildren();
      process.exitCode = 1; // startup failed even though the window was branded
      app.quit();
    });
    failureWindow.loadFile(file);
    return;
  } catch {
    if (failureWindow) { try { failureWindow.close(); } catch { /* gone */ } }
    failureWindow = null;
  }
  // Last resort: a native dialog is still a clear, non-blank failure surface.
  stopAllChildren(); // app.exit() bypasses before-quit — clean up here too
  dialog.showErrorBox("Keel failed to start", message);
  app.exit(1);
}

function updatePlatform() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

const DEFAULT_UPDATE_MANIFEST =
  "https://github.com/eliosmernica15/keel/releases/download/v0.1.2/RELEASE-MANIFEST.json";
const EMBEDDED_UPDATE_PUBLIC_KEY =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAkkIUf3m66uqfOYAf8Kxl6fOnpVdISfcp/IVVCZewf1k=\n-----END PUBLIC KEY-----\n";

// ---------------------------------------------------------------------------
// One-click in-app updates.
//
// The signed manifest check is delegated to the keel sidecar (`release
// update-check`), which verifies the Ed25519 signature before producing a
// plan. The artifact itself is downloaded, hashed and signature-verified in
// the main process before anything is executed. No path below opens a website
// or a download page: the only UI is the renderer's Update control.
// ---------------------------------------------------------------------------

const UPDATE_STATUS_EVENT = "updater:status";
const MAX_SIGNATURE_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 120000;

let verifiedUpdatePlan = null;
let updateInFlight = false;
let updateStatus = { state: "idle", available: false };
let updateKeyObject = null;

function emitUpdateStatus(patch) {
  updateStatus = { ...updateStatus, ...patch };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(UPDATE_STATUS_EVENT, updateStatus);
  }
  return updateStatus;
}

function updateSummary(plan) {
  return {
    available: !!plan,
    version: plan ? plan.version : "",
    file: plan ? plan.file : "",
    size: plan ? plan.size : 0,
    notes: plan ? plan.notes : "",
  };
}

// Only a URL from the signed plan can be a download source, and only over
// HTTPS. Userinfo components are refused so a plan cannot smuggle credentials.
function updateHttpsUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

// Everything the sidecar says about a plan is advisory until it passes this
// gate. An unsigned/manipulated plan is discarded, never cached for install.
function normalizeUpdatePlan(raw) {
  if (!raw || typeof raw !== "object" || raw.available === false) return null;
  if (raw.signatureVerified !== true || raw.signature_verified === false) return null;
  const url = updateHttpsUrl(raw.url);
  const sha256 = String(raw.sha256 || "");
  const size = Number(raw.size);
  const file = String(raw.file || "");
  if (!url || !file || !/^[a-fA-F0-9]{64}$/.test(sha256)) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  return {
    version: String(raw.version || ""),
    platform: String(raw.platform || updatePlatform()),
    file,
    url,
    size,
    sha256,
    notes: typeof raw.notes === "string" ? raw.notes : "",
    signatureVerified: true,
  };
}

function writeUpdateState(plan) {
  try {
    writeFileSync(join(app.getPath("userData"), "update-state.json"), JSON.stringify({
      checkedAt: new Date().toISOString(),
      available: !!plan,
      plan,
    }, null, 2), "utf8");
  } catch {
    // Update metadata is advisory; a write failure must never break the app.
  }
}

function updatePublicKey() {
  // The artifact signature is always checked with the key embedded in the
  // app, even if a developer override supplied a different manifest key.
  if (!updateKeyObject) updateKeyObject = createPublicKey(EMBEDDED_UPDATE_PUBLIC_KEY);
  return updateKeyObject;
}

async function checkUpdatePlan() {
  const manifest = process.env.KEEL_UPDATE_MANIFEST_URL || DEFAULT_UPDATE_MANIFEST;
  let keyPath;
  try {
    keyPath = process.env.KEEL_UPDATE_PUBLIC_KEY_PATH ||
      join(app.getPath("userData"), "keel-release-public.pem");
    if (!process.env.KEEL_UPDATE_PUBLIC_KEY_PATH) {
      // Ship the public half of the release key in the app so the check works
      // out of the box; the private half never leaves the release pipeline.
      writeFileSync(keyPath, EMBEDDED_UPDATE_PUBLIC_KEY, { mode: 0o600 });
    }
  } catch {
    return null;
  }

  const binary = bundledSidecar();
  const command = binary
    ? { cmd: binary, args: ["release", "update-check"] }
    : { cmd: process.env.KEEL_PYTHON || "python",
        args: ["-m", "keel", "release", "update-check"] };
  const args = [...command.args,
    "--manifest", manifest, "--current", app.getVersion(),
    "--platform", updatePlatform(), "--public-key", keyPath];
  if (process.env.KEEL_UPDATE_ALLOW_HTTP === "1") args.push("--allow-http");

  return new Promise((resolve) => {
    let stdout = "";
    let child;
    try {
      child = spawn(command.cmd, args, {
        env: { ...process.env, KEEL_NO_BANNER: "1" },
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      return resolve(null);
    }
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 1000000) stdout = stdout.slice(-100000);
    });
    // A failed spawn emits 'error'; without a listener Node throws and the
    // whole shell crashes over an advisory, best-effort update check.
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code !== 0 || !stdout.trim()) return resolve(null);
      try {
        resolve(normalizeUpdatePlan(JSON.parse(stdout.trim())));
      } catch {
        resolve(null);
      }
    });
  });
}

async function checkForUpdates() {
  emitUpdateStatus({ state: "checking", available: false, message: "" });
  const plan = await checkUpdatePlan();
  verifiedUpdatePlan = plan;
  writeUpdateState(plan);
  emitUpdateStatus(plan
    ? { state: "available", ...updateSummary(plan), message: "" }
    : { state: "idle", available: false, message: "" });
}

function safeUnlink(path) {
  try { unlinkSync(path); } catch { /* best effort; never mask the real error */ }
}

// HTTPS-only GET with bounded redirect handling. Re-validates the protocol on
// every hop so a signed URL cannot redirect the download to plain HTTP.
function requestHttps(urlString, redirectsLeft, onResult) {
  let url;
  try {
    url = new URL(String(urlString || ""));
  } catch {
    return onResult(new Error("REFUSED: invalid download URL"));
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    return onResult(new Error("REFUSED: only HTTPS downloads are allowed"));
  }
  if (redirectsLeft < 0) {
    return onResult(new Error("REFUSED: too many redirects"));
  }

  const req = https.get(url.toString(),
    { headers: { "user-agent": "keel-desktop-updater" } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      let next;
      try { next = new URL(res.headers.location, url).toString(); }
      catch { return onResult(new Error("REFUSED: invalid redirect")); }
      return requestHttps(next, redirectsLeft - 1, onResult);
    }
    if (res.statusCode !== 200) {
      res.resume();
      return onResult(new Error(`REFUSED: download failed (HTTP ${res.statusCode})`));
    }
    onResult(null, res);
  });
  req.setTimeout(DOWNLOAD_TIMEOUT_MS,
    () => req.destroy(new Error("REFUSED: download timed out")));
  req.on("error", () => onResult(new Error("REFUSED: network error")));
}

// Stream the artifact straight to a temp file while hashing it. The signed
// size is a hard cap: exceeding it aborts the response and deletes the file,
// so an oversized artifact is never kept or executed.
function downloadArtifact(plan, tempPath) {
  const hash = createHash("sha256");
  let received = 0;
  let lastPercent = -1;
  return new Promise((resolve, reject) => {
    requestHttps(plan.url, MAX_REDIRECTS, (requestError, res) => {
      if (requestError) return reject(requestError);
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > plan.size) {
        res.resume();
        return reject(new Error("REFUSED: installer is larger than the signed size"));
      }
      let out;
      try {
        out = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
      } catch {
        res.resume();
        return reject(new Error("REFUSED: could not create the update file"));
      }
      let settled = false;
      const fail = (message) => {
        if (settled) return;
        settled = true;
        try { res.destroy(); } catch { /* already closed */ }
        try { out.destroy(); } catch { /* already closed */ }
        safeUnlink(tempPath);
        reject(new Error(message));
      };
      out.on("error", () => fail("REFUSED: could not write the update file"));
      out.on("drain", () => res.resume());
      res.on("data", (chunk) => {
        if (settled) return;
        received += chunk.length;
        if (received > plan.size) return fail("REFUSED: download exceeded the signed size");
        hash.update(chunk);
        const pct = Math.min(99, Math.floor((received * 100) / plan.size));
        if (pct !== lastPercent) {
          lastPercent = pct;
          emitUpdateStatus({ state: "downloading", percent: pct,
            version: plan.version, message: "" });
        }
        if (!out.write(chunk)) res.pause();
      });
      res.on("end", () => {
        if (settled) return;
        out.end(() => {
          if (settled) return;
          settled = true;
          if (received !== plan.size) {
            safeUnlink(tempPath);
            return reject(new Error("REFUSED: downloaded size does not match the signed size"));
          }
          resolve(hash.digest("hex"));
        });
      });
      res.on("error", () => fail("REFUSED: download interrupted"));
    });
  });
}

// Detached Ed25519 signature that sits next to the artifact. Kept small and
// bounded; only its raw bytes are passed to crypto.verify.
function fetchSignature(url) {
  return new Promise((resolve, reject) => {
    requestHttps(url, MAX_REDIRECTS, (requestError, res) => {
      if (requestError) return reject(requestError);
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_SIGNATURE_BYTES) {
        res.resume();
        return reject(new Error("REFUSED: signature is too large"));
      }
      const chunks = [];
      let length = 0;
      res.on("data", (chunk) => {
        length += chunk.length;
        if (length > MAX_SIGNATURE_BYTES) {
          res.destroy();
          return reject(new Error("REFUSED: signature is too large"));
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", () => reject(new Error("REFUSED: signature download interrupted")));
    });
  });
}

function publicUpdateMessage(err) {
  const raw = String((err && err.message) || err || "");
  if (raw.startsWith("REFUSED:")) return raw.slice("REFUSED:".length).trim();
  if (raw === "NO_VERIFIED_UPDATE") return "No verified update is available.";
  if (raw === "UPDATE_BUSY") return "An update is already running.";
  return "The update could not be completed. No files were changed.";
}

// Windows cannot overwrite a running Keel.exe. A detached, unref'd helper
// waits for this PID to disappear, runs the verified installer silently, then
// starts the installed build. The shell exits immediately; app.relaunch()
// would restart the OLD build before the installer could replace it.
function writeWindowsUpdateHelper(installerPath) {
  const helperPath = join(app.getPath("userData"),
    `keel-update-${randomBytes(6).toString("hex")}.ps1`);
  const quote = (value) => String(value).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$keelPid = ${process.pid}`,
    `$installer = '${quote(installerPath)}'`,
    "for ($i = 0; $i -lt 160; $i++) {",
    "  if (-not (Get-Process -Id $keelPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "$installed = Join-Path $env:LOCALAPPDATA 'Programs\\Keel\\Keel.exe'",
    "$shortcut = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\Keel\\Keel.lnk'",
    "$proc = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru",
    "if ($proc.ExitCode -ne 0) { exit $proc.ExitCode }",
    "if (Test-Path $installed) { Start-Process -FilePath $installed }",
    "elseif (Test-Path $shortcut) { Start-Process -FilePath $shortcut }",
    "Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue",
    "Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "",
  ].join("\r\n");
  writeFileSync(helperPath, script, "utf8");
  return helperPath;
}

async function installPlan(plan) {
  let base;
  try { base = app.getPath("downloads"); } catch { base = app.getPath("userData"); }
  try { mkdirSync(base, { recursive: true }); } catch { base = app.getPath("userData"); }
  const safeName = basename(plan.file).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96) ||
    "update-installer";
  const updateId = randomBytes(8).toString("hex");
  const tempPath = join(base, `.keel-update-${updateId}-${safeName}.tmp`);
  // PowerShell 5.1 launches by file extension (ShellExecute). The download
  // uses a .tmp name so an unverified artifact is never executable; after all
  // checks pass we move it to a real .exe path before handing it to the helper.
  const exeName = /\.exe$/i.test(safeName) ? safeName : `${safeName}.exe`;
  const verifiedPath = join(base, `keel-update-${updateId}-${exeName}`);

  emitUpdateStatus({ state: "downloading", percent: 0,
    version: plan.version, message: "" });
  const digest = await downloadArtifact(plan, tempPath);

  emitUpdateStatus({ state: "verifying", percent: 100,
    version: plan.version, message: "" });
  if (digest.toLowerCase() !== plan.sha256.toLowerCase()) {
    safeUnlink(tempPath);
    throw new Error("REFUSED: installer checksum did not match the signed manifest");
  }
  let signature;
  try {
    signature = await fetchSignature(plan.url + ".sig");
  } catch (err) {
    safeUnlink(tempPath);
    throw err;
  }
  let data;
  try {
    data = readFileSync(tempPath);
  } catch {
    safeUnlink(tempPath);
    throw new Error("REFUSED: could not read the verified installer");
  }
  let valid = false;
  try {
    valid = verifyEd25519(null, data, updatePublicKey(), signature);
  } catch {
    valid = false;
  }
  if (!valid) {
    safeUnlink(tempPath);
    throw new Error("REFUSED: installer signature did not match the release key");
  }

  emitUpdateStatus({ state: "installing", percent: 100,
    version: plan.version, message: "" });
  if (process.platform === "win32") {
    // Nothing is executed until this rename succeeds. A failed rename is
    // treated exactly like a failed verification: delete the download and
    // report an error, never fall back to launching the .tmp path.
    try {
      renameSync(tempPath, verifiedPath);
    } catch {
      safeUnlink(tempPath);
      throw new Error("REFUSED: could not prepare the verified installer");
    }
    const helperPath = writeWindowsUpdateHelper(verifiedPath);
    // Let the renderer paint "Installing…" before the shell exits; the helper
    // independently waits for the PID, so this delay costs nothing.
    await new Promise((resolve) => setTimeout(resolve, 350));
    let child;
    try {
      child = spawn("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-File", helperPath],
        { detached: true, stdio: "ignore", windowsHide: true });
    } catch {
      safeUnlink(verifiedPath);
      safeUnlink(helperPath);
      throw new Error("REFUSED: could not start the installer helper");
    }
    child.on("error", () => {}); // never crash the shell over the detached helper
    child.unref();
    // Truthful terminal event: the handoff is complete, the install itself is
    // running in the detached helper after this process exits.
    emitUpdateStatus({ state: "done", percent: 100, version: plan.version,
      message: "Installing… Keel will restart automatically." });
    verifiedUpdatePlan = null;
    writeUpdateState(null);
    // app.exit() bypasses before-quit, so tear down children explicitly: an
    // open sidecar/server can hold the installed files locked.
    stopAllChildren();
    app.exit(0);
    return { ok: true, message: "Installing… Keel will restart automatically." };
  }

  // macOS/Linux silent install needs elevation we do not have here. Open the
  // verified installer and say so plainly — never pretend it installed.
  const openError = await shell.openPath(tempPath);
  if (openError) {
    throw new Error("REFUSED: the installer could not be opened");
  }
  emitUpdateStatus({ state: "done", percent: 100, version: plan.version,
    message: "Installer opened — finish the prompt to update." });
  return { ok: true, message: "Installer opened — finish the prompt to update." };
}

function registerUpdateHandlers() {
  ipcMain.handle("updater:check", async () => {
    const plan = await checkUpdatePlan();
    verifiedUpdatePlan = plan;
    writeUpdateState(plan);
    emitUpdateStatus(plan
      ? { state: "available", ...updateSummary(plan), message: "" }
      : { state: "idle", available: false, message: "" });
    return updateSummary(plan);
  });

  ipcMain.handle("updater:status-get", () => ({
    ...updateStatus, ...updateSummary(verifiedUpdatePlan),
  }));

  ipcMain.handle("updater:install", async () => {
    if (updateInFlight) {
      return { ok: false, message: publicUpdateMessage(new Error("UPDATE_BUSY")) };
    }
    updateInFlight = true;
    try {
      let plan = verifiedUpdatePlan;
      if (!plan) {
        emitUpdateStatus({ state: "checking", available: false, message: "" });
        plan = await checkUpdatePlan();
        if (!plan) throw new Error("NO_VERIFIED_UPDATE");
        verifiedUpdatePlan = plan;
        writeUpdateState(plan);
      }
      return await installPlan(plan);
    } catch (err) {
      const message = publicUpdateMessage(err);
      emitUpdateStatus({ state: "error", available: false, message, percent: 0 });
      return { ok: false, message };
    } finally {
      updateInFlight = false;
    }
  });
}

function createSplash(iconPath) {
  splash = new BrowserWindow({
    width: 480,
    height: 320,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  splash.loadFile(join(__dirname, "splash.html"));
  splash.webContents.on("did-finish-load", () => splash.center());
  splash.on("closed", () => { splash = null; });
  return splash;
}

function createWindow(loadUrl) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: "#080604",
    title: "Keel",
    autoHideMenuBar: true,
    icon: join(__dirname, "build", "icon.ico"),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.js"),
    },
  });
  mainWindow.setMenuBarVisibility(false);
  // Resend the latest status once the renderer exists; a startup check can
  // finish before the first page has finished loading.
  mainWindow.webContents.on("did-finish-load", () => emitUpdateStatus({}));
  // legacy/mirror keep the exact token-bearing sidecar URL; unified loads the
  // token-free Fleet Next origin (the BFF owns the credential).
  mainWindow.loadURL(loadUrl ||
    `http://127.0.0.1:${sidecarPort}/?t=${sidecarToken}`);
  mainWindow.on("closed", () => {
    mainWindow = null;
    stopAllChildren(); // never leave the bridge or UI server running
  });

  // Loopback (our own bridge) stays in the shell; other web links open in
  // the user's browser. Any other scheme (file:, javascript:, data:) is
  // refused outright — it must never load inside the Electron renderer.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    let parsed;
    try { parsed = new URL(url); } catch { return { action: "deny" }; }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        return { action: "allow" };
      }
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "deny" };
  });
}

// Renderer-facing IPC. Registered once at module load, before any window can
// invoke it; handlers never expose the bridge token or the release key.
registerUpdateHandlers();

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  Menu.setApplicationMenu(null);
  app.whenReady().then(async () => {
    const iconPath = join(__dirname, "build", "icon.ico");
    if (existsSync(iconPath)) createSplash(iconPath);
    try {
      const renderer = resolveRenderer({
        resourcesPath: process.resourcesPath,
        env: process.env,
      });
      appendLog(LOG(), `renderer policy: mode=${renderer.mode}; ${renderer.reason}`);
      if (renderer.mode === "mirror" && !renderer.uiDir) {
        throw new Error(`the mirror renderer was requested but its assets are missing: ${renderer.reason}`);
      }
      if (renderer.mode === "unified" && !renderer.uiDir &&
          !fleetNextRuntimeDir(null)) {
        throw new Error(
          `the unified renderer was requested but its runtime is missing: ${renderer.reason}`);
      }

      // Only legacy / mirror roots are handed to the sidecar. Unified mode
      // passes null so the sidecar is API-only and cannot serve a competing UI.
      const url = await startSidecar(renderer.mode === "unified" ? null : renderer.uiDir);
      const parsed = new URL(url); // already validated by waitForSidecarUrl
      sidecarPort = Number(parsed.port);
      sidecarToken = parsed.searchParams.get("t") || sidecarToken;

      let loadUrl = `http://127.0.0.1:${sidecarPort}/?t=${sidecarToken}`;
      if (renderer.mode === "unified") {
        // Only open Electron after the packaged Next server really answers
        // HTTP on its own loopback port. The token stays server-side.
        loadUrl = await startUiServer(url, renderer.uiDir);
      }

      createWindow(loadUrl);
      checkForUpdates();
      if (splash) splash.close();
    } catch (err) {
      if (splash) splash.close();
      // A failure path can bypass before-quit/window-all-closed, so clean up
      // every child here as well.
      stopAllChildren();
      await showFailureScreen(err);
    }
  });

  app.on("window-all-closed", () => { app.quit(); });
  app.on("before-quit", () => {
    quitting = true;
    stopAllChildren();
  });
}
