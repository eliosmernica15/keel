"""Adapter for the external AgentShield security scanner (``ecc-agentshield``).

This module is an *honest* bridge to an **external, not-vendored** product.
Keel does not ship, install, download, or pin AgentShield, and Keel never
invokes ``npx`` / package managers.  The scanner is only ever run when the
user has already installed a reviewed binary and pointed Keel at it
explicitly, either via the ``KEEL_AGENTSHIELD_BIN`` environment variable or by
having an executable named ``agentshield`` on ``PATH``.

Hard safety properties (enforced here, covered by tests):

* **No execution of scanned code.**  We only read files; nothing in a scanned
  tree (or staged ECC asset) is ever executed, sourced, imported, or shelled
  out.  No shell is used (``shell=False``).
* **Exact allowlisted argv.**  The only scanner invocation shape is
  ``[bin, "scan", "--path", <dir>, "--format", "json"]``.  Forbidden mutating
  / network / LLM / baseline flags are never emitted (see ``FORBIDDEN_FLAGS``).
* **No scan-write.**  We never pass ``--fix`` / ``-o`` / ``--output`` /
  ``--evidence-pack`` / ``--save-baseline`` / ``--baseline`` /
  ``--remediation-plan``; scanned targets are never modified; the scanner's
  own working directory is a fresh empty temporary directory; staged ECC
  assets are private copies in a temporary directory.
* **Scrubbed environment.**  Secrets are stripped from the child environment:
  any name containing ``KEY`` / ``TOKEN`` / ``SECRET`` / ``PASSWORD`` /
  ``CREDENTIAL``, or starting with ``AWS_`` / ``OPENAI`` / ``ANTHROPIC`` /
  ``GITHUB``, is removed (matching is case-insensitive).
* **Bounded output.**  stdout and stderr are read through capped buffers
  (``MAX_STDOUT_BYTES`` / ``MAX_STDERR_BYTES``); excess is discarded and
  flagged.  Raw output is never returned; secret-shaped strings are redacted.
* **Timeout.**  ``subprocess`` timeout; on expiry the child (and, on POSIX,
  its process group) is killed; ``timedOut`` is reported; nothing raises.
* **Advisory only.**  Results are never an authorization decision; findings
  never auto-enable anything.  An unavailable scanner is an honest
  ``available: False`` state, never a green badge.

Findings are normalised to::

    {id, severity, category, title, file, line, evidence,
     runtimeConfidence, remediation}

``scan_ecc_assets()`` stages *allowlisted text* ECC assets (via the public
:mod:`keel.ecc` API) into a temporary directory, scans the copies, maps
findings back to the original ECC resource references, and never executes
staged content.  Binaries are skipped; ``ecc2`` is skipped.  See
:data:`SCAN_ECC_CATEGORIES`.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
from pathlib import Path, PurePosixPath
from typing import Any, Iterable, Sequence

__all__ = [
    "KEEL_AGENTSHIELD_BIN",
    "AGENTSHIELD_BINARY",
    "SCAN_TIMEOUT_DEFAULT",
    "MAX_STDOUT_BYTES",
    "MAX_STDERR_BYTES",
    "MAX_VERSION_BYTES",
    "FINDING_FIELDS",
    "FORBIDDEN_FLAGS",
    "ALLOWED_SCAN_ARGV_TAIL",
    "SCAN_ECC_CATEGORIES",
    "SCAN_ECC_STAGE_TEXT_EXTENSIONS",
    "ADVISORY_NOTICE",
    "scrub_env",
    "redact_secrets",
    "status",
    "scan",
    "scan_ecc_assets",
]

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

KEEL_AGENTSHIELD_BIN = "KEEL_AGENTSHIELD_BIN"
AGENTSHIELD_BINARY = "agentshield"

SCAN_TIMEOUT_DEFAULT = 120
VERSION_TIMEOUT = 15

# Output caps (bytes). Excess output is discarded and flagged, never returned.
MAX_STDOUT_BYTES = 4 * 1024 * 1024
MAX_STDERR_BYTES = 256 * 1024
MAX_VERSION_BYTES = 8 * 1024

# Finding contract.
FINDING_FIELDS = (
    "id", "severity", "category", "title", "file", "line",
    "evidence", "runtimeConfidence", "remediation",
)

# Hard guardrails: these flags are NEVER emitted by this adapter.
FORBIDDEN_FLAGS = frozenset({
    "--fix", "--opus", "--injection", "--sandbox", "--supply-chain-online",
    "--rule-pack", "--evidence-pack", "--stream", "--gate", "--baseline",
})

# The only scanner argv shape we ever produce.
ALLOWED_SCAN_ARGV_TAIL = ("scan", "--path", "--format", "json")

ADVISORY_NOTICE = (
    "advisory only; never an authorization decision; findings never "
    "auto-enable anything; scanned content is treated as untrusted data and "
    "is never executed"
)

# scan_ecc_assets(): allowlisted TEXT categories staged from keel.ecc.
SCAN_ECC_CATEGORIES = (
    "agents", "commands", "skills", "rules", "hooks", "contexts", "mcp-configs",
)
# Only these text suffixes are staged (keel.ecc already allowlists; we re-check).
SCAN_ECC_STAGE_TEXT_EXTENSIONS = frozenset({".md", ".json"})
SCAN_ECC_JSON_ONLY_CATEGORIES = frozenset({"hooks", "mcp-configs"})
SKIP_ECC_PARTS = frozenset({"ecc2", ".git", "node_modules", "__pycache__"})

# ---------------------------------------------------------------------------
# Environment scrubbing
# ---------------------------------------------------------------------------

# Case-insensitive. `*KEY*` / `*TOKEN*` / `*SECRET*` / `*PASSWORD*` /
# `*CREDENTIAL*` are substrings; `AWS_` / `OPENAI*` / `ANTHROPIC*` / `GITHUB*`
# are prefixes.
_ENV_SCRUB_SUBSTRINGS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL")
_ENV_SCRUB_PREFIXES = ("AWS_", "OPENAI", "ANTHROPIC", "GITHUB")


def _is_secret_env_name(name: str) -> bool:
    upper = name.upper()
    if any(sub in upper for sub in _ENV_SCRUB_SUBSTRINGS):
        return True
    if any(upper.startswith(prefix) for prefix in _ENV_SCRUB_PREFIXES):
        return True
    return False


def scrub_env(source: dict[str, str] | os._Environ[str] | None = None
             ) -> tuple[dict[str, str], list[str]]:
    """Return ``(scrubbed_env, removed_names)`` with secrets removed.

    Values are never returned; only names of removed variables are surfaced.
    """
    if source is None:
        source = os.environ  # type: ignore[assignment]
    clean: dict[str, str] = {}
    removed: list[str] = []
    for key, value in dict(source).items():
        name = str(key)
        if _is_secret_env_name(name):
            removed.append(name)
            continue
        clean[name] = "" if value is None else str(value)
    return clean, removed


# ---------------------------------------------------------------------------
# Secret redaction of scanner output (defence in depth; output is also capped
# and raw stdout/stderr are never returned).
# ---------------------------------------------------------------------------

_REDACTED = "***REDACTED***"

_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Anthropic / OpenAI-style keys
    re.compile(r"sk-ant-[A-Za-z0-9_\-]{4,}", re.IGNORECASE),
    re.compile(r"sk-[A-Za-z0-9_\-]{8,}", re.IGNORECASE),
    # GitHub tokens
    re.compile(r"gh[pousr]_[A-Za-z0-9]{8,}", re.IGNORECASE),
    re.compile(r"github_pat_[A-Za-z0-9_]{8,}", re.IGNORECASE),
    # AWS
    re.compile(r"AKIA[0-9A-Z]{12,}"),
    re.compile(r"ASIA[0-9A-Z]{12,}"),
    re.compile(r"aws_secret_access_key\s*[=:]\s*\S+", re.IGNORECASE),
    # Bearer / JWT
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]{8,}", re.IGNORECASE),
    re.compile(r"eyJ[A-Za-z0-9._\-]{10,}"),
    # Slack / generic
    re.compile(r"xox[baprs]-[A-Za-z0-9\-]{8,}", re.IGNORECASE),
    re.compile(r"xox[baprs]_[A-Za-z0-9_\-]{8,}", re.IGNORECASE),
    # key=value secrets
    re.compile(
        r"(?i)\b(api[_-]?key|apikey|secret|token|password|passwd|pwd|"
        r"credential|access[_-]?key|private[_-]?key)\b\s*[=:]\s*"
        r"(['\"]?)[^\s'\"`,;]{4,}\2"
    ),
    # PEM private keys
    re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
        re.DOTALL,
    ),
)


def redact_secrets(text: str) -> str:
    """Redact secret-shaped substrings. Best effort; output is also capped."""
    if not text:
        return text
    out = text
    for pattern in _SECRET_PATTERNS:
        out = pattern.sub(_REDACTED, out)
    return out


def _sanitize(value: Any, *, max_len: int = 4000) -> Any:
    if isinstance(value, str):
        red = redact_secrets(value)
        if len(red) > max_len:
            red = red[:max_len] + "…[truncated]"
        return red
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, list):
        return [_sanitize(v, max_len=max_len) for v in value]
    if isinstance(value, dict):
        return {str(k): _sanitize(v, max_len=max_len) for k, v in value.items()}
    return redact_secrets(str(value))[:max_len]


# ---------------------------------------------------------------------------
# Capped, timeout-bounded subprocess (no shell; scrubbed env; temp cwd)
# ---------------------------------------------------------------------------

class _CappedResult:
    __slots__ = ("returncode", "stdout", "stderr", "stdout_truncated",
                 "stderr_truncated", "timed_out")

    def __init__(self, returncode: int | None, stdout: bytes, stderr: bytes,
                 stdout_truncated: bool, stderr_truncated: bool,
                 timed_out: bool) -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        self.stdout_truncated = stdout_truncated
        self.stderr_truncated = stderr_truncated
        self.timed_out = timed_out


def _kill_tree(proc: subprocess.Popen[bytes]) -> None:
    """Best-effort kill of the child AND its descendants. No shell.

    On POSIX we kill the child's own process group (start_new_session=True).
    On Windows, killing only `cmd.exe` would orphan a grandchild (e.g. a
    `.cmd` shim launching `node`/`python`); `taskkill /F /T` kills the tree.
    `taskkill.exe` is invoked as a separate executable, NOT via a shell, and
    is never used to run any scanner or scanned content.
    """
    pid = proc.pid
    if os.name == "nt":
        try:
            subprocess.run(  # noqa: S603 - fixed housekeeping args, no shell
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=10, check=False,
            )
        except Exception:
            pass
    elif os.name == "posix":
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def _popen_kwargs(env: dict[str, str], cwd: str) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "shell": False,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "cwd": cwd,
        "env": env,
        "bufsize": 0,
        "close_fds": True,
    }
    if os.name == "posix":
        kwargs["start_new_session"] = True  # own process group for killpg
    return kwargs


def _run_capped(argv: Sequence[str], *, timeout: float,
                env: dict[str, str], cwd: str,
                max_stdout_bytes: int = MAX_STDOUT_BYTES,
                max_stderr_bytes: int = MAX_STDERR_BYTES) -> _CappedResult:
    """Run ``argv`` with no shell, capped output, timeout, kill-on-expiry.

    Never raises for child-side problems; returns an honest result. ``argv``
    must already be a fully-formed allowlisted list.
    """
    argv = [str(a) for a in argv]
    stdout_buf = bytearray()
    stderr_buf = bytearray()
    stdout_trunc = [False]
    stderr_trunc = [False]

    def _reader(stream: Any, buf: bytearray, cap: int, flag: list[bool]) -> None:
        try:
            while True:
                chunk = stream.read(65536)
                if not chunk:
                    break
                if len(buf) < cap:
                    room = cap - len(buf)
                    buf.extend(chunk[:room])
                    if len(chunk) > room:
                        flag[0] = True
                else:
                    flag[0] = True  # discard excess; child keeps running
        except Exception:
            return

    proc = subprocess.Popen(argv, **_popen_kwargs(env=env, cwd=cwd))  # noqa: S603
    threads = [
        threading.Thread(target=_reader,
                         args=(proc.stdout, stdout_buf, max_stdout_bytes, stdout_trunc),
                         daemon=True),
        threading.Thread(target=_reader,
                         args=(proc.stderr, stderr_buf, max_stderr_bytes, stderr_trunc),
                         daemon=True),
    ]
    for t in threads:
        t.start()

    timed_out = False
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_tree(proc)
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
    finally:
        # Do NOT close streams in this thread (would block on reader locks);
        # daemon readers exit on EOF once the child is gone.
        for t in threads:
            t.join(timeout=2)

    return _CappedResult(
        returncode=proc.returncode,
        stdout=bytes(stdout_buf),
        stderr=bytes(stderr_buf),
        stdout_truncated=stdout_trunc[0],
        stderr_truncated=stderr_trunc[0],
        timed_out=timed_out,
    )


# ---------------------------------------------------------------------------
# Binary resolution: ONLY KEEL_AGENTSHIELD_BIN or shutil.which("agentshield").
# Never install, never npx, never download, never probe npm.
# ---------------------------------------------------------------------------

def _resolve_binary() -> tuple[str | None, str]:
    explicit = os.environ.get(KEEL_AGENTSHIELD_BIN)
    if explicit is not None and explicit.strip():
        raw = explicit.strip()
        found = shutil.which(raw)
        if found is None and os.path.isfile(raw):
            found = raw
        if found is not None and os.access(found, os.X_OK):
            return os.path.abspath(found), f"KEEL_AGENTSHIELD_BIN={raw!r}"
        return None, (
            f"{KEEL_AGENTSHIELD_BIN} is set to {raw!r} but no executable "
            "file was found there; refusing to fall back to PATH or install"
        )
    found = shutil.which(AGENTSHIELD_BINARY)
    if found is not None and os.access(found, os.X_OK):
        return os.path.abspath(found), f"shutil.which({AGENTSHIELD_BINARY!r})"
    return None, (
        f"no reviewed AgentShield binary: set {KEEL_AGENTSHIELD_BIN} to an "
        f"already-installed pinned executable or put {AGENTSHIELD_BINARY!r} "
        "on PATH; nothing is installed or downloaded"
    )


def _query_version(bin_path: str) -> str | None:
    """Best-effort `bin --version`. Never fatal; scrubbed; no shell; capped."""
    try:
        env, _ = scrub_env(os.environ)
        with tempfile.TemporaryDirectory(prefix="keel-agentshield-ver-", ignore_cleanup_errors=True) as tmp:
            res = _run_capped(
                [bin_path, "--version"], timeout=VERSION_TIMEOUT, env=env,
                cwd=tmp, max_stdout_bytes=MAX_VERSION_BYTES,
                max_stderr_bytes=MAX_VERSION_BYTES,
            )
        if res.timed_out or res.returncode not in (0, None):
            return None
        text = res.stdout.decode("utf-8", errors="replace").strip()
        if not text:
            return None
        first = text.splitlines()[0].strip()
        match = re.search(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.\-]+)?", first)
        candidate = match.group(0) if match else first
        candidate = redact_secrets(candidate)
        return candidate[:128] or None
    except Exception:
        return None


def status(*, query_version: bool = True) -> dict[str, Any]:
    """Report whether a reviewed AgentShield binary is available.

    Detects ONLY ``KEEL_AGENTSHIELD_BIN`` or ``shutil.which('agentshield')``.
    Never installs, never downloads, never runs ``npx``. ``version`` is a
    best-effort scrubbed ``bin --version`` probe (``None`` when unknown);
    disable with ``query_version=False`` to perform no subprocess at all.
    Advisory only; not an authorization decision.
    """
    bin_path, reason = _resolve_binary()
    if bin_path is None:
        return {"available": False, "reason": reason, "version": None}
    version = _query_version(bin_path) if query_version else None
    detail = f"agentshield binary found via {reason}"
    if query_version and version is None:
        detail += "; version could not be verified (reported as null)"
    return {"available": True, "reason": detail, "version": version}


# ---------------------------------------------------------------------------
# Finding normalisation
# ---------------------------------------------------------------------------

_SEVERITY_ALIASES = {
    "critical": "critical", "crit": "critical", "fatal": "critical",
    "high": "high", "error": "high", "severe": "high",
    "medium": "medium", "moderate": "medium", "warn": "medium",
    "warning": "medium", "med": "medium",
    "low": "low", "minor": "low",
    "info": "info", "informational": "info", "note": "info", "none": "info",
}
SEVERITIES = ("critical", "high", "medium", "low", "info")


def _normalize_severity(value: Any) -> str:
    if isinstance(value, str):
        return _SEVERITY_ALIASES.get(value.strip().lower(), "info")
    return "info"


def _first(mapping: dict[str, Any], keys: Sequence[str]) -> Any:
    for key in keys:
        if key in mapping and mapping[key] not in (None, ""):
            return mapping[key]
    return None


def _coerce_line(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    if isinstance(value, str):
        match = re.search(r"\d+", value)
        if match:
            try:
                return int(match.group(0))
            except ValueError:
                return None
    return None


def _coerce_str(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value if value.strip() else None
    if isinstance(value, (int, float, bool)):
        return str(value)
    return json.dumps(value, ensure_ascii=False)[:4000]


def _normalize_finding(raw: Any) -> dict[str, Any]:
    """Map one raw scanner finding onto the contract schema. Never trusts it."""
    if not isinstance(raw, dict):
        raw = {"title": _coerce_str(raw) or "unknown finding"}
    loc = raw.get("location") if isinstance(raw.get("location"), dict) else {}

    fid = _first(raw, ("id", "ruleId", "rule", "code", "check", "name"))
    severity = _normalize_severity(_first(raw, ("severity", "level", "risk", "priority")))
    category = _first(raw, ("category", "type", "kind", "module", "ruleset")) or "unknown"
    title = _first(raw, ("title", "name", "message", "summary", "id")) or "unknown finding"
    file_ = _first(raw, ("file", "path", "filePath", "filename", "uri", "target")) \
        or _first(loc, ("file", "path", "filename", "uri"))
    line_raw = _first(raw, ("line", "lineNumber", "startLine", "line_start", "lineNo"))
    if line_raw is None:
        line_raw = _first(loc, ("line", "lineNumber", "startLine"))
    line = _coerce_line(line_raw)
    evidence = _first(raw, ("evidence", "match", "snippet", "context", "excerpt",
                            "secret", "proof", "code", "finding"))
    remediation = _first(raw, ("remediation", "fix", "recommendation", "recommendations",
                               "suggestedFix", "suggestion", "resolution", "mitigation"))
    runtime_conf = _first(raw, ("runtimeConfidence", "runtime_confidence", "confidence"))

    finding = {
        "id": _sanitize(_coerce_str(fid) or "unknown", max_len=256),
        "severity": severity,
        "category": _sanitize(_coerce_str(category) or "unknown", max_len=128),
        "title": _sanitize(_coerce_str(title) or "unknown finding", max_len=500),
        "file": _sanitize(_coerce_str(file_), max_len=1024),
        "line": line,
        "evidence": _sanitize(_coerce_str(evidence), max_len=2000),
        "runtimeConfidence": _sanitize(_coerce_str(runtime_conf), max_len=128),
        "remediation": _sanitize(_coerce_str(remediation), max_len=2000),
    }
    return finding


def _summary_counts(findings: Sequence[dict[str, Any]]) -> dict[str, Any]:
    by_severity = {sev: 0 for sev in SEVERITIES}
    by_category: dict[str, int] = {}
    by_runtime_confidence: dict[str, int] = {}
    for finding in findings:
        by_severity[finding["severity"]] = by_severity.get(finding["severity"], 0) + 1
        cat = finding["category"]
        by_category[cat] = by_category.get(cat, 0) + 1
        rc = finding.get("runtimeConfidence") or "unspecified"
        by_runtime_confidence[rc] = by_runtime_confidence.get(rc, 0) + 1
    return {
        "totalFindings": len(findings),
        **{f"count_{k}": v for k, v in by_severity.items()},
        "critical": by_severity["critical"],
        "high": by_severity["high"],
        "medium": by_severity["medium"],
        "low": by_severity["low"],
        "info": by_severity["info"],
        "bySeverity": by_severity,
        "byCategory": dict(sorted(by_category.items())),
        "byRuntimeConfidence": dict(sorted(by_runtime_confidence.items())),
    }


def _parse_findings(stdout: bytes) -> tuple[list[dict[str, Any]], dict[str, Any] | None, bool]:
    """Extract (findings, upstream_meta, parse_ok) from scanner stdout JSON."""
    text = stdout.decode("utf-8", errors="replace").strip()
    if not text:
        return [], None, False
    doc: Any = None
    try:
        doc = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            try:
                doc = json.loads(text[start:end + 1])
            except json.JSONDecodeError:
                return [], None, False
        else:
            return [], None, False

    raw_findings: list[Any] = []
    upstream_meta: dict[str, Any] | None = None
    if isinstance(doc, list):
        raw_findings = doc
    elif isinstance(doc, dict):
        upstream_meta = {k: doc[k] for k in
                         ("score", "summary", "defenses", "timestamp", "targetPath")
                         if k in doc}
        for key in ("findings", "results", "issues", "vulnerabilities"):
            value = doc.get(key)
            if isinstance(value, list):
                raw_findings = value
                break
    findings = [_normalize_finding(item) for item in raw_findings]
    return findings, upstream_meta, True


# ---------------------------------------------------------------------------
# scan()
# ---------------------------------------------------------------------------

def _normalize_targets(paths: Any) -> list[Path]:
    if paths is None:
        return []
    if isinstance(paths, (str, os.PathLike)):
        seq: list[Any] = [paths]
    elif isinstance(paths, Iterable):
        seq = list(paths)
    else:
        seq = [paths]
    out: list[Path] = []
    for item in seq:
        raw = os.fspath(item)
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        raw = raw.strip()
        if not raw:
            continue
        try:
            target = Path(raw).expanduser().resolve(strict=False)
        except (OSError, RuntimeError):
            target = Path(raw).expanduser().absolute()
        out.append(target)
    return out


def _assert_safe_scan_argv(argv: list[str], bin_path: str, target_str: str) -> None:
    """Hard guardrail: exact allowlisted argv; no forbidden flags; no shell."""
    expected = [bin_path, "scan", "--path", target_str, "--format", "json"]
    if argv != expected:
        raise ValueError(f"unsafe scanner argv: {argv!r}")
    if len(argv) != 6:
        raise ValueError(f"unsafe scanner argv length: {argv!r}")
    for token in argv:
        if token in FORBIDDEN_FLAGS:
            raise ValueError(f"forbidden flag in scanner argv: {token!r}")
    # Never npx / package managers / shells as the scanner binary.
    base = os.path.basename(argv[0]).lower()
    if base in {"npx", "npx.cmd", "npx.exe", "npm", "npm.cmd", "npm.exe",
                "cmd", "cmd.exe", "sh", "bash", "powershell", "pwsh"}:
        raise ValueError(f"forbidden scanner binary: {argv[0]!r}")


def _scan_one(bin_path: str, target: Path, timeout: float,
              scrubbed_env: dict[str, str], removed_env_count: int) -> dict[str, Any]:
    target_str = str(target)
    argv = [bin_path, "scan", "--path", target_str, "--format", "json"]
    _assert_safe_scan_argv(argv, bin_path, target_str)

    with tempfile.TemporaryDirectory(prefix="keel-agentshield-cwd-", ignore_cleanup_errors=True) as workdir:
        try:
            res = _run_capped(argv, timeout=timeout, env=scrubbed_env, cwd=workdir)
        except Exception as exc:  # honest, never a green badge
            return {
                "target": target_str, "scanned": False, "ok": False,
                "argv": argv, "reason": f"scanner invocation failed: {redact_secrets(str(exc))}",
                "findings": [], "exitCode": None, "timedOut": False,
                "outputTruncated": False, "upstream": None,
            }

    findings, upstream_meta, parse_ok = _parse_findings(res.stdout)
    scan_ran = (not res.timed_out) and res.returncode is not None
    # Exit code 2 (critical findings) is NOT an exception / not a crash.
    return {
        "target": target_str,
        "targetExists": target.exists(),
        "targetIsDir": target.is_dir(),
        "scanned": scan_ran,
        "ok": scan_ran and parse_ok,
        "argv": argv,
        "exitCode": res.returncode,
        "criticalExit": res.returncode == 2,
        "timedOut": res.timed_out,
        "outputTruncated": bool(res.stdout_truncated or res.stderr_truncated),
        "stdoutTruncated": res.stdout_truncated,
        "stderrTruncated": res.stderr_truncated,
        "stdoutBytes": len(res.stdout),
        "stderrBytes": len(res.stderr),  # counts only; raw stderr never returned
        "removedEnvCount": removed_env_count,
        "findings": findings,
        "findingsParsed": parse_ok,
        "upstream": _sanitize(upstream_meta),
        "reason": None if (scan_ran and parse_ok) else _reason(res, parse_ok),
    }


def _reason(res: _CappedResult, parse_ok: bool) -> str:
    if res.timed_out:
        return "scanner timed out; child killed; no result (not a green badge)"
    if res.returncode is None:
        return "scanner did not complete (not a green badge)"
    if not parse_ok:
        return "scanner produced no parseable JSON findings (not a green badge)"
    return f"scanner exited with code {res.returncode} (not a green badge)"


def scan(paths: Any, timeout: float = SCAN_TIMEOUT_DEFAULT) -> dict[str, Any]:
    """Scan directories with an external reviewed AgentShield binary. Advisory.

    Exact scanner argv per target: ``[bin, 'scan', '--path', <dir>,
    '--format', 'json']``. No shell; no forbidden flags; scrubbed environment;
    temp cwd; timeout; capped output; scan-write disabled. Exit code 2
    (critical) is not an exception. If no reviewed binary is available, returns
    an honest ``available: False`` advisory, never a green badge.
    """
    bin_path, reason = _resolve_binary()
    targets = _normalize_targets(paths)

    base = {
        "available": bin_path is not None,
        "advisoryOnly": True,
        "authoritative": False,
        "notice": ADVISORY_NOTICE,
        "scanWriteBlocked": True,
        "shell": False,
        "npx": False,
        "timeout": timeout,
        "findings": [],
        "summary": _summary_counts([]),
        "requestedPaths": [str(t) for t in targets],
        "scannedTargets": [],
        "skippedTargets": [],
        "targets": [],
    }

    if bin_path is None:
        base["ok"] = False
        base["reason"] = reason
        return base

    scrubbed_env, removed = scrub_env(os.environ)
    removed_env_count = len(removed)

    results: list[dict[str, Any]] = []
    all_findings: list[dict[str, Any]] = []
    for target in targets:
        try:
            one = _scan_one(bin_path, target, float(timeout), scrubbed_env, removed_env_count)
        except Exception as exc:  # honest advisory; never a green badge; never raise
            one = {
                "target": str(target), "scanned": False, "ok": False,
                "reason": f"scan error: {redact_secrets(str(exc))}",
                "findings": [], "exitCode": None, "timedOut": False,
                "outputTruncated": False,
            }
        results.append(one)
        all_findings.extend(one.get("findings", []))

    scanned = [r for r in results if r.get("scanned")]
    ok = bool(targets) and len(scanned) == len(targets) and all(r.get("ok") for r in results)
    summary = _summary_counts(all_findings)
    summary["targets"] = len(targets)
    summary["scannedTargets"] = len(scanned)
    summary["timedOutTargets"] = sum(1 for r in results if r.get("timedOut"))
    summary["removedEnvCount"] = removed_env_count

    base.update({
        "binary": bin_path,
        "ok": ok,
        "reason": None if ok else "one or more targets not scanned cleanly (not a green badge)",
        "findings": all_findings,
        "summary": summary,
        "scannedTargets": [r["target"] for r in scanned],
        "skippedTargets": [r["target"] for r in results if not r.get("scanned")],
        "targets": results,
        "advisoryOnly": True,
        "authoritative": False,
    })
    return base


# ---------------------------------------------------------------------------
# scan_ecc_assets(): stage allowlisted TEXT ECC assets via keel.ecc public API
# ---------------------------------------------------------------------------

def scan_ecc_assets(timeout: float = SCAN_TIMEOUT_DEFAULT) -> dict[str, Any]:
    """Stage allowlisted TEXT ECC assets to a temp dir and scan them. Advisory.

    Categories (via public :mod:`keel.ecc`): ``skills``, ``commands``,
    ``rules``, ``agents``, ``hooks`` (JSON only), ``contexts``, ``mcp-configs``
    (JSON only). Original bytes are copied; nothing is executed; binaries are
    skipped; ``ecc2`` is skipped. Findings are mapped back to the original ECC
    resource references. Returns ``{available, findings, summary}``.
    """
    from . import ecc  # keel.ecc public API

    available = ecc.ecc_root() is not None
    revision = ecc.UPSTREAM_REVISION
    repository = ecc.UPSTREAM_REPOSITORY

    skipped: list[dict[str, Any]] = []
    staged: list[dict[str, Any]] = []  # resource records
    # staged posix key -> resource
    staged_index: dict[str, dict[str, Any]] = {}

    scan_result: dict[str, Any] | None = None

    with tempfile.TemporaryDirectory(prefix="keel-ecc-stage-", ignore_cleanup_errors=True) as stage_dir:
        stage_root = Path(stage_dir).resolve()

        if not available:
            summary = _summary_counts([])
            summary.update({
                "stagedAssets": 0, "skippedAssets": 0, "skipped": [],
                "categories": {}, "eccInstalled": False,
                "upstreamRevision": revision, "advisoryOnly": True,
            })
            return {"available": False,
                    "reason": "ECC submodule not installed; nothing staged",
                    "findings": [], "summary": summary,
                    "advisoryOnly": True, "authoritative": False,
                    "notice": ADVISORY_NOTICE}

        for category in SCAN_ECC_CATEGORIES:
            try:
                category_root = ecc.category_root(category).resolve()
                assets = ecc.list_assets(category)
            except Exception as exc:
                skipped.append({"category": category, "resource": None,
                                "reason": f"list_assets failed: {redact_secrets(str(exc))}"})
                continue

            for asset in assets:
                relpath = str(asset.get("path", ""))
                asset_id = str(asset.get("id", ""))
                resource_key = f"{category}/{relpath}"
                parts = PurePosixPath(relpath).parts
                if any(part in SKIP_ECC_PARTS for part in parts):
                    skipped.append({"resource": resource_key, "reason": "skipped ecc2/generated part"})
                    continue
                unsafe_path = (
                    not parts
                    or relpath.startswith(("/", "\\"))
                    or ".." in parts
                    or (bool(parts) and ":" in parts[0])
                )
                if unsafe_path:
                    skipped.append({"resource": resource_key, "reason": "unsafe path"})
                    continue
                suffix = PurePosixPath(relpath).suffix.lower()
                if suffix not in SCAN_ECC_STAGE_TEXT_EXTENSIONS:
                    skipped.append({"resource": resource_key, "reason": "non-text extension"})
                    continue
                if category in SCAN_ECC_JSON_ONLY_CATEGORIES and suffix != ".json":
                    skipped.append({"resource": resource_key, "reason": "hooks/mcp-configs JSON only"})
                    continue

                # Validate readability through keel.ecc public API (never executes).
                try:
                    ecc.read_asset(category, relpath if category != "skills" else asset_id)
                except Exception as exc:
                    skipped.append({"resource": resource_key,
                                    "reason": f"read_asset failed: {redact_secrets(str(exc))}"})
                    continue

                src = (category_root / Path(*parts)).resolve()
                try:
                    src.relative_to(category_root)
                except (OSError, ValueError):
                    skipped.append({"resource": resource_key, "reason": "path escapes ECC root"})
                    continue
                try:
                    raw = src.read_bytes()
                except OSError as exc:
                    skipped.append({"resource": resource_key, "reason": f"read failed: {exc}"})
                    continue
                if len(raw) > ecc.MAX_ASSET_BYTES:
                    skipped.append({"resource": resource_key, "reason": "exceeds MAX_ASSET_BYTES"})
                    continue
                if b"\x00" in raw:
                    skipped.append({"resource": resource_key, "reason": "binary (NUL) skipped"})
                    continue
                try:
                    raw.decode("utf-8")  # strict: must be valid UTF-8 text
                except UnicodeDecodeError:
                    skipped.append({"resource": resource_key, "reason": "binary / invalid UTF-8 skipped"})
                    continue

                dest = (stage_root / category / Path(*parts)).resolve()
                try:
                    dest.relative_to(stage_root)
                except (OSError, ValueError):
                    skipped.append({"resource": resource_key, "reason": "staging path escape"})
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)  # copy only; never execute

                staged_rel = dest.relative_to(stage_root).as_posix()
                ecc_root_relative = f"{category}/{PurePosixPath(relpath).as_posix()}"
                resource = {
                    "category": category,
                    "id": asset_id,
                    "path": PurePosixPath(relpath).as_posix(),
                    "sha256": asset.get("sha256"),
                    "name": asset.get("name"),
                    "resource": f"keel.ecc:{category}/{asset_id}",
                    "readAsset": [category, asset_id],
                    "eccRootRelative": ecc_root_relative,
                    "revision": revision,
                    "repository": repository,
                    "stagedRelative": staged_rel,
                }
                staged.append(resource)
                staged_index[staged_rel] = resource

        scan_result = scan([stage_root], timeout=timeout)

    findings = [_remap_finding(f, stage_root, staged_index)
                for f in (scan_result or {}).get("findings", [])]
    # stage_root no longer exists; remapping already applied above.

    scan_available = bool((scan_result or {}).get("available"))
    scanner_ok = bool((scan_result or {}).get("ok"))
    available = available and scan_available

    categories: dict[str, int] = {}
    for rec in staged:
        categories[rec["category"]] = categories.get(rec["category"], 0) + 1

    summary = _summary_counts(findings)
    summary.update({
        "stagedAssets": len(staged),
        "skippedAssets": len(skipped),
        "skipped": _sanitize(skipped),
        "categories": dict(sorted(categories.items())),
        "categoriesStaged": sorted(categories),
        "scanCategories": list(SCAN_ECC_CATEGORIES),
        "eccInstalled": True,
        "upstreamRevision": revision,
        "upstreamRepository": repository,
        "scannerOk": scanner_ok,
        "scannerSummary": (scan_result or {}).get("summary"),
        "advisoryOnly": True,
    })

    return {
        "available": available,
        "reason": None if available else (scan_result or {}).get("reason", "scanner unavailable"),
        "findings": findings,
        "summary": summary,
        "advisoryOnly": True,
        "authoritative": False,
        "notice": ADVISORY_NOTICE,
    }


def _remap_finding(finding: dict[str, Any], stage_root: Path,
                   staged_index: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Rewrite a staged-copy finding back to its original ECC resource."""
    out = dict(finding)
    raw_file = finding.get("file")
    if not raw_file or not isinstance(raw_file, str):
        return out
    staged_rel = _relativize_to_stage(raw_file, stage_root)
    resource = staged_index.get(staged_rel)
    if resource is None:
        return out
    original = resource["eccRootRelative"]
    out["file"] = original
    out["stagedFile"] = staged_rel
    out["resource"] = resource["resource"]
    out["eccResource"] = {
        "category": resource["category"],
        "id": resource["id"],
        "path": resource["path"],
        "sha256": resource["sha256"],
        "eccRootRelative": original,
        "revision": resource["revision"],
        "repository": resource["repository"],
    }
    return out


def _relativize_to_stage(raw_file: str, stage_root: Path) -> str:
    value = raw_file.strip()
    # Normalise separators; strip any staged-root prefix.
    try:
        p = Path(value)
        if p.is_absolute():
            try:
                return p.resolve().relative_to(stage_root).as_posix()
            except (OSError, ValueError):
                pass
    except (OSError, ValueError):
        pass
    norm = value.replace("\\", "/")
    root_posix = stage_root.as_posix().rstrip("/") + "/"
    if norm.startswith(root_posix):
        return norm[len(root_posix):].lstrip("/")
    # fall back to longest matching staged suffix
    return norm.lstrip("./").lstrip("/")

