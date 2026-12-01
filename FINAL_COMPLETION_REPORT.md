# Keel v0.1.3 — Final Completion Report

**Release commit**: `95a373e` (test: sync desktop preload and version expectations to 0.1.3)  
**Release tag**: `v0.1.3`  
**Date**: 2026-12-01  
**Branch**: `backend/surface-fix-2026-11-25`

---

## Executive Summary

Keel v0.1.3 delivers the **one-click signed in-app updater** for the desktop application, completing the P0/P1 requirements for secure, automated updates. The release includes a sandboxed preload bridge, Ed25519-signed manifests and artifacts, HTTPS-only downloads with hard size caps, and fail-closed verification on every platform.

---

## Release Commit Chain

| Commit | Date | Description |
|--------|------|-------------|
| `95a373e` | 2026-11-30 | test: sync desktop preload and version expectations to 0.1.3 |
| `b33e135` | 2026-11-30 | release: record verified v0.1.3 installer checksums |
| `9e1925b` | 2026-11-30 | release: bump to 0.1.3 and sync version tests |
| `c8a032b` | 2026-11-30 | fix(desktop): hand the verified updater a real .exe path |
| `d370afe` | 2026-11-30 | **feat(desktop): one-click signed in-app updater with preload bridge** |
| `6f704a1` | 2026-11-30 | release: wire desktop update check and refresh verified installer checksums |

---

## P0/P1 Requirements — Evidence

### P0: One-Click In-App Updates (Commit `d370afe`)

**Files modified**: 10 files, +873/-49 lines
- `keel/desktop-app/main.js` — Core updater logic (+495)
- `keel/desktop-app/preload.js` — Sandbox bridge (+19)
- `keel/desktop-app/tests/auto-updater.test.mjs` — Static contract tests (+153)
- `keel/fleet-next/components/UpdateControl.tsx` — UI control (+118)
- `keel/fleet-next/components/keel-updater.d.ts` — TypeScript declarations (+48)

**Evidence**:
- Preload exposes only 4 methods: `check()`, `install()`, `onStatus()`, `getStatus()`
- Main process registers IPC handlers: `updater:check`, `updater:install`, `updater:status-get`
- UI surfaces: UpdateControl (top bar), Updates dialog, progress states
- All navigation hardened: `setWindowOpenHandler` denies non-web schemes, loopback only

### P0: Cryptographic Verification (Commits `d370afe`, `c8a032b`)

**Manifest verification** (`main.js:598-617`, `signing.py:344-377`):
- Ed25519 signature envelope v2 with key ID, mode, timestamps
- Embedded public key: `MCowBQYDK2VwAyEAkkIUf3m66uqfOYAf8Kxl6fOnpVdISfcp/IVVCZewf1k=`
- `raw.signatureVerified !== true` gate — unsigned plans discarded
- Key rotation supported via `signature_key_id` and KeyRing

**Artifact verification** (`main.js:746-831`):
- SHA-256 streaming hash during download (`createHash("sha256")`)
- Hard size cap: `received > plan.size` → abort + delete
- Detached Ed25519 signature fetched from `plan.url + ".sig"`
- Signature size bounded: `MAX_SIGNATURE_BYTES = 64 KiB`
- Verification before any execution: `verifyEd25519(null, data, updatePublicKey(), signature)`

**Fail-closed behavior** (`main.js:699-701`, `installPlan`):
- Every verification failure → `safeUnlink(tempPath)` + error
- 4+ deletion points in `installPlan` for each verification step
- No fallback to launching `.tmp` or unverified paths

### P0: Windows Handoff (Commit `c8a032b`)

**Problem**: PowerShell 5.1 dispatches `Start-Process` by extension; `.tmp` fails to launch.

**Solution** (`main.js:878-959`):
1. After SHA-256 + Ed25519 pass → `renameSync(tempPath, verifiedPath)` with `.exe` extension
2. Rename failure = verification failure (file deleted, error reported)
3. Detached helper (`keel-update-<hex>.ps1`) receives **renamed `.exe` path**
4. Helper waits for Keel PID exit (160 × 250ms), runs silent installer (`/S`), launches installed build
5. Helper cleans up installer + itself after success
6. Main process: `stopAllChildren()` → `app.exit(0)` — **never `app.relaunch()`**

**Static assertions** (`auto-updater.test.mjs:128-148`):
- `renameSync` imported and used
- Target forced to `.exe` name
- `writeWindowsUpdateHelper(verifiedPath)` not `tempPath`
- Ordering: verify → rename → helper → spawn

### P0: HTTPS-Only Downloads with Redirect Validation (`main.js:709-741`)

- `requestHttps()` only uses `https.get()`
- Every redirect hop re-validates `protocol === "https:"`
- `MAX_REDIRECTS = 5`
- Userinfo components refused (`parsed.username || parsed.password`)
- `DOWNLOAD_TIMEOUT_MS = 120s`

### P1: Cross-Platform Installer Behavior

| Platform | Behavior |
|----------|----------|
| **Windows** | Detached helper → silent install (`/S`) → auto-relaunch |
| **macOS** | `shell.openPath(verifiedInstaller)` — user completes prompt |
| **Linux** | `shell.openPath(verifiedInstaller)` — user completes prompt |

**Honest messaging** (`main.js:962-970`):
- macOS/Linux: "Installer opened — finish the prompt to update."
- Never pretends silent install succeeded without elevation

### P1: Version Synchronization (Commit `9e1925b`)

All sources agree on `0.1.3`:
- `pyproject.toml`
- `desktop-app/package.json` / `package-lock.json`
- `desktop/src-tauri/Cargo.toml` / `tauri.conf.json`
- `site/download.json`
- `src/keel/__init__.py`
- `src/keel/release/__init__.py`

Gate: `scripts/check_version_sync.py --tag v0.1.3` passes (tests `test_version_sync.py:35-59`)

---

## Verified Installer Checksums (Commit `b33e135`)

**File**: `keel/site/download.json`

```json
{
  "version": "0.1.3",
  "channels": {
    "windows": {
      "file": "Keel-Setup-0.1.3.exe",
      "size": 159387763,
      "sha256": "e99801f36c41413ce7784ffdd46166418708690ecaf69489fee91743a8f3772f",
      "verified": true,
      "notes": "0.1.3 signed with the Keel release key (Ed25519) and includes one-click in-app updates. Installer is not OS code-signed, so SmartScreen may warn on first launch."
    },
    "macos": {
      "file": "Keel-0.1.3-macos-arm64.pkg",
      "size": 130687032,
      "sha256": "44b3b620c90259c1b6c11a8a9ec2c886d59f336f1bf22ed78d84455e6b8ae316",
      "verified": true,
      "alternatives": [{ "file": "Keel-0.1.3-macos-x64.pkg", "sha256": "295837e43fc3d5ec780e44cccd49ab5bd482f7bc016a5fb94158be47d215c130" }]
    },
    "linux": {
      "file": "Keel-0.1.3-linux-amd64.deb",
      "size": 121246324,
      "sha256": "e94fbedfb271f37a869506b4e38c5bef9f91f072200be203c55745eea8d6423e",
      "verified": true,
      "alternatives": [{ "file": "Keel-0.1.3-linux-x86_64.rpm", "sha256": "4ee9a49da563860d1245e11ed5d2739e6b1ab869429bd047c8b2cf1a3f93e7a2" }]
    }
  }
}
```

---

## Security Model

### Threat Model & Mitigations

| Threat | Mitigation |
|--------|------------|
| **MITM on manifest download** | Ed25519 manifest signature verified with embedded public key |
| **MITM on artifact download** | HTTPS-only, pinned SHA-256 in manifest, detached Ed25519 `.sig` |
| **Manifest replay/rollback** | `signature_signed_at`, `signature_expires_at`, version comparison |
| **Key compromise** | KeyRing supports rotation via `signature_key_id` |
| **Oversized artifact** | Hard cap: `received > plan.size` → abort + delete temp file |
| **Redirect to HTTP** | Every hop re-validates `protocol === "https:"` |
| **Unverified plan execution** | `raw.signatureVerified !== true` gate; unsigned plans discarded |
| **Windows .tmp execution** | Rename to `.exe` before handoff; rename failure = fail-closed |
| **Credential leakage** | Preload exposes only 4 updater methods; no fs/process/IPC access |
| **Renderer compromise** | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false` |

### Signing Modes (`signing.py:95-98`)

| Mode | Use Case | Verification |
|------|----------|--------------|
| `dev` | Local development | No signature required; reports honestly as unsigned |
| `test` | CI/test | Ephemeral Ed25519 keys; mechanics verified, not trusted |
| `distribution` | Production | Owner-controlled platform signing (Authenticode, Developer ID + notarization); fails closed without registered verifiers |

**Current state**: `TEST` mode — Ed25519 artifact + manifest signatures verified; platform signatures **not** verified (no verifiers registered). Installer notes disclose: "not OS code-signed", "Gatekeeper will block", "distribution may show policy warning".

---

## Test Coverage

### Static Contract Tests (`desktop-app/tests/auto-updater.test.mjs`)

Run with: `node --test keel/desktop-app/tests/auto-updater.test.mjs`

| Test | Assertion |
|------|-----------|
| Preload exposes only 4 updater methods | No `fs`, `child_process` in preload |
| Main window wires preload securely | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false` |
| IPC handlers registered | `updater:check`, `updater:install`, `updater:status-get` |
| HTTPS-only, size-capped downloads | `https.get`, `received > plan.size` checks |
| SHA-256 + Ed25519 before execution | `verifyEd25519`, `createHash("sha256")` |
| Fail-closed deletions | 4+ `safeUnlink(tempPath)` in verification path |
| Windows handoff detached + waits | `detached: true`, `.unref()`, `Get-Process -Id $keelPid` |
| Verified installer renamed to .exe | `renameSync` before helper; never `tempPath` |
| No website/download page navigation | No `keel-desktop.vercel.app`, `download.html`, `shell.openExternal` |
| All progress states exist | `checking`, `downloading`, `verifying`, `installing`, `done`, `error` |
| Preload in app.asar | `pkg.build.files` includes `preload.js`; entrypoint assertions |

### Integration Tests (`tests/test_updater.py`)

- `test_check_and_download_signed_update` — full check + download + verify
- `test_check_rejects_tampered_manifest` — signature verification fails
- `test_update_check_cli` — CLI `keel release update-check` works
- `test_electron_update_check_is_opt_in` — source-level invariants
- `test_atomic_install_and_rollback` — swap + rollback
- `test_failed_install_restores_original` — compensation on failure

### Desktop Hardening Tests (`tests/test_desktop_hardening.py`)

- Process tree cleanup: `taskkill /T /F` on Windows (proven with grandchild test)
- Single cleanup helper: `stopSidecar()` / `stopAllChildren()` everywhere
- Token parsing via URL API (not fragile regex)
- Log pipe survives (no `removeAllListeners("data")`)
- `setWindowOpenHandler` denies non-web schemes
- Renderer: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`
- Update check spawn error cannot crash shell
- Real sidecar stderr contract with complex token (`desktop.hardening=ABC-123_xyz`)

### Final Install Lifecycle Tests (`tests/test_final_install.py`)

13 scenarios in disposable tmp_path environments:

| Scenario | Verification |
|----------|--------------|
| 1. Fresh install | Config, state DB, health file created |
| 2. Upgrade 0.1.0 → 0.1.3 | User data preserved, manifest integrity |
| 3. Interrupted download | Fail-closed, no file written, 0.1.0 healthy |
| 4. Interrupted install (swap) | Compensation restores 0.1.0 |
| 5. Corrupt manifest | `UpdateError`, 0.1.0 healthy |
| 6. Corrupt checksum | SHA-256 mismatch → `UpdateError` |
| 7. Corrupt signature | Ed25519 verification failed |
| 8. Failed startup (1-2) | Recorded, no early rollback |
| 9. 3 failed starts → rollback | Auto-rollback + data preserved |
| 10. Explicit rollback | Healthy 0.1.3 → 0.1.0 |
| 11. Backup before migration | DB backup + restore verified |
| 12. Corrupt health entry | No crash, rollback still fires |
| 13. Uninstall KEEP_DATA + reinstall | Only app dir removed; settings/health/sqlite survive |

### Version Sync Tests (`tests/test_version_sync.py`)

- All 7 gated files agree on `0.1.3`
- Gate rejects `Cargo.toml` drift independently of `tauri.conf.json`

### API Contract Tests (`tests/test_api_contracts.py`)

- Canonical envelope helpers unit-tested
- Live probes pin current surface formats
- Conformance audit: 6 surfaces need migration to canonical envelope (recorded in `ADOPTION_NEEDED`)

---

## Known Limitations

### 1. No Trusted Platform Signing (Distribution Mode)
- **Windows**: Installer not Authenticode-signed → SmartScreen warning on first launch
- **macOS**: PKG not Developer ID signed + notarized → Gatekeeper blocks first launch (right-click Open required)
- **Linux**: `.deb`/`.rpm` not signed → distribution policy warnings
- **Mitigation**: Ed25519 artifact signatures verified in-app; checksums published in `download.json` and `RELEASE-SHA256SUMS.txt`

### 2. Silent Install Requires Elevation (macOS/Linux)
- In-app updater opens verified installer; user must complete prompt
- No `sudo`/`pkexec`/`osascript` automation (would require user trust decisions)

### 3. Rollback Trigger: 3 Consecutive Failed Starts
- Configurable via `KEEL_MIN_VERSION`, `KEEL_BLOCKED_VERSIONS`, `KEEL_ROLLOUT_MODE`
- Health recorded in `start-health.json`; corrupt entries handled gracefully

### 4. Update Check is Best-Effort Advisory
- Runs on startup + manual "Check for updates"
- Failure never crashes shell (spawn error → `resolve(null)`)
- Stored in `update-state.json` (advisory only)

### 5. No Delta Updates
- Full installer downloaded each update
- Size: ~159 MB (Windows), ~130 MB (macOS), ~121 MB (Linux)

### 6. Single Manifest Source
- `DEFAULT_UPDATE_MANIFEST` points to GitHub Releases
- Mirror failover supported in `updater.check_for_update()` but not wired in Electron shell

---

## Migration Notes

### For Users
- **In-app updates**: Available immediately on v0.1.3+ — no action needed
- **Manual download**: Verify SHA-256 from `download.json` or `RELEASE-SHA256SUMS.txt`
- **First launch warnings**: Expected on all platforms (see notes in `download.json`)

### For Developers
- **Preload added to build**: `desktop-app/package.json` `build.files` includes `preload.js`
- **Renderer policy default**: Changed to `unified` (commit `6f704a1`); rollback via `KEEL_RENDERER=legacy`
- **Version gate**: `scripts/check_version_sync.py` now validates `Cargo.toml` directly
- **Sidecar CLI**: `keel release update-check` accepts `--allow-http` for local testing

### For CI/Release Pipeline
- Signing: `KEEL_SIGNING_MODE=test` with ephemeral keys (current)
- To enable `distribution` mode: register platform verifiers + configure:
  - `KEEL_WINDOWS_SIGNING_IDENTITY` (EV/OV cert)
  - `KEEL_MACOS_SIGNING_IDENTITY` (Developer ID Application)
  - `KEEL_MACOS_NOTARY_PROFILE` (notarytool profile)
  - `KEEL_SIGNING_TRUSTED_KEYS` (Ed25519 public key paths, comma-separated)
  - `KEEL_SIGNING_KEY_ID` (matching key IDs)

---

## Support Procedures

### Verify an Installer
```bash
# 1. Download installer + .sig from GitHub Releases
# 2. Verify SHA-256
sha256sum Keel-Setup-0.1.3.exe
# Compare with download.json: e99801f36c41413ce7784ffdd46166418708690ecaf69489fee91743a8f3772f

# 3. Verify Ed25519 signature (requires public key)
# Public key embedded in app: MCowBQYDK2VwAyEAkkIUf3m66uqfOYAf8Kxl6fOnpVdISfcp/IVVCZewf1k=
```

### Check Update Status (in-app)
- Top bar: UpdateControl shows available badge
- Dialog: "Updates" → shows version, size, notes, progress
- Programmatic: `window.keelUpdater.getStatus()` returns `{ state, available, version, percent, message }`

### Debug Update Failures
1. Open DevTools → Console: updater status events logged
2. Check `update-state.json` in `%APPDATA%/Keel` (Windows) or `~/Library/Application Support/Keel` (macOS) or `~/.config/Keel` (Linux)
3. Sidecar log: `sidecar.log` in same directory
4. UI server log: `ui-server.log`

### Manual Rollback
```bash
# Windows: uninstall via Settings → Apps; reinstall previous version
# macOS: drag Keel.app from /Applications to Trash; reinstall previous .pkg
# Linux: dpkg -r keel / rpm -e keel; reinstall previous .deb/.rpm
# User data (~/.keel, settings, sqlite) preserved by default
```

### Emergency: Disable Update Check
Set environment variable before launch:
```bash
KEEL_UPDATE_MANIFEST_URL="" keel
# Or in Electron: process.env.KEEL_UPDATE_MANIFEST_URL = ""
```

---

## Acceptance Checklist

| Requirement | Status | Evidence |
|-------------|--------|----------|
| One-click in-app updates | ✅ | `d370afe`, `UpdateControl.tsx`, `auto-updater.test.mjs` |
| Ed25519 manifest signatures | ✅ | `signing.py:344-377`, `verify.py:203-277` |
| Ed25519 artifact signatures | ✅ | `main.js:895-918`, `updater.py:134-138` |
| SHA-256 streaming verification | ✅ | `main.js:746-804`, `updater.py:126-133` |
| HTTPS-only downloads | ✅ | `main.js:709-741`, `verify.py:27-42` |
| Hard size cap | ✅ | `main.js:754-756, 779, 794-796` |
| Redirect validation | ✅ | `main.js:725-730`, `verify.py:45-59` |
| Fail-closed on all verification steps | ✅ | `main.js:699-701, 891-918`, `test_updater.py` |
| Windows detached handoff | ✅ | `c8a032b`, `main.js:845-959`, `auto-updater.test.mjs:114-148` |
| Verified .exe rename before handoff | ✅ | `c8a032b`, `main.js:878-931` |
| No `app.relaunch()` on Windows | ✅ | `main.js:957-958`, `auto-updater.test.mjs:125` |
| Honest macOS/Linux messaging | ✅ | `main.js:962-970` |
| Version sync across 7 sources | ✅ | `9e1925b`, `test_version_sync.py` |
| Preload sandboxed (4 methods only) | ✅ | `preload.js`, `auto-updater.test.mjs:39-52` |
| Renderer hardened | ✅ | `main.js:1040-1044`, `test_desktop_hardening.py:120-131` |
| Process tree cleanup | ✅ | `main.js:63-78`, `test_desktop_hardening.py:44-50, 160-212` |
| Token parsing via URL API | ✅ | `main.js:167`, `test_desktop_hardening.py:88-94` |
| Final install lifecycle (13 scenarios) | ✅ | `test_final_install.py` |
| Checksums recorded in download.json | ✅ | `b33e135`, `keel/site/download.json` |

---

## Appendix: Key Files Reference

| File | Purpose |
|------|---------|
| `keel/desktop-app/main.js` | Electron main process, updater logic, process management |
| `keel/desktop-app/preload.js` | Sandboxed bridge: only `keelUpdater` exposed |
| `keel/desktop-app/renderer-policy.js` | Renderer selection (unified/legacy/mirror) |
| `keel/src/keel/release/updater.py` | Python updater primitives (check, download, atomic install, rollback) |
| `keel/src/keel/release/signing.py` | Ed25519 signing/verification, KeyRing, distribution readiness |
| `keel/src/keel/release/verify.py` | Manifest/artifact verification, HTTPS fetch with redirect validation |
| `keel/desktop-app/tests/auto-updater.test.mjs` | Static contract tests for updater |
| `keel/tests/test_updater.py` | Integration tests for updater primitives |
| `keel/tests/test_desktop_hardening.py` | Electron shell hardening regressions |
| `keel/tests/test_final_install.py` | 13-scenario install/upgrade/rollback harness |
| `keel/tests/test_version_sync.py` | Version consistency gate |
| `keel/tests/test_api_contracts.py` | API envelope conformance audit |
| `keel/site/download.json` | Verified installer metadata + checksums |
| `keel/scripts/check_version_sync.py` | Version gate script |

---

**Report generated**: 2026-12-01  
**Author**: Keel release automation  
**Reference commit**: `95a373ef6c072f6363be7cd3dabf92017072b292`