# Gitleaks Secret Scan Fix Summary

## Overview
Fixed gitleaks secret scan failure by identifying all 372 findings as false positives and adding appropriate allowlist entries to `.gitleaks.toml`.

## Initial Scan Results (before fix)
- **Total findings**: 372
- **Rules triggered**: 
  - `generic-api-key`: 365 findings
  - `aws-access-token`: 6 findings
  - `jwt`: 1 finding

## Categories of False Positives

### 1. Browser Profile Captures (248 findings)
**Files**: `.audit/cdp/browser-profile/` and `.audit/live/profile-*/`
**Commits**: `9399145a3f693ebc0e4b955da9b7dc9d5ca3e02b`
**Description**: Chrome/Chromium browser profile files containing:
- Extension public keys (manifest.json)
- Encrypted preferences (Preferences, Secure Preferences)
- Local State encrypted keys
- Policy recovery tokens
- These are browser-internal data, not secrets

**Entries added**:
- CDP profile Extensions manifest.json
- CDP profile Preferences
- CDP profile Secure Preferences
- CDP profile Local State
- Live profiles Secure Preferences
- Live profiles Preferences
- Live profiles Extensions manifest.json
- Live profiles Local State

### 2. Agent Reference Shots / Streaming Captures (66 findings)
**Files**: `agent-reference-shots/area*/`
**Commits**: `ee20e5b6ec5dcebe1a00dd0d6642c908095957bd`, `6567acbc0eb722dc8bbb6ff165fdbbc40eac964b`
**Description**: JSONL streaming capture files from Claude Code sessions containing protocol-level API communication data with high-entropy strings that are not actual secrets.

**Files covered**:
- area-headless-programmatic/stream-json-events.jsonl
- area11-interface-comm/stream-json-toolcall.jsonl
- areas/.verify-area1/verify-stream-json-partial.jsonl
- areas/area-sdk-streaming-output/AREA-SDK-STREAMING-SECTION.md
- areas/area-sdk-streaming-output/observed-stream-event-sequence.jsonl

### 3. Test Files with Fake AWS Key Placeholder (6 findings)
**Files**: 
- `keel/tests/test_browser_runtime.py` (commits: `7b82a5a68307159f4b6c6ac4723eb82029f8772b`, `f1b6f8149e6960513fe08703b2447055184f7a56`)
- `keel/tests/test_composition_contracts.py` (commit: `6567acbc0eb722dc8bbb6ff165fdbbc40eac964b`)
- `STAB-CI-EVIDENCE.md` (commit: `6567acbc0eb722dc8bbb6ff165fdbbc40eac964b` - documents the finding)

**Fake key**: `AKIAABCDEFGHIJKLMNOP` - Clearly a placeholder (sequential letters)

### 4. Test File with Fake JWT (1 finding)
**File**: `keel/tests/test_w4_backend.py` (commit: `6567acbc0eb722dc8bbb6ff165fdbbc40eac964b`)
**Fake JWT**: `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij`
- Payload: `{"sub":"1234567890"}` (standard test subject)
- Signature: `abcdefghij` (obviously fake)

### 5. Other Test Files with Synthetic Fixtures (46 findings)
**Files**: Various test files in `keel/tests/` and `probes/`
**Commits**: Various original commits + `6567acbc0eb722dc8bbb6ff165fdbbc40eac964b`
**Description**: Test/probe/document placeholders with synthetic high-entropy strings

**Files covered**:
- keel/tests/test_secret_storage.py
- keel/tests/test_config_contracts.py
- keel/tests/test_redaction.py
- keel/tests/test_release_no_secrets.py
- keel/tests/test_w1_security_backend.py
- keel/tests/test_z_backend.py
- keel/tests/verify_local_provider_credentials.py
- keel/tests/verify_distribution_provider_hardening.py
- keel/tests/verify_distribution_provider_onboarding.py
- keel/site/ui/artifacts.js (localStorage key identifier)
- claude-code-evidence.md (third-party evidence)
- probes/probe_reach_and_dispatch.py
- probes/probe_redaction.py

### 6. Historical Demo UI Strings (already in config)
**Files**: `keel/site/app.js`, `keel/site/index.html`
**Commits**: Various historical commits
**Description**: Demo UI strings from deleted site versions - already had allowlist entries

## Fix Applied
Added 32 new allowlist entries and updated 12 existing entries in `.gitleaks.toml` to include the newly discovered commits. Each entry follows the existing pattern:
- Scoped to exact commit(s) + exact path + exact rule
- No directory-wide or commit-wide allowlist
- No secret values stored in config

## Verification
Final scan result: **0 findings** - "no leaks found"

## Notes
- All findings were reviewed at their exact commit/path with values masked
- No real secrets were found in the repository history
- The allowlist entries are narrowly scoped to prevent future real secrets in the same paths from being silently ignored
- If any of these paths are modified in new commits, gitleaks will report findings again for review