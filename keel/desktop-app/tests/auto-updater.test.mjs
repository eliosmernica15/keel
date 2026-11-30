/* Static contract tests for the one-click desktop updater.
 *
 * These are deliberately source-level assertions: the installer never runs in
 * CI, and a fabricated "download" test would not prove anything about the
 * Electron main process. Run from the worktree root:
 *
 *   node --test keel/desktop-app/tests/auto-updater.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const main = readFileSync(join(appDir, "main.js"), "utf8");
const preload = readFileSync(join(appDir, "preload.js"), "utf8");
const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
const entrypointAssertions = readFileSync(
  join(appDir, "scripts", "assert-ui-entrypoints.js"), "utf8");

function topLevelFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}()`);
  const end = source.indexOf("\n}", start);
  assert.notEqual(end, -1, `unterminated function ${name}()`);
  return source.slice(start, end + 2);
}

const createWindow = topLevelFunction(main, "createWindow");
const requestHttps = topLevelFunction(main, "requestHttps");
const downloadArtifact = topLevelFunction(main, "downloadArtifact");
const fetchSignature = topLevelFunction(main, "fetchSignature");
const installPlan = topLevelFunction(main, "installPlan");
const registerUpdateHandlers = topLevelFunction(main, "registerUpdateHandlers");
const windowsHelper = topLevelFunction(main, "writeWindowsUpdateHelper");

test("preload exposes only the four updater methods over the bridge", () => {
  assert.match(preload, /contextBridge\.exposeInMainWorld\("keelUpdater"/);
  for (const method of ["check:", "install:", "onStatus:", "getStatus:"]) {
    assert.ok(preload.includes(method), `preload is missing ${method}`);
  }
  assert.match(preload, /ipcRenderer\.invoke\("updater:check"\)/);
  assert.match(preload, /ipcRenderer\.invoke\("updater:install"\)/);
  assert.match(preload, /ipcRenderer\.invoke\("updater:status-get"\)/);
  assert.match(preload, /ipcRenderer\.on\("updater:status"/);
  assert.match(preload, /ipcRenderer\.removeListener\("updater:status"/);
  // A sandboxed preload must not hand raw Node powers to the renderer.
  assert.doesNotMatch(preload, /require\(["']fs["']\)/);
  assert.doesNotMatch(preload, /require\(["']child_process["']\)/);
});

test("main window wires the preload without weakening isolation", () => {
  assert.match(createWindow, /preload:\s*join\(__dirname,\s*"preload\.js"\)/);
  assert.match(createWindow, /contextIsolation:\s*true/);
  assert.match(createWindow, /sandbox:\s*true/);
  assert.match(createWindow, /nodeIntegration:\s*false/);
  assert.doesNotMatch(createWindow, /preload:\s*undefined/);
  assert.match(createWindow, /did-finish-load[\s\S]*emitUpdateStatus/);
});

test("renderer-facing IPC handlers are registered", () => {
  assert.match(main, /registerUpdateHandlers\(\);/);
  assert.match(registerUpdateHandlers, /ipcMain\.handle\("updater:check"/);
  assert.match(registerUpdateHandlers, /ipcMain\.handle\("updater:install"/);
  assert.match(registerUpdateHandlers, /ipcMain\.handle\("updater:status-get"/);
  assert.match(registerUpdateHandlers, /return updateSummary\(plan\)/);
});

test("downloads are HTTPS-only and strictly capped at the signed size", () => {
  assert.match(requestHttps, /https\.get\(/);
  assert.doesNotMatch(requestHttps, /http\.get\(/);
  assert.match(requestHttps, /url\.protocol !== "https:"/);
  assert.match(requestHttps, /only HTTPS downloads are allowed/);
  assert.match(requestHttps, /res\.headers\.location/); // redirects re-validated
  assert.match(requestHttps, /requestHttps\(next, redirectsLeft - 1/);
  assert.match(downloadArtifact, /declared > plan\.size/);
  assert.match(downloadArtifact, /received > plan\.size/);
  assert.match(downloadArtifact, /received !== plan\.size/);
  assert.match(downloadArtifact, /res\.pause\(\)/);
  assert.match(downloadArtifact, /emitUpdateStatus\(\{ state: "downloading"/);
  assert.match(downloadArtifact, /Math\.floor\(\(received \* 100\) \/ plan\.size\)/);
});

test("artifact is verified by SHA-256 and Ed25519 before any execution", () => {
  assert.match(main, /verify as verifyEd25519/);
  assert.match(main, /createPublicKey\(EMBEDDED_UPDATE_PUBLIC_KEY\)/);
  assert.match(downloadArtifact, /createHash\("sha256"\)/);
  assert.match(installPlan, /digest\.toLowerCase\(\) !== plan\.sha256\.toLowerCase\(\)/);
  assert.match(fetchSignature, /MAX_SIGNATURE_BYTES/);
  assert.match(installPlan, /fetchSignature\(plan\.url \+ "\.sig"\)/);
  assert.match(installPlan, /verifyEd25519\(null, data, updatePublicKey\(\), signature\)/);
  // An unsigned or malformed plan can never become a verified plan.
  assert.match(main, /raw\.signatureVerified !== true/);
  assert.match(main, /\^\[a-fA-F0-9\]\{64\}\$/);
});

test("verification failure is fail-closed: temp file deleted, nothing launched", () => {
  const deletions = installPlan.match(/safeUnlink\(tempPath\)/g) || [];
  assert.ok(deletions.length >= 4,
    `expected fail-closed deletions at every verification step, saw ${deletions.length}`);
  assert.match(main, /function safeUnlink\(path\)[\s\S]*unlinkSync\(path\)/);
  const verifiedAt = installPlan.indexOf("verifyEd25519(");
  const windowsLaunch = installPlan.indexOf("spawn(\"powershell.exe\"");
  const macLaunch = installPlan.indexOf("shell.openPath(");
  assert.ok(verifiedAt > -1 && windowsLaunch > verifiedAt,
    "detached installer helper spawned before signature verification");
  assert.ok(macLaunch > verifiedAt,
    "installer opened before signature verification");
  assert.doesNotMatch(installPlan, /spawn\(tempPath/);
});

test("Windows handoff is detached, waits for exit, and never relaunches the old build", () => {
  assert.match(installPlan, /process\.platform === "win32"/);
  assert.match(windowsHelper, /Get-Process -Id \$keelPid/);
  assert.match(windowsHelper, /ArgumentList '\/S'/);
  assert.match(windowsHelper, /LOCALAPPDATA/);
  assert.match(windowsHelper, /Start-Process -FilePath \$installed/);
  assert.match(installPlan, /spawn\("powershell\.exe"/);
  assert.match(installPlan, /detached:\s*true/);
  assert.match(installPlan, /\.unref\(\)/);
  assert.match(installPlan, /stopAllChildren\(\)/);
  assert.match(installPlan, /app\.exit\(0\)/);
  assert.doesNotMatch(installPlan, /app\.relaunch\(/);
});

test("verified installer is renamed to .exe before the detached helper runs", () => {
  assert.ok(main.includes("renameSync,"), "main.js must import renameSync");
  assert.ok(installPlan.includes("/\\.exe$/i.test(safeName)"),
    "rename target must be forced to a .exe name");
  assert.ok(installPlan.includes("`${safeName}.exe`"));
  assert.ok(installPlan.includes(
    "const verifiedPath = join(base, `keel-update-${updateId}-${exeName}`);"));
  assert.doesNotMatch(installPlan, /writeWindowsUpdateHelper\(tempPath\)/);

  const verifiedAt = installPlan.indexOf("verifyEd25519(");
  const renamedAt = installPlan.indexOf("renameSync(tempPath, verifiedPath)");
  const helperAt = installPlan.indexOf("writeWindowsUpdateHelper(verifiedPath)");
  const launchedAt = installPlan.indexOf("spawn(\"powershell.exe\"");
  assert.ok(verifiedAt > -1 && renamedAt > verifiedAt,
    "artifact renamed before SHA-256 / Ed25519 verification");
  assert.ok(helperAt > renamedAt && launchedAt > helperAt,
    "helper must receive the renamed .exe, never the .tmp download");
  assert.match(installPlan, /renameSync\(tempPath, verifiedPath\);[\s\S]{0,160}safeUnlink\(tempPath\)/);
  assert.match(windowsHelper, /Remove-Item -LiteralPath \$installer/);
  assert.match(windowsHelper, /Remove-Item -LiteralPath \$PSCommandPath/);
});

test("install path never navigates to a website or download page", () => {
  const installPath = installPlan + registerUpdateHandlers + windowsHelper;
  assert.doesNotMatch(installPath, /keel-desktop\.vercel\.app/);
  assert.doesNotMatch(installPath, /download\.html/);
  assert.doesNotMatch(installPath, /shell\.openExternal\(/);
  assert.doesNotMatch(installPath, /loadURL\(/);
  assert.doesNotMatch(installPath, /openExternal\(/);
});

test("all progress statuses exist and errors are sanitised", () => {
  for (const state of ["checking", "downloading", "verifying", "installing",
                       "done", "error"]) {
    assert.ok(main.includes(`state: "${state}"`), `missing ${state} status`);
  }
  assert.match(main, /function publicUpdateMessage\(err\)/);
  assert.match(main, /raw\.startsWith\("REFUSED:"\)/);
  assert.match(registerUpdateHandlers, /publicUpdateMessage\(err\)/);
  assert.match(installPlan, /Installer opened — finish the prompt to update\./);
});

test("preload is included in the packaged app and asserted by the entrypoint gate", () => {
  assert.ok((pkg.build?.files || []).includes("preload.js"),
    "electron-builder build.files omits preload.js");
  assert.match(entrypointAssertions, /preload\.js is shipped in app\.asar/);
  assert.match(entrypointAssertions, /app\.asar contains preload\.js/);
});
