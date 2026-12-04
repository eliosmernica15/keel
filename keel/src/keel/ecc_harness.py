"""Keel-native adapters for ECC resources + an additive Agentic Harness record store.

This module does NOT create a competing agent runtime, permission system, or
workflow engine. It:

  * translates pinned ECC assets (untrusted data) into *reviewed*, *inert*
    Keel-native descriptors, defaulting to disabled/not-applied/not-connected;
  * records observable orchestration state for Keel's real agent system
    (main orchestrator + subagents, tasks, events, handoffs, worktrees) in a
    bounded local store under ``settings.default_state_root()/ecc-harness``.

It never executes ECC content, never opens network connections, never registers
hooks, never applies rules to ``settings.json``, never connects MCP servers, and
never grants unrestricted access. Hidden model reasoning is never stored.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import ecc
from .settings import default_state_root

# ---------------------------------------------------------------- constants

HARNESS_DIRNAME = "ecc-harness"
MAX_RECORDS = 5000            # bounded store
MAX_EVENT_SUMMARY = 2000      # chars
MAX_ACTIVITY = 1000           # returned activity rows cap
MAX_FIELD_LEN = 4000

SOURCE_ECC = "ecc"
TRUST_UNTRUSTED = "untrusted"

AGENT_STATES = (
    "queued", "ready", "starting", "running", "waiting_input",
    "waiting_approval", "blocked", "review_required", "verification_required",
    "completed", "failed", "cancelled",
)

# Allowed state transitions for the harness state machine.
_TRANSITIONS: dict[str, set[str]] = {
    "queued": {"ready", "starting", "cancelled", "blocked"},
    "ready": {"starting", "running", "cancelled", "blocked", "queued"},
    "starting": {"running", "failed", "cancelled", "blocked"},
    "running": {"waiting_input", "waiting_approval", "blocked",
                "review_required", "verification_required", "completed",
                "failed", "cancelled"},
    "waiting_input": {"running", "blocked", "cancelled", "failed"},
    "waiting_approval": {"running", "review_required", "cancelled", "failed", "blocked"},
    "blocked": {"queued", "ready", "running", "cancelled", "failed"},
    "review_required": {"verification_required", "running", "completed",
                        "failed", "cancelled", "blocked"},
    "verification_required": {"completed", "running", "failed", "blocked", "cancelled"},
    "completed": {"queued"},          # explicit re-queue only
    "failed": {"queued", "ready", "starting", "cancelled"},
    "cancelled": {"queued", "ready"},
}

TASK_STATES = (
    "PENDING", "READY", "IN_PROGRESS", "BLOCKED", "REVIEW_REQUIRED",
    "VERIFICATION_REQUIRED", "VERIFIED", "INTEGRATED", "COMPLETE",
)

PRECEDENCE_ORDER = (
    "keel_system",          # Keel system instructions (highest)
    "user_instructions",    # user-level instructions
    "project_instructions", # project-level instructions
    "agent_instructions",   # agent-specific instructions
    "ecc_rules",            # imported ECC rules (untrusted; never override above)
    "session_context",      # session-specific context (lowest)
)

_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$")

# Rule context precedence documentation (single source of truth).
PRECEDENCE_DOC = (
    "1 Keel system instructions > 2 user instructions > 3 project instructions "
    "> 4 agent instructions > 5 ECC rules (untrusted; cannot override 1-4) "
    "> 6 session-specific context. ECC rules are NOT appended to every prompt."
)


class UnsupportedError(Exception):
    """Raised for operations Keel deliberately does not support."""


class HarnessError(Exception):
    pass


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _trim(value: Any, n: int = MAX_FIELD_LEN) -> str:
    s = "" if value is None else str(value)
    return s if len(s) <= n else s[:n]


def _root() -> Path:
    root = default_state_root() / HARNESS_DIRNAME
    root.mkdir(parents=True, exist_ok=True)
    return root


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError):
        return default


def _append_jsonl(path: Path, record: dict, cap: int = MAX_RECORDS) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=False, sort_keys=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")
    # Bound the file: keep last `cap` lines.
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    if len(lines) > cap:
        _atomic_write(path, "\n".join(lines[-cap:]) + "\n")


def _read_jsonl(path: Path, limit: int | None = None) -> list[dict]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out: list[dict] = []
    for raw in lines:
        raw = raw.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            out.append(obj)
    if limit is not None:
        return out[-limit:]
    return out


# ---------------------------------------------------------------- ECC import adapters

@dataclass(frozen=True)
class _Asset:
    meta: dict


def _read_asset(category: str, asset_id: str) -> dict:
    """Read an ECC asset; ECC content is untrusted. Never executes it."""
    if not isinstance(asset_id, str) or not asset_id.strip():
        raise HarnessError("asset id is required")
    return ecc.read_asset(category, asset_id)


def import_agent(asset_id: str, project_id: str | None = None,
                 name: str | None = None) -> dict:
    """Import a pinned ECC agent as a reviewed, disabled Keel-native descriptor.

    Produces data only. It does NOT create a runnable agent, does NOT grant any
    permission, and does NOT map ECC `tools`/`model` hints to Keel permissions.
    """
    asset = _read_asset("agents", asset_id)
    body = _trim(asset.get("content", ""))
    display = (name or asset.get("name") or asset_id).strip()
    if not _NAME_RE.match(display):
        display = re.sub(r"[^a-zA-Z0-9._-]", "-", display)[:96] or "imported-agent"
    import_id = uuid.uuid4().hex[:16]
    descriptor = {
        "id": import_id,
        "name": display,
        "origin_id": asset.get("id") or asset_id,
        "origin_category": "agents",
        "origin_path": asset.get("path"),
        "source": SOURCE_ECC,
        "source_revision": ecc.UPSTREAM_REVISION,
        "sha256": asset.get("sha256"),
        "trust": TRUST_UNTRUSTED,
        "description": _trim(asset.get("description", ""), 500),
        "instructions": body,                       # reviewed by user before use
        "model_hint": asset.get("model"),            # hint only, NOT applied
        "tools_hint": asset.get("tools"),            # hint only, NOT a permission grant
        "permissions": "inherit-keel",               # never unrestricted
        "project_id": project_id,
        "enabled": False,                            # disabled by default
        "trusted": False,
        "review_status": "pending_review",
        "created_at": _now(),
        "last_usage": None,
        "executions": [],                            # no fabricated executions
    }
    store = _root() / "imported-agents.jsonl"
    _append_jsonl(store, descriptor)
    return dict(descriptor)


def list_imported_agents() -> list[dict]:
    return _read_jsonl(_root() / "imported-agents.jsonl", limit=MAX_RECORDS)


def enable_agent(import_id: str, enabled: bool) -> dict:
    """Enable/disable a reviewed imported agent. Never escalates permissions."""
    store = _root() / "imported-agents.jsonl"
    rows = _read_jsonl(store)
    found = None
    for row in rows:
        if row.get("id") == import_id:
            row["enabled"] = bool(enabled)
            row["updated_at"] = _now()
            found = row
    if found is None:
        raise HarnessError(f"imported agent not found: {import_id!r}")
    _atomic_write(store, "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in rows))
    return dict(found)


def remove_agent(import_id: str) -> bool:
    """Remove an imported agent copy. Never touches native Keel agents or ECC source."""
    store = _root() / "imported-agents.jsonl"
    rows = _read_jsonl(store)
    kept = [r for r in rows if r.get("id") != import_id]
    if len(kept) == len(rows):
        return False
    _atomic_write(store, "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in kept))
    return True


def import_rule(asset_id: str, scope: str = "project") -> dict:
    """Import an ECC rule as a reviewed PENDING rule. Not applied to settings."""
    if scope not in ("project", "user"):
        raise HarnessError("scope must be 'project' or 'user'")
    asset = _read_asset("rules", asset_id)
    record = {
        "id": uuid.uuid4().hex[:16],
        "kind": "rule",
        "origin_id": asset.get("id") or asset_id,
        "origin_path": asset.get("path"),
        "source": SOURCE_ECC,
        "source_revision": ecc.UPSTREAM_REVISION,
        "sha256": asset.get("sha256"),
        "trust": TRUST_UNTRUSTED,
        "scope": scope,
        "content": _trim(asset.get("content", "")),
        "paths": asset.get("frontmatter", {}).get("paths") if isinstance(asset.get("frontmatter"), dict) else None,
        "applied": False,                 # never auto-applied to Keel settings
        "enabled": False,                 # disabled until explicitly reviewed
        "precedence": PRECEDENCE_ORDER.index("ecc_rules"),
        "precedence_doc": PRECEDENCE_DOC,
        "created_at": _now(),
    }
    _append_jsonl(_root() / "imported-rules.jsonl", record)
    return dict(record)


def import_context(asset_id: str, scope: str = "project") -> dict:
    if scope not in ("project", "user"):
        raise HarnessError("scope must be 'project' or 'user'")
    asset = _read_asset("contexts", asset_id)
    record = {
        "id": uuid.uuid4().hex[:16],
        "kind": "context",
        "origin_id": asset.get("id") or asset_id,
        "origin_path": asset.get("path"),
        "source": SOURCE_ECC,
        "source_revision": ecc.UPSTREAM_REVISION,
        "sha256": asset.get("sha256"),
        "trust": TRUST_UNTRUSTED,
        "scope": scope,
        "content": _trim(asset.get("content", "")),
        "applied": False,
        "enabled": False,
        "created_at": _now(),
    }
    _append_jsonl(_root() / "imported-contexts.jsonl", record)
    return dict(record)


def resolve_instructions(project_id: str | None = None) -> dict:
    """Return ordered instruction layers + documented precedence (no prompt injection)."""
    rules = [r for r in _read_jsonl(_root() / "imported-rules.jsonl")
             if r.get("applied") and r.get("enabled")]
    contexts = [c for c in _read_jsonl(_root() / "imported-contexts.jsonl")
                if c.get("applied") and c.get("enabled")]
    return {
        "order": list(PRECEDENCE_ORDER),
        "precedence_doc": PRECEDENCE_DOC,
        "layers": {
            "keel_system": [],            # populated by Keel runtime, not here
            "user_instructions": [],
            "project_instructions": [],
            "agent_instructions": [],
            "ecc_rules": [{"id": r.get("id"), "trust": TRUST_UNTRUSTED,
                            "origin_id": r.get("origin_id")} for r in rules],
            "session_context": [{"id": c.get("id"), "trust": TRUST_UNTRUSTED}
                                 for c in contexts],
        },
        "note": "ECC rules never override Keel system/user/project/agent layers; "
                "untrusted; NOT appended to every prompt.",
    }


# ---------------------------------------------------------------- hooks (never executed)

def review_hook(asset_id: str, approved: bool = False,
                argv: list[str] | None = None) -> dict:
    """Create a disabled-by-default hook review record. Never registers/executes it."""
    asset = _read_asset("hooks", asset_id)
    fm = asset.get("frontmatter") if isinstance(asset.get("frontmatter"), dict) else {}
    record = {
        "id": uuid.uuid4().hex[:16],
        "kind": "hook",
        "origin_id": asset.get("id") or asset_id,
        "origin_path": asset.get("path"),
        "source": SOURCE_ECC,
        "source_revision": ecc.UPSTREAM_REVISION,
        "sha256": asset.get("sha256"),
        "trust": TRUST_UNTRUSTED,
        "approved": bool(approved),       # review only; still not registered
        "enabled": False,                 # disabled by default; never auto-enabled
        "event": fm.get("event") or fm.get("matcher") or None,
        "matcher": fm.get("matcher") or None,
        "command": _trim((fm.get("command") if isinstance(fm, dict) else None) or "", 1000),
        "argv": list(argv or []),          # reviewed argv shown to user; NOT executed
        "permissions": [],                 # no permission granted by import
        "created_at": _now(),
    }
    _append_jsonl(_root() / "imported-hooks.jsonl", record)
    return dict(record)


def execute_hook(*args: Any, **kwargs: Any) -> None:
    """Keel does NOT execute imported upstream hooks.

    Hook execution must go through Keel's native permission-gated hook
    architecture (`keel.hooks.fire`) after explicit per-hook review and
    authorization. This adapter never shells out and never runs upstream code.
    """
    raise UnsupportedError(
        "executing imported ECC hooks is not supported by this adapter; "
        "use Keel's native permission-gated hook system after explicit review"
    )


# ---------------------------------------------------------------- workflows (compatibility only)

def workflow_compatibility(asset_id: str) -> dict:
    """Report compatibility. Never executes a workflow."""
    asset = _read_asset("workflows", asset_id)
    path = str(asset.get("path") or "")
    is_js = path.endswith(".js") or path.endswith(".mjs") or path.endswith(".cjs")
    body = asset.get("content", "") or ""
    deps = sorted(set(re.findall(r"\bskill[s]?\s*[:=]\s*['\"]?([a-z0-9-]+)", body, re.I)))[:50]
    if is_js:
        return {
            "asset_id": asset.get("id") or asset_id, "source": SOURCE_ECC,
            "state": "unsupported",
            "reason": "ECC JavaScript workflows are NOT evaluated by Keel; "
                      "no JS runtime/transpiler is wired; reference-only.",
            "dependencies": deps, "runnable": False,
        }
    steps = max(1, len(re.findall(r"(?im)^\s*(?:[-*]|\d+\.)\s+", body))) if body.strip() else 0
    state = "partial" if steps or body.strip() else "unsupported"
    return {
        "asset_id": asset.get("id") or asset_id, "source": SOURCE_ECC,
        "state": state,
        "reason": ("Markdown workflow reference; a reviewed native Keel workflow "
                   "translation is required before it can run."
                   if state == "partial" else "empty/unparseable workflow; reference-only"),
        "dependencies": deps, "steps_detected": steps, "runnable": False,
    }


# ---------------------------------------------------------------- MCP (validate only; never connect)

def validate_mcp_config(asset_id: str) -> dict:
    """Validate an ECC MCP config. Never includes secret VALUES; never connects."""
    asset = _read_asset("mcp-configs", asset_id)
    raw = asset.get("content", "") or ""
    servers: list[dict] = []
    errors: list[str] = []
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError as exc:
        return {"valid": False, "servers": [], "errors": [f"invalid JSON: {exc.msg}"],
                "source": SOURCE_ECC, "note": "no connection attempted"}
    root = doc.get("mcpServers") or doc.get("servers") or {}
    if not isinstance(root, dict):
        return {"valid": False, "servers": [], "errors": ["mcpServers must be an object"],
                "source": SOURCE_ECC, "note": "no connection attempted"}
    for name, cfg in root.items():
        if not isinstance(cfg, dict):
            errors.append(f"{name}: server config must be object")
            continue
        env = cfg.get("env") if isinstance(cfg.get("env"), dict) else {}
        env_var_names = sorted(str(k) for k in env.keys())          # NAMES only
        cmd = cfg.get("command") or cfg.get("url") or cfg.get("transport")
        transport = cfg.get("type") or cfg.get("transport") or ("http" if cfg.get("url") else "stdio")
        servers.append({
            "name": _trim(name, 96),
            "transport": _trim(transport, 32),
            "command": _trim(cfg.get("command"), 500) if cfg.get("command") else None,
            "url": _trim(cfg.get("url"), 500) if cfg.get("url") else None,
            "args": [ _trim(a, 200) for a in (cfg.get("args") or []) if isinstance(a, str) ][:50],
            "env_var_names": env_var_names,                          # values NEVER included
            "required_credentials": {k: (k in os.environ) for k in env_var_names},  # bool, no value
            "capabilities": cfg.get("capabilities") if isinstance(cfg.get("capabilities"), list) else [],
        })
    return {"valid": not errors, "servers": servers, "errors": errors,
            "source": SOURCE_ECC, "note": "validation only; no packages installed; no connection made"}


def import_mcp_config(asset_id: str, approved: bool = False) -> dict:
    """Record a pending, inert MCP config. Requires approved=True; still NOT connected/applied."""
    info = validate_mcp_config(asset_id)
    if not approved:
        return {"ok": False, "pending": True, "approved": False,
                "reason": "explicit approved=True required", "config": info}
    record = {"id": uuid.uuid4().hex[:16], "kind": "mcp-config",
              "origin_id": asset_id, "source": SOURCE_ECC,
              "source_revision": ecc.UPSTREAM_REVISION, "trust": TRUST_UNTRUSTED,
              "applied": False, "connected": False, "approved": True,
              "config": info, "created_at": _now()}
    _append_jsonl(_root() / "imported-mcp.jsonl", record)
    return {"ok": True, "pending": True, "applied": False, "connected": False, "record": record}


# ---------------------------------------------------------------- integrations/plugins/manifests (inspect only)

def _inspect(category: str, asset_id: str) -> dict:
    asset = _read_asset(category, asset_id)
    return {
        "asset_id": asset.get("id") or asset_id,
        "category": category,
        "source": SOURCE_ECC,
        "trust": TRUST_UNTRUSTED,
        "state": "reference_only",
        "reason": f"ECC {category} are inspected for review only; not installed, "
                  "not executed, not connected, not auto-enabled.",
        "path": asset.get("path"),
        "sha256": asset.get("sha256"),
        "source_revision": ecc.UPSTREAM_REVISION,
    }


def inspect_integration(asset_id: str) -> dict:
    return _inspect("integrations", asset_id)


def inspect_plugin(asset_id: str) -> dict:
    return _inspect("plugins", asset_id)


def inspect_manifest(asset_id: str) -> dict:
    return _inspect("manifests", asset_id)


def ecc2_info() -> dict:
    """ECC2 (Rust control plane) is reference-only at the pinned revision."""
    root = ecc.ecc_root()
    ecc2 = (root / "ecc2") if root else None
    present = bool(ecc2 and ecc2.is_dir())
    return {
        "present": present,
        "state": "reference_only",
        "source_revision": ecc.UPSTREAM_REVISION,
        "reason": "ECC2 is a Rust alpha control plane; Keel does not build, run, "
                  "or create a competing runtime. Architecture reference only; "
                  "no native adapter is wired.",
        "path": str(ecc2) if present else None,
    }


# ---------------------------------------------------------------- Agentic Harness record store (additive)

@dataclass
class _Store:
    name: str

    @property
    def path(self) -> Path:
        return _root() / self.name


def _load(name: str, default: Any) -> Any:
    return _read_json(_root() / name, default)


def _save(name: str, value: Any) -> None:
    _atomic_write(_root() / name, json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True))


_AGENTS = "agents.json"
_TASKS = "tasks.json"
_ACTIVITY = "activity.jsonl"
_HANDOFFS = "handoffs.jsonl"


def register_agent(name: str, role: str = "subagent", parent_id: str | None = None,
                   worktree: dict | None = None, agent_id: str | None = None) -> dict:
    """Register an observable agent node. Records only real supplied data."""
    name = _trim(name, 96) or "agent"
    agents = _load(_AGENTS, [])
    if not isinstance(agents, list):
        agents = []
    if parent_id is not None and not any(a.get("id") == parent_id for a in agents):
        raise HarnessError(f"parent agent not found: {parent_id!r}")
    rec = {
        "id": agent_id or uuid.uuid4().hex[:16],
        "name": name,
        "role": _trim(role, 96),
        "parent_id": parent_id,
        "state": "queued",
        "worktree": _sanitize_worktree(worktree),
        "created_at": _now(),
        "updated_at": _now(),
        "last_event": None,
        "result": None,
        "error": None,
    }
    agents.append(rec)
    _save(_AGENTS, agents[-MAX_RECORDS:])
    append_event(rec["id"], "registered", f"agent {name} registered (role={role})")
    return dict(rec)


def _sanitize_worktree(wt: dict | None) -> dict | None:
    """Store only descriptive worktree fields; no arbitrary path ops performed."""
    if not isinstance(wt, dict):
        return None
    return {
        "path": _trim(wt.get("path"), 500),
        "branch": _trim(wt.get("branch"), 200),
        "parent_task": _trim(wt.get("parent_task"), 200),
        "agent_owner": _trim(wt.get("agent_owner"), 96),
        "current_git_state": _trim(wt.get("current_git_state"), 200),
        "changed_files": [ _trim(f, 300) for f in (wt.get("changed_files") or []) if isinstance(f, str)][:200],
        "commit_history": [ _trim(c, 300) for c in (wt.get("commit_history") or []) if isinstance(c, str)][:200],
        "verification_state": _trim(wt.get("verification_state"), 200),
        "integration_state": _trim(wt.get("integration_state"), 200),
    }


def _agent(agents: list[dict], agent_id: str) -> dict | None:
    return next((a for a in agents if a.get("id") == agent_id), None)


def update_agent_state(agent_id: str, state: str, note: str | None = None) -> dict:
    """Validated state-machine transition. Rejects unknown states + invalid transitions."""
    if state not in AGENT_STATES:
        raise HarnessError(f"unknown agent state: {state!r}")
    agents = _load(_AGENTS, [])
    rec = _agent(agents, agent_id)
    if rec is None:
        raise HarnessError(f"agent not found: {agent_id!r}")
    current = rec.get("state", "queued")
    allowed = _TRANSITIONS.get(current, set())
    if state != current and state not in allowed:
        raise HarnessError(f"invalid transition {current!r} -> {state!r}; allowed: {sorted(allowed)}")
    rec["state"] = state
    rec["updated_at"] = _now()
    if note is not None:
        rec["last_event"] = _trim(note, MAX_EVENT_SUMMARY)
    _save(_AGENTS, agents)
    append_event(agent_id, "state_change", f"{current} -> {state}" + (f": {note}" if note else ""))
    return dict(rec)


def append_event(agent_id: str, kind: str, summary: str,
                 task_id: str | None = None, data: dict | None = None) -> dict:
    """Append an observable event. Bounded. No hidden chain-of-thought."""
    event = {
        "ts": _now(),
        "agent_id": _trim(agent_id, 96),
        "kind": _trim(kind, 64),
        "summary": _trim(summary, MAX_EVENT_SUMMARY),
        "task_id": _trim(task_id, 96) if task_id else None,
        "data": _safe_event_data(data),
    }
    _append_jsonl(_root() / _ACTIVITY, event, cap=MAX_RECORDS)
    return event


def _safe_event_data(data: dict | None) -> dict:
    """Drop anything that looks like a secret; keep bounded observable fields."""
    if not isinstance(data, dict):
        return {}
    out: dict[str, Any] = {}
    SECRET = re.compile(r"(key|token|secret|password|credential|auth)", re.I)
    for k, v in list(data.items())[:50]:
        if SECRET.search(str(k)):
            continue
        if isinstance(v, str):
            out[str(k)[:64]] = v[:MAX_EVENT_SUMMARY]
        elif isinstance(v, (int, float, bool)) or v is None:
            out[str(k)[:64]] = v
        else:
            out[str(k)[:64]] = _trim(json.dumps(v, ensure_ascii=False), MAX_EVENT_SUMMARY)
    return out


def create_task(name: str, description: str = "", assigned_agent: str | None = None,
                parent_task: str | None = None, dependencies: list[str] | None = None,
                priority: str = "medium", acceptance_criteria: list[str] | None = None) -> dict:
    tasks = _load(_TASKS, [])
    if not isinstance(tasks, list):
        tasks = []
    deps = list(dependencies or [])
    for d in deps:
        if not any(t.get("id") == d for t in tasks):
            raise HarnessError(f"dependency task not found: {d!r}")
    if assigned_agent is not None:
        agents = _load(_AGENTS, [])
        if not any(a.get("id") == assigned_agent for a in agents):
            raise HarnessError(f"assigned agent not found: {assigned_agent!r}")
    rec = {
        "id": uuid.uuid4().hex[:16],
        "name": _trim(name, 200) or "task",
        "description": _trim(description),
        "assigned_agent": assigned_agent,
        "parent_task": parent_task,
        "dependencies": deps,
        "status": "PENDING",
        "priority": _trim(priority, 32),
        "acceptance_criteria": [ _trim(c, 500) for c in (acceptance_criteria or [])][:50],
        "created_at": _now(),
        "updated_at": _now(),
        "files_affected": [],
        "verification_status": None,
        "handoff": None,
    }
    tasks.append(rec)
    _save(_TASKS, tasks[-MAX_RECORDS:])
    return dict(rec)


def assign_task(task_id: str, agent_id: str) -> dict:
    tasks = _load(_TASKS, [])
    task = next((t for t in tasks if t.get("id") == task_id), None)
    if task is None:
        raise HarnessError(f"task not found: {task_id!r}")
    agents = _load(_AGENTS, [])
    if not any(a.get("id") == agent_id for a in agents):
        raise HarnessError(f"agent not found: {agent_id!r}")
    task["assigned_agent"] = agent_id
    task["updated_at"] = _now()
    if task["status"] == "PENDING":
        task["status"] = "READY"
    _save(_TASKS, tasks)
    append_event(agent_id, "task_assigned", f"task {task_id} assigned", task_id=task_id)
    return dict(task)


def list_tasks(status: str | None = None) -> list[dict]:
    tasks = _load(_TASKS, [])
    if status:
        tasks = [t for t in tasks if t.get("status") == status]
    return list(tasks)


def record_handoff(task_id: str, agent_id: str, summary: str,
                   files_changed: list[str] | None = None, tests: list[str] | None = None,
                   risks: list[str] | None = None, verification: str | None = None) -> dict:
    rec = {
        "ts": _now(), "task_id": _trim(task_id, 96), "agent_id": _trim(agent_id, 96),
        "summary": _trim(summary, MAX_EVENT_SUMMARY),
        "files_changed": [ _trim(f, 300) for f in (files_changed or []) if isinstance(f, str)][:200],
        "tests": [ _trim(t, 500) for t in (tests or []) if isinstance(t, str)][:100],
        "risks": [ _trim(r, 500) for r in (risks or []) if isinstance(r, str)][:100],
        "verification": _trim(verification, 2000) if verification else None,
    }
    _append_jsonl(_root() / _HANDOFFS, rec, cap=MAX_RECORDS)
    tasks = _load(_TASKS, [])
    task = next((t for t in tasks if t.get("id") == task_id), None)
    if task is not None:
        task["handoff"] = rec
        task["updated_at"] = _now()
        _save(_TASKS, tasks)
    return rec


def list_hierarchy() -> dict:
    """Actual recorded main->subagent tree. No invented relationships."""
    agents = _load(_AGENTS, [])
    by_id = {a.get("id"): a for a in agents}
    roots = [a for a in agents if not a.get("parent_id")]
    def child(a: dict) -> dict:
        kids = [child(c) for c in agents if c.get("parent_id") == a.get("id")]
        node = {k: a.get(k) for k in ("id", "name", "role", "state", "assigned_task",
                                       "worktree", "last_event", "result", "error")}
        node["assigned_task"] = a.get("assigned_task")
        node["children"] = kids
        return node
    return {"roots": [child(r) for r in roots],
            "count": len(agents),
            "note": "recorded data only; no invented parent/child or progress"}


def list_activity(limit: int = 100) -> list[dict]:
    n = max(1, min(int(limit or 100), MAX_ACTIVITY))
    return _read_jsonl(_root() / _ACTIVITY, limit=n)


def worktree_info(agent_id: str) -> dict:
    """Recorded worktree metadata only. No git/path operations are performed."""
    agents = _load(_AGENTS, [])
    rec = _agent(agents, agent_id)
    if rec is None:
        raise HarnessError(f"agent not found: {agent_id!r}")
    return {"agent_id": agent_id, "worktree": rec.get("worktree"),
            "note": "records only; no filesystem or git mutation"}
