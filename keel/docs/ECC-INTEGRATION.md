# ECC integration in Keel

Keel integrates the upstream Everything Claude Code (ECC) content library without replacing Keel's Python runtime, permission evaluator, tool registry, provider adapters, MCP client, hooks, or desktop identity.

## Pinned upstream

- Repository: https://github.com/affaan-m/ECC
- Pinned commit: 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- License: upstream MIT license, preserved in vendor/ecc/LICENSE
- Import method: Git submodule at keel/vendor/ecc

After cloning Keel, initialise the pinned upstream content before running tests or building the desktop sidecar:

    git submodule update --init --recursive

## What is integrated

- **Skills:** upstream skills are discovered in Keel's Skills Manager. They are labelled as ECC content, cannot be removed from the bundled library, are untrusted, and start disabled. A user must explicitly enable an individual skill before Keel can select it for a prompt.
- **Commands:** upstream Markdown command templates are listed with Keel's existing built-in, project, and user commands. Keel renders them as prompt text; it does not run shell code from a command file.
- **Agent templates and reference assets:** the desktop Capability Hub offers a read-only catalog for agents, commands, skills, rules, hooks, contexts, workflows, integrations, plugins, manifests, and MCP configuration examples. Tool and model hints remain informational; Keel does not import Claude-specific tool names or override its own tool permissions.
- **Rules, contexts, hooks, workflows, integrations, plugins, manifests, and MCP configuration examples:** these are shipped as reference assets and may be inspected through the local bridge. They are not automatically activated.
- **Desktop packaging:** the selected upstream content folders and MIT license are bundled into the Python sidecar. No ECC installer, Node installer script, or separate Rust runtime is launched by Keel.

## Trust and execution boundaries

ECC assets are upstream content and are treated as untrusted input. Keel's permission system, safety checks, tool registry, sandboxing and approvals remain authoritative. In particular:

- No upstream hook command is registered or executed automatically.
- No upstream workflow JavaScript is evaluated.
- No upstream MCP server configuration is launched automatically.
- Agent prompts are templates, not pre-authorised agents.
- ECC skills remain disabled by default and show a review warning when enabled.

## Updating ECC

Update the submodule only in a reviewed change. Review the new upstream commit, its license/provenance notices, skills, hook configuration, commands and any changed executable assets before changing the pinned gitlink. Update UPSTREAM_REVISION in src/keel/ecc.py in the same commit.

## Hardened catalog and native adapters (this integration)

- `src/keel/ecc.py` + `src/keel/ecc_integrity.py`: a **single canonical allowlisted id→file index**. Reads use `stat()` before reading, `MAX_ASSET_BYTES`, `lstat` of every path component, symlink/hardlink rejection, containment, strict UTF-8, SHA-256 over exact raw bytes, strict frontmatter errors, duplicate-id (`collisions()`) detection, and a verified-integrity check (`verify_integrity()`, `manifest()`). `summary()` reports revision/license only when verification passes. Nothing read here is executed. All metadata carries `trust='untrusted'` + provenance.
- `src/keel/skills.py`, `skills_manager.py`, `ecc_provenance.py`: ECC provenance is **sticky** (`.keel-provenance.json`) across install into user/project scope; `source='ecc'`/`trusted=False` cannot be laundered. Enablement is **fail-closed** and keyed by `name|scope|digest`; installs copy only allowlisted text resources (never scripts/hooks/binaries), reject links, and write state atomically. ECC command templates render with an untrusted banner. `runner._load_skill` now honours enablement and the review banner.
- `src/keel/ecc_harness.py`: additive, Keel-native **adapters + records-only Agentic Harness**. Imported agents/rules/contexts are reviewed, disabled and untrusted; rules/contexts are **pending** and never auto-applied to `settings.json`; hooks are disabled and `execute_hook()` always raises `UnsupportedError`; workflow JS is `unsupported` and never evaluated; MCP configs are validated with **env-variable names only** (no values) and `import_mcp_config` stays inert/not-connected; ECC2 is reference-only. Instruction precedence is documented as Keel system > user > project > agent > ECC rules > session context; ECC rules are never appended to every prompt. Records-only harness APIs track real agents, validated state transitions, tasks/dependencies, observable events (no chain-of-thought, secret-stripped, bounded), handoffs, hierarchy and worktree metadata under `KEEL_STATE_DIR/ecc-harness`. No competing agent runtime or permission system is introduced.
- `src/keel/agentshield.py`: honest, **advisory-only** scanner adapter. It detects only an operator-supplied pinned binary (`KEEL_AGENTSHIELD_BIN`/PATH); it never installs, downloads, uses `npx`, or executes scanned content. argv is fixed to `agentshield scan --path <dir> --format json`; side-effect flags (`--fix`, `--opus`, `--injection`, `--sandbox`, `--supply-chain-online`, `--rule-pack`, …) are forbidden; env is scrubbed, process/output bounded, findings normalized. If no reviewed binary is present it reports `available:false` — never a fake green badge. Real end-to-end scanning is unverified without an operator-supplied binary.
- `fleet/routes.py`: real HTTP surface under `/api/fleet/ecc/harness/{overview,agents,tasks,activity,hierarchy,ecc2}`, `POST /api/fleet/ecc/harness/action` (explicit action/argument whitelist, typed errors), `GET /api/fleet/ecc/security`, and `POST /api/fleet/ecc/security/scan`. No arbitrary paths, actions or secret values pass through these routes.
- CI/desktop: `.github/workflows/python-tests.yml` checks out submodules recursively; `desktop-app/sidecar.spec` fails closed if the pinned LICENSE or any packaged ECC category directory is missing.

Verification (Windows, Python 3.11.9, correct `PYTHONPATH=<repo>/keel/src`): combined targeted regression `test_ecc_routes.py`, `test_ecc_provenance.py`, `test_ecc_security.py`, `test_ecc_harness.py`, `test_agentshield.py`, `test_ecc_integration.py`, `test_skills_manager.py`, `test_skills.py`, `test_commands.py` → **237 passed, 3 skipped**. Symlink-creation tests skip on unprivileged Windows. The full repository suite has known pre-existing, unrelated failures (e.g. UI tutorial / provider / terminal-pty / plan-index); agent contributions were compared against a stashed clean baseline and introduced none.

Upstream check (2026-12-02): the pinned revision equals the current upstream `main` head; no version change was adopted. All ECC UI source files named by the brief exist at the pin.

Not implemented in this integration: the frontend Capability Hub / Agentic Harness screens and Plan/UI Canvas; applying imported rules/contexts/workflows into native Keel execution; a cryptographic signature for provenance; live AgentShield scanning without an operator-supplied reviewed binary. These remain reference-only or backend-only, and are not advertised as functional UI.
