"""keel.webapp — local web app + PWA bridge for the desktop UI.

Serves the static UI at 127.0.0.1:<port> and exposes a minimal JSON API:

    GET  /                      -> the app (needs ?t=<token>)
    GET  /api/health            -> {"ok": true, "version": "..."}
    GET  /api/providers         -> the provider registry status table
    POST /api/run               -> stream-json NDJSON from a real `keel` run
    GET  /ui/<file>             -> static assets (app shell)
    GET  /api/fs/list?path=     -> list sub-directories of a local folder
    GET  /api/fs/roots          -> drive/filesystem roots (C:\\, /, …)
    GET  /api/workdir           -> {"path": ...} currently chosen folder (or null)
    POST /api/workdir           -> {"path": ...} set the agent's working folder,
                                   or {"path": null} to reset
    POST /api/upload            -> {"name","contentB64"} saves one file to
                                   ~/.keel/uploads/ and returns {"path": ...};
                                   the agent reads it from there with its tools

Security model (honest, machine-local):
- binds 127.0.0.1 only, never an external interface;
- a fresh random token is generated per launch and printed in the URL —
  without it, /api/* returns 403; the token is the only credential;
- non-GET requests whose Origin header is present must match the server
  origin (curl/watchers with no Origin header are allowed, like any CLI);
- /api/fs/list only ever returns *directory names*, never file contents, and
  it is token-gated like everything else — it serves the local folder
  picker. It does not sandbox: you can navigate anywhere your user can,
  by design, because you are the user;
- /api/workdir only stores a path in memory for this server process;
  nothing is written to disk.
- no state is written outside ~/.keel (transcripts are keel's own files).

/api/run passes the user's prompt to `keel -p ... --output-format stream-json`
and streams its stdout lines to the browser, newline-delimited. When a
working folder is set (see /api/workdir), the run is spawned with that
folder as its cwd, so the agent's tools (read_file / glob / grep / run_shell)
operate on it.
"""

from __future__ import annotations

import json
import os
import secrets
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional
import base64
import re

from . import __version__
from .fleet import routes as _fleet_routes
from .providers import registry as provider_registry
from . import settings_store as _settings_store

# In source, keel/webapp.py sits two levels below the repo root; in a
# PyInstaller one-file bundle it sits directly under sys._MEIPASS, one level
# shallower. Resolve the bundle root explicitly so the packaged sidecar serves
# the same canonical UI that is tested from source.
if getattr(sys, "frozen", False):
    _BUNDLE_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
else:
    _BUNDLE_ROOT = Path(__file__).resolve().parents[2]

UI_DIR = Path(os.environ.get("KEEL_UI_DIR") or _BUNDLE_ROOT / "desktop" / "ui")
PWA_DIR = _BUNDLE_ROOT / "desktop"

DEFAULT_PORT = 8739
_STATIC_CSP = ("default-src 'none'; script-src 'self'; "
               "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
               "connect-src 'self'; font-src 'self' data:; "
               "object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
_TOKEN = os.environ.get("KEEL_TOKEN") or secrets.token_urlsafe(24)
_LOCK = threading.Lock()
_CURRENT_RUN: dict = {}
_WORKDIR: Optional[str] = None
_SHUTDOWN = threading.Event()
_SHUTDOWN_DONE = threading.Event()
_SERVER: Optional[ThreadingHTTPServer] = None
_HTTP_THREAD: Optional[threading.Thread] = None
_WORKER: Optional[threading.Thread] = None
_WORKER_INTERVAL_S = 20.0


def _state_root() -> Path:
    """The one authoritative state root, shared with the CLI."""
    from .settings import default_state_root

    return default_state_root()


def _shutdown_signals() -> list[int]:
    """Signals that request a graceful stop (SIGTERM where supported)."""
    found = []
    for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        value = getattr(signal, name, None)
        if isinstance(value, int) and value not in found:
            found.append(value)
    return found


def _record_lifecycle(action: str, **detail) -> None:
    """Append a durable, fsynced audit event; never fail a lifecycle step."""
    try:
        from .backend_observability import record_audit_event

        record_audit_event(action, actor="webapp", outcome="success",
                           state_root=_state_root(), detail=detail)
    except Exception:
        pass


def _readiness_dependencies() -> dict:
    """Real DB / event-log / worker probes used by the readiness endpoints."""
    from . import backend_observability as obs

    def database() -> bool:
        root = _state_root()
        db = root / "fleet.db"
        if not db.is_file():
            return root.is_dir() and os.access(root, os.W_OK)
        try:
            import sqlite3

            conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
            try:
                return conn.execute("PRAGMA quick_check").fetchone()[0] == "ok"
            finally:
                conn.close()
        except Exception:
            return False

    def events() -> bool:
        return bool(obs.verify_chain(_state_root()).ok)

    def workers() -> bool:
        if _SHUTDOWN.is_set():
            return False
        if threading.active_count() < 1:
            return False
        if _WORKER is not None and not _WORKER.is_alive():
            return False
        return True

    def providers() -> bool:
        """Exercise the provider registry/adapters without keys or network.

        A configured API key is NOT required for readiness: a fresh install is
        still operationally ready. What matters is that the provider subsystem
        can be imported, enumerated and used to construct an adapter.
        """
        from .providers import registry

        rows = registry.list_providers()
        if not rows:
            return False
        registry.build_adapter(rows[0]["name"], api_key="readiness-probe-placeholder")
        return True

    return {"database": database, "events": events, "workers": workers,
            "providers": providers}


def _health_payload() -> dict:
    """Liveness plus real readiness, with no paths or raw error text."""
    from . import backend_observability as obs

    check = obs.health_check(
        _state_root(), dependencies=_readiness_dependencies())
    deps = check["readiness"]["dependencies"]["dependencies"]
    return {
        "ok": bool(check["running"]),
        "ready": bool(check["ready"]),
        "status": check["status"],
        "initialized": bool(check["initialized"]),
        "chain_status": check["readiness"]["chain_status"],
        "dependencies": {
            name: entry["status"] for name, entry in deps.items()},
        "correlation_id": check["readiness"]["correlation_id"],
    }


def prepare_runtime() -> Path:
    """Bind the web runtime to the authoritative state root (idempotent).

    The Fleet DB, audit log and settings all live under the same root as the
    CLI.  Workers are owned here, not by an unstoppable module-level daemon,
    so shutdown can drain them before the DB is closed.
    """
    global _WORKER, _HTTP_THREAD
    _SHUTDOWN.clear()
    _SHUTDOWN_DONE.clear()
    _HTTP_THREAD = None
    root = _state_root()
    root.mkdir(parents=True, exist_ok=True)
    _fleet_routes.reset_store_for_tests(root / "fleet.db")
    if _WORKER is None or not _WORKER.is_alive():
        from .fleet import scheduler

        def _worker_loop() -> None:
            while not _SHUTDOWN.wait(_WORKER_INTERVAL_S):
                try:
                    scheduler.tick(_fleet_routes.store())
                except Exception:
                    pass

        _WORKER = threading.Thread(target=_worker_loop,
                                   name="keel-fleet-worker", daemon=True)
        _WORKER.start()
    _record_lifecycle("runtime_start", pid=os.getpid())
    return root


def shutdown_runtime(server=None) -> dict:
    """Gracefully stop HTTP, workers, DB and events. Safe to call twice."""
    global _SERVER, _WORKER, _HTTP_THREAD
    if _SHUTDOWN_DONE.is_set():
        return {"already_shutdown": True}
    _SHUTDOWN.set()
    report: dict = {"signalled": True}
    try:
        if server is not None and _HTTP_THREAD is not None \
                and _HTTP_THREAD.is_alive():
            server.shutdown()
        if _WORKER is not None and _WORKER.is_alive():
            _WORKER.join(timeout=2.0)
        report["worker_stopped"] = _WORKER is None or not _WORKER.is_alive()

        from .fleet import turn_core

        report["cancelled_turns"] = turn_core.cancel_all_turns()
        from .runner import cleanup_background_processes

        report["killed_processes"] = cleanup_background_processes()

        store = _fleet_routes._store
        if store is not None:
            store.close()
            _fleet_routes._store = None
        report["db_closed"] = True
    except Exception:
        report["worker_stopped"] = report.get("worker_stopped", False)
        report["db_closed"] = False
    finally:
        # record_audit_event fsyncs: this is the durable event flush.
        _record_lifecycle("runtime_shutdown", **report)
        report["events_flushed"] = True
        _SERVER = None
        _WORKER = None
        _HTTP_THREAD = None
        _SHUTDOWN_DONE.set()
    return report

_FS_LIST_CAP = 400
_UPLOAD_MAX_BYTES = 24 * 1024 * 1024  # 24 MB per file, kept in memory while decoding
_UPLOAD_SAFE = re.compile(r"[^A-Za-z0-9._-]+")

# JSON bodies are attacker-controlled.  ``json.loads`` accepts NaN/Infinity by
# default and ``json.dumps`` then writes them back as invalid JSON (strict
# clients cannot parse the response, and the values can be persisted).  Reject
# those constants at the boundary instead of trying to clean up downstream.
def _reject_non_finite(value: str):
    raise ValueError(f"non-finite JSON constant {value!r} is not allowed")


# Status hints for workflow codes that can be raised as typed exceptions
# *before* a workflow result object exists (e.g. a stale lock file).  The
# canonical table in api_contracts covers capability error codes; the workflow
# vocabulary is wider, so keep it here rather than guessing with a 500.
_WORKFLOW_ERROR_STATUS: dict[str, int] = {
    "operation_denied": 403, "csrf_denied": 403, "permission_denied": 403,
    "revoked": 403, "missing_token": 403, "invalid_token": 403,
    "bad_params": 400, "bad_state_root": 400, "bad_ttl": 400,
    "bad_manifest": 400, "manifest_invalid": 400, "unknown_action": 400,
    "path_escape": 400, "bound_exceeded": 400, "replay_denied": 400,
    "unknown_request": 400, "missing_request_id": 400, "bad_project": 400,
    "bad_rules": 400, "no_allowed_tools": 400, "lock_timeout": 400,
    "unknown_workflow": 404, "not_found": 404,
}


def _workflow_http_status(code: str, hinted=None) -> HTTPStatus:
    """Map a workflow code (and its backend hint) to a real HTTP status."""
    from .api_contracts import http_status_for_code

    if (isinstance(hinted, int) and not isinstance(hinted, bool)
            and 200 <= hinted <= 599):
        return HTTPStatus(hinted)
    status = _WORKFLOW_ERROR_STATUS.get(str(code))
    if status is None:
        status = http_status_for_code(str(code), default=500)
    return HTTPStatus(status)


def _safe_record_audit(state_root: str, entry: dict) -> None:
    """Best-effort audit append: auditing must never break a completed call."""
    try:
        from .capabilities import record_audit
        record_audit(state_root, entry)
    except Exception:
        pass


def _safe_upload_name(name: object) -> str:
    """Reduce an attacker/user-supplied filename to a safe basename (never a path)."""
    raw = str(name or "upload").replace("\\", "/")
    base = Path(raw).name
    base = _UPLOAD_SAFE.sub("_", base).strip("._ ") or "upload"
    return base[:120]


def _fire_config_hook(payload: dict) -> None:
    """Fire ConfigChange hooks. Only section names, never values, are exposed."""
    try:
        from . import settings_store
        from .hooks import fire, parse_hooks

        hooks = parse_hooks(settings_store.load().get("hooks", {}))
        if hooks:
            fire(hooks, "ConfigChange", payload)
    except Exception:
        pass  # hooks are advisory; settings persistence must not fail


def _safe_workspace_path(raw: str) -> Path | None:
    """Resolve a path inside the bound workspace (or CWD) for read endpoints."""
    if not raw:
        return None
    base = Path(_WORKDIR).resolve() if _WORKDIR else Path(os.getcwd()).resolve()
    try:
        target = (base / raw).resolve()
    except OSError:
        return None
    if target != base and base not in target.parents:
        return None
    return target if target.is_file() else None


def _resolve_workspace_path(raw: str) -> Path | None:
    """Resolve a path inside the bound workspace without requiring a file."""
    if not raw:
        return None
    base = Path(_WORKDIR).resolve() if _WORKDIR else Path(os.getcwd()).resolve()
    try:
        target = (base / raw).resolve()
    except OSError:
        return None
    if target != base and base not in target.parents:
        return None
    return target


def _fs_roots() -> list[str]:
    if os.name == "nt":
        roots = []
        for letter in "CDEFGHIJKLMNOPQRSTUVWXYZ":
            root = f"{letter}:\\"
            try:
                if os.path.isdir(root):
                    roots.append(root)
            except OSError:
                continue
        return roots
    return ["/"]


_SKIP_DIRS = frozenset({
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
    "dist", "build", "release", ".pytest_cache", ".mypy_cache",
})


def _fuzzy_match(needle: str, haystack: str) -> bool:
    iterator = iter(haystack.lower())
    return all(char in iterator for char in needle.lower())


def _search_files(query: str, limit: int = 30) -> list[str]:
    root = (Path(_WORKDIR).expanduser() if _WORKDIR
            else Path(os.getcwd())).resolve()
    if not root.is_dir():
        return []
    needle = (query or "").strip()
    direct: list[str] = []
    fuzzy: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames
                       if d not in _SKIP_DIRS and not d.startswith(".")]
        for name in filenames:
            try:
                rel = (Path(dirpath) / name).relative_to(root).as_posix()
            except ValueError:
                continue
            if not needle or needle.lower() in rel.lower():
                direct.append(rel)
            elif _fuzzy_match(needle, rel):
                fuzzy.append(rel)
    return (direct + fuzzy)[:max(1, min(100, limit))]


def _fs_list_payload(raw: str):
    raw = (raw or "").strip()
    if not raw:
        target = Path.home()
    else:
        try:
            target = Path(raw).expanduser()
        except (OSError, RuntimeError, ValueError):
            return HTTPStatus.BAD_REQUEST, {"error": "bad path"}
    try:
        target = target.resolve()
        exists = target.exists()
        directory = target.is_dir()
    except (OSError, RuntimeError, ValueError):
        # e.g. an embedded NUL byte: report a JSON error, never drop the socket
        return HTTPStatus.BAD_REQUEST, {"error": "bad path"}
    if not exists:
        return HTTPStatus.NOT_FOUND, {"error": "not found", "path": str(target)}
    if not directory:
        return HTTPStatus.BAD_REQUEST, {"error": "not a directory", "path": str(target)}
    parent = str(target.parent) if target.parent != target else None
    try:
        children = [p for p in target.iterdir() if p.is_dir()]
    except PermissionError:
        return HTTPStatus.OK, {"ok": True, "path": str(target), "parent": parent,
                               "roots": _fs_roots(), "dirs": [],
                               "warning": "permission denied"}
    except (OSError, ValueError) as exc:
        return HTTPStatus.OK, {"ok": True, "path": str(target), "parent": parent,
                               "roots": _fs_roots(), "dirs": [],
                               "warning": str(exc)}
    children.sort(key=lambda p: p.name.lower())
    dirs = [{"name": p.name} for p in children[:_FS_LIST_CAP]]
    return HTTPStatus.OK, {"ok": True, "path": str(target), "parent": parent,
                           "roots": _fs_roots(), "dirs": dirs,
                           "truncated": len(children) > _FS_LIST_CAP}


def token() -> str:
    return _TOKEN


def rotate_token() -> str:
    """A3.6: revoke every existing client credential by rotating the token."""
    global _TOKEN
    _TOKEN = secrets.token_urlsafe(24)
    return _TOKEN


class _KeelThreadingHTTPServer(ThreadingHTTPServer):
    """Bridge HTTP server with a listen backlog sized for client bursts.

    The stdlib default of 5 drops connections under a 100-client burst;
    128 keeps them queued without changing any handler behaviour.
    """

    request_queue_size = 128
    daemon_threads = True


def make_server(port: int = DEFAULT_PORT) -> ThreadingHTTPServer:
    """Create (but do not start) the bridge server. Port 0 = ephemeral."""
    class Handler(BaseHTTPRequestHandler):
        server_version = f"keel-webapp/{__version__}"

        # ---------------- helpers
        def _send_json(self, obj, status=HTTPStatus.OK, extra_headers=()):
            try:
                body = json.dumps(obj, allow_nan=False).encode("utf-8")
            except (TypeError, ValueError, RecursionError):
                # Never write non-standard JSON (NaN/Infinity) or an empty
                # socket to a client; fail closed with a small, safe envelope.
                obj = {"error": "internal_error", "code": "internal_error"}
                body = b'{"error": "internal_error", "code": "internal_error"}'
                status = HTTPStatus.INTERNAL_SERVER_ERROR
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            for key, value in extra_headers:
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        # ---------------- WebSocket helpers
        def _is_websocket_upgrade(self) -> bool:
            """Check if this is a WebSocket upgrade request."""
            connection = self.headers.get("Connection", "").lower()
            upgrade = self.headers.get("Upgrade", "").lower()
            return "upgrade" in connection and upgrade == "websocket"

        def _handle_websocket_upgrade(self) -> bool:
            """Handle WebSocket upgrade request. Returns True if handled."""
            path = self.path.split("?", 1)[0]

            # Terminal WebSocket: /terminals/{id}
            if path.startswith("/terminals/"):
                term_id = path[len("/terminals/"):]
                if not term_id:
                    self._send_json({"error": "terminal id required"}, HTTPStatus.BAD_REQUEST)
                    return True
                return self._handle_terminal_websocket(term_id)

            return False

        def _handle_terminal_websocket(self, term_id: str) -> bool:
            """Handle terminal WebSocket connection."""
            from . import terminal as _terminal

            terminal = _terminal.get_terminal_manager().get(term_id)
            if not terminal:
                self._send_json({"error": "terminal_not_found"}, HTTPStatus.NOT_FOUND)
                return True

            if terminal.closed:
                self._send_json({"error": "terminal_closed"}, HTTPStatus.GONE)
                return True

            # Verify WebSocket key
            ws_key = self.headers.get("Sec-WebSocket-Key")
            if not ws_key:
                self._send_json({"error": "Sec-WebSocket-Key required"}, HTTPStatus.BAD_REQUEST)
                return True

            import hashlib
            import base64
            accept_key = base64.b64encode(
                hashlib.sha1((ws_key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            ).decode()

            # Send 101 Switching Protocols
            try:
                self.send_response(HTTPStatus.SWITCHING_PROTOCOLS)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", accept_key)
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError, OSError):
                return True

            # Get the raw socket
            sock = self.connection

            # WebSocket frame handling
            return self._websocket_terminal_loop(sock, terminal)

        def _websocket_send_frame(self, sock, data: bytes, opcode: int = 0x2) -> bool:
            """Send a WebSocket frame (binary by default)."""
            try:
                # Frame format: FIN(1) + RSV(3) + OPCODE(4) + MASK(1) + PAYLOAD_LEN(7/16/64) + PAYLOAD
                frame = bytearray()
                frame.append(0x80 | opcode)  # FIN=1, opcode
                length = len(data)
                if length < 126:
                    frame.append(length)  # No mask bit since server->client
                elif length < 65536:
                    frame.append(126)
                    frame.extend(length.to_bytes(2, 'big'))
                else:
                    frame.append(127)
                    frame.extend(length.to_bytes(8, 'big'))
                frame.extend(data)
                sock.sendall(frame)
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                return False

        def _websocket_recv_frame(self, sock) -> tuple[bool, bytes]:
            """Receive a WebSocket frame. Returns (is_binary, data)."""
            try:
                # Read first 2 bytes
                header = sock.recv(2)
                if len(header) < 2:
                    return False, b""

                fin = header[0] & 0x80
                opcode = header[0] & 0x0F
                masked = header[1] & 0x80
                payload_len = header[1] & 0x7F

                # Read extended payload length
                if payload_len == 126:
                    ext = sock.recv(2)
                    if len(ext) < 2:
                        return False, b""
                    payload_len = int.from_bytes(ext, 'big')
                elif payload_len == 127:
                    ext = sock.recv(8)
                    if len(ext) < 8:
                        return False, b""
                    payload_len = int.from_bytes(ext, 'big')

                # Read mask key if masked (client->server should be masked)
                mask_key = b""
                if masked:
                    mask_key = sock.recv(4)
                    if len(mask_key) < 4:
                        return False, b""

                # Read payload
                payload = bytearray()
                remaining = payload_len
                while remaining > 0:
                    chunk = sock.recv(min(remaining, 8192))
                    if not chunk:
                        return False, b""
                    payload.extend(chunk)
                    remaining -= len(chunk)

                # Unmask if needed
                if masked:
                    payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

                # Handle control frames
                if opcode == 0x8:  # Close
                    return False, b"CLOSE"
                elif opcode == 0x9:  # Ping
                    # Send pong
                    self._websocket_send_frame(sock, payload, 0xA)
                    return self._websocket_recv_frame(sock)  # Read next frame
                elif opcode == 0xA:  # Pong
                    return self._websocket_recv_frame(sock)  # Read next frame
                elif opcode == 0x1:  # Text
                    return False, payload
                elif opcode == 0x2:  # Binary
                    return True, payload
                else:
                    # Unknown opcode, continue
                    return self._websocket_recv_frame(sock)

            except (BrokenPipeError, ConnectionResetError, OSError, ConnectionAbortedError):
                return False, b""

        def _websocket_terminal_loop(self, sock, terminal) -> bool:
            """Main WebSocket loop for terminal I/O."""
            import select
            import time

            # Set socket to non-blocking for select
            sock.setblocking(False)

            # Send initial terminal size
            size_msg = json.dumps({
                "type": "size",
                "cols": terminal.size.cols,
                "rows": terminal.size.rows
            }).encode()
            self._websocket_send_frame(sock, size_msg, 0x1)  # Text frame

            try:
                while not terminal.closed:
                    # Check for data from terminal (PTY -> WebSocket)
                    try:
                        output = terminal.output_queue.get_nowait()
                        if output:
                            self._websocket_send_frame(sock, output, 0x2)  # Binary frame
                    except:
                        pass

                    # Check for WebSocket data (WebSocket -> PTY)
                    ready, _, _ = select.select([sock], [], [], 0.05)
                    if ready:
                        is_binary, data = self._websocket_recv_frame(sock)
                        if data == b"CLOSE" or not data:
                            break
                        if is_binary or not is_binary:
                            # Write to terminal
                            terminal.write(data)

                    # Small sleep to prevent busy loop
                    time.sleep(0.01)

            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                terminal.closed = True
                try:
                    self._websocket_send_frame(sock, b"", 0x8)  # Close frame
                except:
                    pass

            return True

        def _origin_ok(self) -> bool:
            origin = self.headers.get("Origin")
            if origin is None:
                return True  # curl / non-browser clients
            host = self.headers.get("Host", "")
            expected = f"http://{host}"
            return origin.rstrip("/") == expected.rstrip("/")

        def _authorized(self) -> bool:
            provided = self.headers.get("X-Keel-Token") or self.path_token()
            if not provided:
                cookies = self.headers.get("Cookie", "")
                for part in cookies.split(";"):
                    part = part.strip()
                    if part.startswith("keel_token="):
                        provided = part[len("keel_token="):]
                        break
            if not provided:
                return False
            try:
                # compare_digest(str, str) raises TypeError for non-ASCII input.
                # Credentials are attacker-controlled: encode to bytes so a
                # hostile token is refused with the normal 403, never a crash.
                return secrets.compare_digest(
                    provided.encode("utf-8"), _TOKEN.encode("utf-8"))
            except (UnicodeError, TypeError, ValueError):
                return False

        def path_token(self) -> Optional[str]:
            if "?t=" in self.path:
                return self.path.split("?t=", 1)[1].split("&", 1)[0]
            if "&t=" in self.path:
                return self.path.split("&t=", 1)[1].split("&", 1)[0]
            return None

        def _refuse(self):
            self._send_json({"error": "refused", "reason": "bad token or origin"},
                            HTTPStatus.FORBIDDEN)

        def _json_body(self, limit: int, *, too_large: str = "body too large"):
            """Read a bounded JSON *object* body; None means an error was sent.

            Invalid or negative Content-Length values used to raise ValueError
            or block forever on rfile.read(-1); a JSON array used to crash the
            route on ``.get``. All three now produce a normal JSON 4xx.
            """
            raw_length = self.headers.get("Content-Length", "0") or "0"
            try:
                length = int(raw_length)
            except (TypeError, ValueError):
                self._send_json({"error": "invalid Content-Length"},
                                HTTPStatus.BAD_REQUEST)
                return None
            if length < 0:
                self._send_json({"error": "invalid Content-Length"},
                                HTTPStatus.BAD_REQUEST)
                return None
            if length > limit:
                # Drain (a bounded amount of) the oversized body before answering.
                # Responding while the client is still writing can reset the connection.
                try:
                    remaining = length
                    while remaining > 0:
                        chunk = self.rfile.read(min(remaining, 65536))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                except (OSError, ValueError):
                    pass
                self._send_json({"error": too_large},
                                HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return None
            try:
                raw = self.rfile.read(length) if length else b"{}"
            except (OSError, ValueError):
                self._send_json({"error": "cannot read body"},
                                HTTPStatus.BAD_REQUEST)
                return None
            try:
                request = json.loads(raw or b"{}",
                                     parse_constant=_reject_non_finite)
            except (ValueError, RecursionError):
                # JSONDecodeError/UnicodeDecodeError are ValueError subclasses;
                # deeply nested input raises RecursionError instead.  Both are
                # client errors, not a reason to drop the socket.
                self._send_json({"error": "invalid json"},
                                HTTPStatus.BAD_REQUEST)
                return None
            if not isinstance(request, dict):
                self._send_json({"error": "body must be an object"},
                                HTTPStatus.BAD_REQUEST)
                return None
            return request

        # ---------------- static UI
        def do_GET(self):
            # Check for WebSocket upgrade first
            if self._is_websocket_upgrade():
                self._handle_websocket_upgrade()
                return

            if _fleet_routes.dispatch_get(self,
                                          _authorized=self._authorized,
                                          _origin_ok=self._origin_ok,
                                          _token=_TOKEN):
                return
            path = self.path.split("?", 1)[0]
            # ---------------- Keel v2 compat surface
            if path.startswith("/api/v2/sessions"):
                from . import compat
                parts = path.split("/", 4)
                sid = parts[4] if len(parts) > 4 else ""
                return self._v2_sessions(path, sid, compat)
            if path in ("/", ""):
                if not self._authorized():
                    self._refuse()
                    return
                # the desktop app shows the app UI at /, not the marketing
                # landing page; dev trees without app.html keep serving index.html
                ui_page = UI_DIR / "app.html"
                if not ui_page.is_file():
                    ui_page = UI_DIR / "index.html"
                self._serve_file(ui_page,
                                 extra_headers=(("Set-Cookie",
                                                 f"keel_token={_TOKEN}; HttpOnly; "
                                                 f"SameSite=Strict; Path=/"),))
                return
            if path in ("/app", "/app.html"):
                if not self._authorized():
                    self._refuse()
                    return
                page = UI_DIR / "app.html"
                if not page.is_file():
                    page = UI_DIR / "index.html"
                self._serve_file(page,
                                 extra_headers=(("Set-Cookie",
                                                 f"keel_token={_TOKEN}; HttpOnly; "
                                                 f"SameSite=Strict; Path=/"),))
                return
            if path.startswith("/ui/"):
                name = path[len("/ui/"):]
                candidate = (UI_DIR / name).resolve()
                if candidate.is_file() and candidate.is_relative_to(UI_DIR.resolve()):
                    self._serve_file(candidate)
                    return
                nested = (UI_DIR / "ui" / name).resolve()
                if nested.is_file() and nested.is_relative_to(UI_DIR.resolve()):
                    self._serve_file(nested)
                    return
                self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)
                return
            if path == "/manifest.webmanifest":
                self._serve_file(PWA_DIR / "manifest.webmanifest",
                                 content_type="application/manifest+json")
                return
            if path == "/sw.js":
                self._serve_file(PWA_DIR / "sw.js",
                                 content_type="application/javascript")
                return
            if path in ("/health", "/api/health"):
                if not self._authorized():
                    self._refuse()
                    return
                doc = {"ok": True, "version": __version__}
                try:
                    doc.update(_health_payload())
                except Exception:
                    # Liveness is still true, but readiness must never be
                    # claimed when the probe itself could not complete.
                    doc.update({"ready": False, "status": "running",
                                "dependencies": {}})
                self._send_json(doc)
                return
            if path == "/api/ready":
                if not self._authorized():
                    self._refuse()
                    return
                try:
                    doc = _health_payload()
                except Exception:
                    doc = {"ready": False, "status": "running"}
                status = (HTTPStatus.OK if doc["ready"]
                          else HTTPStatus.SERVICE_UNAVAILABLE)
                self._send_json({"ready": doc["ready"],
                                 "status": doc["status"]}, status)
                return
            if path == "/api/providers":
                if not self._authorized():
                    self._refuse()
                    return
                self._send_json({"providers": provider_registry.list_providers()})
                return
            if path == "/api/model-catalog":
                if not self._authorized():
                    self._refuse()
                    return
                from .provider_catalog import catalog_info, load_catalog

                doc = load_catalog()
                info = catalog_info()
                providers = [
                    {key: value for key, value in entry.items()
                     if key != "models"} | {
                        "model_count": len(entry.get("models", []))}
                    for name, entry in sorted(doc["providers"].items())
                ]
                self._send_json({
                    "version": info.version,
                    "provider_count": info.provider_count,
                    "model_count": info.model_count,
                    "source": {
                        "name": info.source_name,
                        "url": info.source_url,
                        "license": info.license,
                    },
                    "notice": info.notice,
                    "providers": providers,
                })
                return
            if path.startswith("/api/model-catalog/"):
                if not self._authorized():
                    self._refuse()
                    return
                from .provider_catalog import model_ids

                provider = urllib.parse.unquote(path[len("/api/model-catalog/"):])
                try:
                    models = model_ids(provider)
                except ValueError as exc:
                    self._send_json({"error": str(exc)},
                                    HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"provider": provider, "models": models})
                return
            if path == "/api/settings/schema":
                if not self._authorized():
                    self._refuse()
                    return
                from .config_schema import load_schema

                self._send_json(load_schema())
                return
            if path == "/api/models/resolve":
                if not self._authorized():
                    self._refuse()
                    return
                query = urllib.parse.urlparse(self.path).query
                ref = (urllib.parse.parse_qs(query).get("ref") or [""])[0]
                try:
                    from .providers.base import ProviderError
                    from .providers.registry import resolve_provider_model

                    self._send_json(resolve_provider_model(ref))
                except (ProviderError, ValueError) as exc:
                    self._send_json({"error": str(exc)},
                                    HTTPStatus.BAD_REQUEST)
                return
            if path in ("/api/docx/read", "/api/xlsx/read"):
                if not self._authorized():
                    self._refuse()
                    return
                params = urllib.parse.parse_qs(
                    urllib.parse.urlparse(self.path).query)
                name = (params.get("path") or [""])[0]
                target = _safe_workspace_path(name)
                if target is None:
                    self._send_json({"error": "path outside workspace"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                try:
                    from .documents import read_docx, read_xlsx
                    self._send_json({
                        "path": str(target),
                        "content": (read_docx(target) if path == "/api/docx/read"
                                    else read_xlsx(target)),
                    })
                except (OSError, ValueError, KeyError) as exc:
                    self._send_json({"error": str(exc)[:300]},
                                    HTTPStatus.BAD_REQUEST)
                return
            if path == "/api/fs/roots":
                if not self._authorized():
                    self._refuse()
                    return
                self._send_json({"roots": _fs_roots()})
                return
            if path == "/api/fs/list":
                if not self._authorized():
                    self._refuse()
                    return
                query = urllib.parse.urlparse(self.path).query
                params = urllib.parse.parse_qs(query)
                raw_path = (params.get("path") or [""])[0]
                status, payload = _fs_list_payload(raw_path)
                self._send_json(payload, status)
                return
            if path == "/api/capabilities":
                if not self._authorized():
                    self._refuse()
                    return
                from . import capability_registry  # noqa: F401 - registers all
                from .backend_hub import sync_capability_schemas
                from .capabilities import list_capabilities

                sync_capability_schemas()
                query = urllib.parse.parse_qs(
                    urllib.parse.urlparse(self.path).query)
                surface = (query.get("surface") or [None])[0]
                self._send_json({"capabilities": list_capabilities(
                    surface=surface)})
                return
            if path == "/capabilities":
                if not self._authorized():
                    self._refuse()
                    return
                from . import capability_registry  # noqa: F401 - registers all
                from .backend_hub import sync_capability_schemas
                from .capabilities import list_capabilities

                sync_capability_schemas()
                # Return capabilities grouped by surface (feature flags per surface)
                all_caps = list_capabilities()
                by_surface: dict[str, list[dict]] = {}
                for cap in all_caps:
                    surface = cap.get("surface", "core")
                    by_surface.setdefault(surface, []).append(cap)
                self._send_json({"surfaces": by_surface})
                return
            if path == "/api/profiles":
                if not self._authorized():
                    self._refuse()
                    return
                from .agent_profiles import AgentProfiles

                state = str(_state_root())
                manager = AgentProfiles(state)
                self._send_json({"profiles": manager.list(),
                                 "active": manager.active()})
                return
            if path == "/api/gateway":
                if not self._authorized():
                    self._refuse()
                    return
                from .gateway import gateway
                self._send_json(gateway().status())
                return
            if path == "/api/surfaces":
                if not self._authorized():
                    self._refuse()
                    return
                from . import surfaces as surfaces_mod
                self._send_json({"surfaces": surfaces_mod.list_surfaces()})
                return
            if path == "/api/files/search":
                if not self._authorized():
                    self._refuse()
                    return
                params = urllib.parse.parse_qs(
                    urllib.parse.urlparse(self.path).query)
                query = (params.get("query") or [""])[0]
                try:
                    limit = int((params.get("limit") or ["30"])[0])
                except ValueError:
                    limit = 30
                self._send_json({"files": _search_files(query, limit)})
                return
            if path == "/api/workdir":
                if not self._authorized():
                    self._refuse()
                    return
                self._send_json({"path": _WORKDIR})
                return
            if path == "/api/settings":
                if not self._authorized():
                    self._refuse()
                    return
                from . import settings_store
                self._send_json(settings_store.public_view())
                return
            if path == "/api/settings/export":
                if not self._authorized():
                    self._refuse()
                    return
                from . import settings_store
                self._send_json(settings_store.export_view())
                return
            if path == "/api/egress/log":
                if not self._authorized():
                    self._refuse()
                    return
                from . import egress
                allowlist = egress.load_allowlist()
                self._send_json({
                    "allowlist": allowlist,
                    "enabled": bool(allowlist),
                    "note": "Empty allowlist means egress is unrestricted"
                })
                return
            if path == "/api/diagnostics":
                if not self._authorized():
                    self._refuse()
                    return
                from . import backend_observability
                state_root = _state_root()
                try:
                    report = backend_observability.diagnostic_report(state_root)
                except Exception as exc:
                    self._send_json({"error": f"diagnostics failed: {exc}"},
                                    HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                self._send_json(report)
                return
            if path == "/api/permissions/mode":
                if not self._authorized():
                    self._refuse()
                    return
                from . import settings_store
                doc = settings_store.load()
                mode = doc.get("permissionMode", "default")
                self._send_json({"mode": mode})
                return
            if path == "/api/permissions/rules":
                if not self._authorized():
                    self._refuse()
                    return
                from . import settings_store
                doc = settings_store.load()
                perms = doc.get("permissions", {})
                self._send_json({
                    "allow": perms.get("allow", []),
                    "ask": perms.get("ask", []),
                    "deny": perms.get("deny", []),
                })
                return
            self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)

        def _handle_session_get(self, path: str) -> bool:
            """Handle GET /api/sessions/{id}/events (SSE with Last-Event-ID resume)."""
            if not self._authorized():
                self._refuse()
                return True
            parts = path.split("/")
            if len(parts) < 5 or parts[3] != "sessions":
                return False
            session_id = parts[4]
            if len(parts) > 5 and parts[5] == "events":
                return self._stream_session_events(session_id)
            return False

        def _stream_session_events(self, session_id: str) -> bool:
            """Stream events for a session via SSE with Last-Event-ID resume."""
            from .fleet import routes as _fleet_routes
            from .compat import _bot_or_raise, SessionNotFound

            try:
                _bot_or_raise(session_id)
            except SessionNotFound:
                self._send_json({"error": "session not found"}, HTTPStatus.NOT_FOUND)
                return True

            # Parse Last-Event-ID header for resume
            last_event_id = self.headers.get("Last-Event-ID", "0")
            try:
                cursor = max(0, int(last_event_id))
            except ValueError:
                cursor = 0

            store = _fleet_routes.store()
            q = store.subscribe()
            try:
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                store.unsubscribe(q)
                return True

            try:
                # Replay historical rows from cursor
                from .compat import live_event_to_v2
                rows = store.list_rows(session_id, cursor, 10_000)
                last_seq = cursor
                for row in rows:
                    mapped = live_event_to_v2({
                        "type": "row",
                        "seq": row["seq"],
                        "bot_id": row["bot_id"],
                        "kind": row["kind"],
                        "body": row["body"],
                        "created_at": row["created_at"],
                    })
                    if mapped is not None:
                        if mapped.get("seq") is not None:
                            last_seq = max(last_seq, mapped["seq"])
                        self._sse_write(mapped)

                # Stream live events
                while True:
                    event = store.poll_subscribed(q, timeout=15)
                    if event is None:
                        self._sse_raw(b": ping\n\n")
                        continue
                    if event.get("bot_id") != session_id:
                        continue
                    if event.get("type") == "row":
                        seq = event.get("seq") or 0
                        if seq <= last_seq:
                            continue  # already replayed
                        last_seq = seq
                    mapped = live_event_to_v2(event)
                    if mapped is None:
                        continue
                    self._sse_write(mapped)
            except (BrokenPipeError, ConnectionResetError,
                    ConnectionAbortedError, ValueError, OSError, ConnectionError):
                pass
            finally:
                store.unsubscribe(q)
            return True

        def do_POST(self):
            global _WORKDIR
            if _fleet_routes.dispatch_post(self,
                                           _authorized=self._authorized,
                                           _origin_ok=self._origin_ok):
                return
            if not self._origin_ok() or not self._authorized():
                self._refuse()
                return
            path = self.path.split("?", 1)[0]
            if path == "/api/capabilities/invoke":
                request = self._json_body(2_000_000)
                if request is None:
                    return
                from . import capability_registry  # noqa: F401
                from .capabilities import (
                    CapabilityError, invoke,
                    permission_tiers_for_confirmation,
                )

                cap_id = str(request.get("id", ""))
                from .capabilities import get as get_capability

                state_root = str(_state_root())
                cap = get_capability(cap_id)
                needs_confirm = bool(
                    cap and (cap.permission in ("write", "execute")
                             or cap.mutates))
                if cap is not None and not needs_confirm:
                    # A saved `prompt` policy can require consent even for a
                    # read-tier capability carrying a command or URL.  TUI
                    # pre-flights this assessment; the HTTP surface must not
                    # silently execute it without the same confirmation.
                    try:
                        from .policy_enforcement import enforce as _enforce
                        assessment = _enforce(
                            cap_id, request.get("params", {}),
                            state_root=state_root, interactive=True,
                            confirmed=False)
                        needs_confirm = bool(
                            assessment is not None and
                            assessment.decision == "ask")
                    except (OSError, ValueError):
                        # Leave the failure to invoke(), which reports a clean
                        # `policy_error`; a corrupt policy must never run a
                        # handler, and must not be masked as a confirm prompt.
                        pass
                # Mutating capabilities need an explicit, real boolean confirm.
                # Truthy values such as "false" or 1 must not satisfy the gate.
                if needs_confirm and request.get("confirm") is not True:
                    self._send_json({
                        "error": "confirmation_required",
                        "capability": cap_id,
                        "permission": cap.permission if cap else None},
                        HTTPStatus.CONFLICT)
                    return
                try:
                    # Derive tiers from the authenticated caller's confirm
                    # decision instead of relying on the hub's permissive
                    # default: submit a real session permission set.
                    confirmed = request.get("confirm") is True
                    allowed_tiers = permission_tiers_for_confirmation(confirmed)
                    result = invoke(
                        cap_id, request.get("params", {}),
                        allowed_permissions=allowed_tiers,
                        context={"state_root": state_root,
                                 "cwd": _WORKDIR or os.getcwd(),
                                 "confirm": confirmed,
                                 "interactive": True})
                except CapabilityError as exc:
                    _safe_record_audit(state_root, {
                        "capability": cap_id, "ok": False, "code": exc.code,
                        "surface": "web"})
                    # Canonical status mapping: policy/permission denial -> 403,
                    # not_found -> 404, handler_error -> 500, bad_params -> 400.
                    from .api_contracts import http_status_for_code
                    status = http_status_for_code(exc.code)
                    self._send_json(
                        {"error": str(exc), "code": exc.code},
                        HTTPStatus(status))
                    return
                except (OSError, ValueError) as exc:
                    # A corrupt saved policy fails before any capability handler
                    # runs.  The CLI reports this as `policy_error`; the HTTP
                    # surface must not drop the socket or skip the audit log.
                    _safe_record_audit(state_root, {
                        "capability": cap_id, "ok": False,
                        "code": "policy_error", "surface": "web"})
                    self._send_json({
                        "error": f"policy_error: {type(exc).__name__}: {exc}"[:300],
                        "code": "policy_error"}, HTTPStatus.BAD_REQUEST)
                    return
                except Exception as exc:
                    _safe_record_audit(state_root, {
                        "capability": cap_id, "ok": False,
                        "code": "internal_error", "surface": "web"})
                    self._send_json({
                        "error": f"internal_error: {type(exc).__name__}"[:300],
                        "code": "internal_error"},
                        HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                _safe_record_audit(state_root, {
                    "capability": cap_id, "ok": True, "surface": "web"})
                self._send_json(result)
                return
            # ---------------- Real backend product workflows
            # Same token/origin gate as every other POST (checked above) plus
            # the same strict boolean confirm requirement as capability invoke.
            if path.startswith("/api/backend-workflows/"):
                name = path[len("/api/backend-workflows/"):].strip("/")
                request = self._json_body(256_000, too_large="params too large")
                if request is None:
                    return
                # Audit in the same root the workflow will use, even when the
                # request is refused before a workflow result exists.
                workflow_state_root = os.environ.get(
                    "KEEL_STATE_DIR", str(Path.home() / ".keel"))
                try:
                    from .backend_workflows import _state_root as _wf_state_root
                    hint = request.get("params")
                    workflow_state_root = str(_wf_state_root(
                        hint if isinstance(hint, dict) else {}))
                except Exception:
                    pass
                if request.get("confirm") is not True:
                    _safe_record_audit(workflow_state_root, {
                        "capability": "backend.workflow", "workflow": name,
                        "ok": False, "code": "confirmation_required",
                        "error": "workflow requires confirmation",
                        "surface": "web"})
                    self._send_json({
                        "error": "confirmation_required", "workflow": name,
                        "ok": False, "code": "confirmation_required",
                        "result": {}, "steps": [], "persisted": None,
                        "http_status": 409}, HTTPStatus.CONFLICT)
                    return
                from . import backend_workflows as _workflows
                if name not in _workflows.WORKFLOWS:
                    _safe_record_audit(workflow_state_root, {
                        "capability": "backend.workflow", "workflow": name,
                        "ok": False, "code": "unknown_workflow",
                        "error": f"unknown workflow {name!r}", "surface": "web"})
                    self._send_json({
                        "error": "unknown_workflow", "workflow": name,
                        "ok": False, "code": "unknown_workflow",
                        "result": {}, "steps": [], "persisted": None,
                        "http_status": 404}, HTTPStatus.NOT_FOUND)
                    return
                try:
                    result = _workflows.run_workflow(
                        name, request.get("params", {}),
                        confirmed=request.get("confirm") is True)
                except Exception as exc:
                    # Typed workflow failures such as `lock_timeout` can be
                    # raised before a result dict exists (a stale or contended
                    # on-disk lock).  Convert them to the same structured body
                    # as an in-result failure; never drop the HTTP connection.
                    code = getattr(exc, "code", None) or (
                        f"{type(exc).__name__.lower()}_error")
                    status = _workflow_http_status(code)
                    _safe_record_audit(workflow_state_root, {
                        "capability": "backend.workflow", "workflow": name,
                        "ok": False, "code": str(code),
                        "error": str(exc)[:300], "surface": "web"})
                    self._send_json({
                        "workflow": name, "ok": False, "code": str(code),
                        "error": str(exc)[:300], "result": {}, "steps": [],
                        "persisted": None, "http_status": int(status),
                    }, status)
                    return
                if result.get("ok"):
                    status = HTTPStatus.OK
                else:
                    # Workflows declare the accurate denial/status (403 for
                    # policy/permission denials, 400 for bad input) so real
                    # security failures are not reported as server errors.
                    status = _workflow_http_status(
                        str(result.get("code") or ""),
                        result.get("http_status"))
                self._send_json(result, status)
                return
            if path in ("/api/profiles/create", "/api/profiles/activate",
                        "/api/profiles/remove"):
                request = self._json_body(2_000_000)
                if request is None:
                    return
                from .agent_profiles import AgentProfiles

                state = str(_state_root())
                manager = AgentProfiles(state)
                name = str(request.get("name", ""))
                if path.endswith("/create"):
                    profile = manager.create(
                        name, agents=request.get("agents") or None,
                        layout=str(request.get("layout", "split")))
                    self._send_json({"profile": profile})
                elif path.endswith("/activate"):
                    self._send_json({"ok": manager.activate(name)})
                else:
                    self._send_json({"ok": manager.remove(name)})
                return
            if path in ("/api/sessions/import", "/api/sessions/stats"):
                request = self._json_body(2_000_000)
                if request is None:
                    return
                try:
                    result = self._session_action(path, request)
                except Exception as exc:
                    self._send_json({"error": str(exc)[:300]},
                                    HTTPStatus.BAD_REQUEST)
                    return
                self._send_json(result)
                return

            # ---------------- new session endpoints (chat/streaming)
            if path.startswith("/api/sessions/") and path != "/api/sessions/import" and path != "/api/sessions/stats":
                return self._handle_session_endpoint(path)
            if path in ("/api/backups/create", "/api/backups/restore"):
                request = self._json_body(64_000)
                if request is None:
                    return
                try:
                    result = self._backup_action(path, request)
                except Exception as exc:
                    self._send_json({"error": str(exc)[:300]},
                                    HTTPStatus.BAD_REQUEST)
                    return
                self._send_json(result)
                return
            # ---------------- Keel v2 compat surface
            if path.startswith("/api/v2/sessions") or path == "/api/v2/sessions":
                from . import compat
                sid = path[len("/api/v2/sessions"):].strip("/")
                return self._v2_sessions(path, sid, compat)
            if path in ("/api/gateway/start", "/api/gateway/stop"):
                from .gateway import gateway
                service = gateway()
                changed = (service.start() if path.endswith("/start")
                           else service.stop())
                self._send_json({"changed": changed,
                                 "status": service.status()})
                return
            if path == "/api/kill-switch":
                from .fleet import turn_core
                cancelled = turn_core.cancel_all_turns()
                new_token = rotate_token()
                self._send_json({"ok": True, "cancelled": cancelled,
                                 "token": new_token})
                return
            if path.startswith("/api/surfaces/"):
                name = path[len("/api/surfaces/"):].strip("/")
                from . import surfaces as surfaces_mod
                request = self._json_body(16_000)
                if request is None:
                    return
                try:
                    updated = surfaces_mod.update_surface(name, request)
                except KeyError:
                    self._send_json({"error": "unknown surface"},
                                    HTTPStatus.NOT_FOUND)
                    return
                except ValueError as exc:
                    self._send_json({"error": str(exc)},
                                    HTTPStatus.BAD_REQUEST)
                    return
                self._send_json({"surface": updated})
                return
            if path == "/api/settings":
                from . import settings_store
                request = self._json_body(64_000)
                if request is None:
                    return
                doc = settings_store.load()
                changed = False
                if isinstance(request.get("ui"), dict):
                    doc["ui"] = {**settings_store.get_ui(doc), **request["ui"]}
                    changed = True
                cfg = request.get("providerConfig")
                if isinstance(cfg, dict):
                    cur = settings_store.get_provider_config(doc)
                    merged_cfg = dict(cur)
                    if isinstance(cfg.get("preferred"), str):
                        merged_cfg["preferred"] = cfg["preferred"]
                    if isinstance(cfg.get("models"), dict):
                        merged_cfg["models"] = {**cur.get("models", {}),
                                                **cfg["models"]}
                    doc["providerConfig"] = merged_cfg
                    changed = True
                if not changed:
                    self._send_json({"error": "nothing to change"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                settings_store.save(doc)
                _fire_config_hook({
                    "source": "webapp",
                    "changed_sections": sorted(request.keys()),
                })
                self._send_json({"ok": True, **settings_store.public_view(doc)})
                return
            if path == "/api/settings/import":
                from . import settings_store
                payload = self._json_body(512_000)
                if payload is None:
                    return
                doc = payload.get("doc")
                if not isinstance(doc, dict):
                    self._send_json({"error": "doc must be an object"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                include_keys = bool(isinstance(payload, dict)
                                    and payload.get("include_keys"))
                try:
                    view = settings_store.merge_import(doc, include_keys=include_keys)
                except Exception as exc:
                    self._send_json({"error": f"import failed: {exc}"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                self._send_json({"ok": True, **view})
                return
            if path == "/api/diagnostics/bundle":
                from . import backend_observability
                payload = self._json_body(64_000)
                if payload is None:
                    return
                target_path = payload.get("path")
                if not isinstance(target_path, str) or not target_path.strip():
                    self._send_json({"error": "path is required"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                state_root = str(_state_root())
                try:
                    target = Path(target_path).expanduser().resolve()
                    target.parent.mkdir(parents=True, exist_ok=True)
                    result_path = backend_observability.export_diagnostics(
                        state_root, target)
                except Exception as exc:
                    self._send_json({"error": f"diagnostics export failed: {exc}"},
                                    HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                self._send_json({"ok": True, "path": str(result_path)})
                return
            if path == "/api/data/export":
                from . import settings_store
                from .fleet import routes as fleet_routes
                from .session_export import export_bundle, write_bundle
                import zipfile
                import tempfile
                payload = self._json_body(64_000)
                if payload is None:
                    return
                target_path = payload.get("path")
                if not isinstance(target_path, str) or not target_path.strip():
                    self._send_json({"error": "path is required"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                state_root = _state_root()
                try:
                    target = Path(target_path).expanduser().resolve()
                    target.parent.mkdir(parents=True, exist_ok=True)
                    # Create a comprehensive export bundle
                    with tempfile.TemporaryDirectory() as tmpdir:
                        tmp = Path(tmpdir)
                        # Export settings
                        settings_bundle = {
                            "format": "keel-data-export-v1",
                            "exportedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "settings": settings_store.export_view(),
                        }
                        settings_path = tmp / "settings.json"
                        settings_path.write_text(json.dumps(settings_bundle, indent=2),
                                                encoding="utf-8")
                        # Export fleet data (bots, tasks, etc.)
                        store = fleet_routes.store()
                        bots = store.list_bots()
                        fleet_data = {"bots": []}
                        for bot in bots:
                            bot_id = bot["id"]
                            rows = store.list_rows(bot_id, after_seq=0, limit=100000)
                            fleet_data["bots"].append({
                                "bot": bot,
                                "rows": [{"kind": r.get("kind"), "body": r.get("body")}
                                         for r in rows],
                            })
                        fleet_path = tmp / "fleet.json"
                        fleet_path.write_text(json.dumps(fleet_data, indent=2),
                                             encoding="utf-8")
                        # Create zip
                        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zf:
                            zf.write(settings_path, "settings.json")
                            zf.write(fleet_path, "fleet.json")
                except Exception as exc:
                    self._send_json({"error": f"data export failed: {exc}"},
                                    HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                self._send_json({"ok": True, "path": str(target)})
                return
            if path == "/api/data/erase":
                from . import settings_store
                from .fleet import routes as fleet_routes
                from . import secret_store
                payload = self._json_body(64_000)
                if payload is None:
                    return
                confirm = payload.get("confirm")
                if confirm is not True:
                    self._send_json({"error": "confirmation required: set confirm=true"},
                                    HTTPStatus.CONFLICT)
                    return
                state_root = _state_root()
                try:
                    # Erase settings
                    settings_store.save({})
                    # Erase fleet DB
                    store = fleet_routes.store()
                    store.close()
                    fleet_routes._store = None
                    db_path = state_root / "fleet.db"
                    if db_path.is_file():
                        db_path.unlink()
                    # Erase observability log
                    obs_log = state_root / "observability.jsonl"
                    if obs_log.is_file():
                        obs_log.unlink()
                    obs_state = state_root / "observability.state.json"
                    if obs_state.is_file():
                        obs_state.unlink()
                    # Erase forensic archives
                    forensic_dir = state_root / "observability.jsonl.forensic"
                    if forensic_dir.is_dir():
                        import shutil
                        shutil.rmtree(forensic_dir)
                    # Erase uploads
                    uploads = state_root / "uploads"
                    if uploads.is_dir():
                        import shutil
                        shutil.rmtree(uploads)
                    # Erase secrets
                    secret_path = state_root / "secrets.enc"
                    if secret_path.is_file():
                        secret_path.unlink()
                    secret_key = state_root / "secret.key"
                    if secret_key.is_file():
                        secret_key.unlink()
                    # Restart fleet store
                    fleet_routes.reset_store_for_tests(db_path)
                except Exception as exc:
                    self._send_json({"error": f"data erase failed: {exc}"},
                                    HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                self._send_json({"ok": True, "erased": True})
                return
            if path == "/api/workdir":
                request = self._json_body(8_000)
                if request is None:
                    return
                value = request.get("path")
                if value is None or str(value).strip() == "":
                    _WORKDIR = None
                    self._send_json({"ok": True, "path": None})
                    return
                try:
                    target = Path(str(value)).expanduser().resolve()
                except Exception as exc:
                    self._send_json({"error": f"bad path: {exc}"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                if not target.exists() or not target.is_dir():
                    self._send_json({"error": "not a directory",
                                     "path": str(target)},
                                    HTTPStatus.BAD_REQUEST)
                    return
                _WORKDIR = str(target)
                self._send_json({"ok": True, "path": _WORKDIR})
                return
            if path == "/api/upload":
                request = self._json_body(40 * 1024 * 1024)
                if request is None:
                    return
                name = request.get("name")
                content_b64 = request.get("contentB64")
                if not name or not content_b64:
                    self._send_json({"error": "name and contentB64 are required"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                try:
                    data = base64.b64decode(str(content_b64), validate=True)
                except Exception:
                    self._send_json({"error": "contentB64 is not valid base64"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                if len(data) > _UPLOAD_MAX_BYTES:
                    self._send_json({"error": "file too large (24 MB cap)"},
                                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                    return
                safe = _safe_upload_name(name)
                uploads = _settings_store.STATE_DIR / "uploads"
                uploads.mkdir(parents=True, exist_ok=True)
                stamp = time.strftime("%Y%m%d-%H%M%S")
                target = uploads / f"{stamp}-{secrets.token_hex(3)}-{safe}"
                target.write_bytes(data)
                self._send_json({"ok": True, "path": str(target),
                                 "bytes": len(data)})
                return
            if path == "/api/quick-ask":
                request = self._json_body(128_000, too_large="prompt too large")
                if request is None:
                    return
                prompt = str(request.get("prompt", "")).strip()
                if not prompt:
                    self._send_json({"error": "prompt must not be empty"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                self._send_json(self._run_sync(
                    prompt, str(request.get("provider", "auto"))))
                return
            if path == "/api/permissions/simulate":
                if not self._origin_ok() or not self._authorized():
                    self._refuse()
                    return
                request = self._json_body(16_000)
                if request is None:
                    return
                tool_name = str(request.get("tool", "")).strip()
                tool_input = request.get("input", {})
                if not tool_name:
                    self._send_json({"error": "tool is required"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                if not isinstance(tool_input, dict):
                    self._send_json({"error": "input must be an object"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                # Use current settings for simulation
                from . import settings
                from . import settings_store
                from . import permissions
                from .runner import RealTools
                from .tools import create_native_registry

                # Map LLM-facing tool names to internal tool names for registry lookup.
                # The rule format uses LLM-facing names (Read, Bash, etc.) but the
                # tool registry uses internal names (read_file, run_shell, etc.).
                _TOOL_NAME_MAP = {
                    "read": "read_file", "Read": "read_file",
                    "write": "write_file", "Write": "write_file",
                    "edit": "edit_file", "Edit": "edit_file",
                    "bash": "run_shell", "Bash": "run_shell",
                    "glob": "glob", "Glob": "glob",
                    "grep": "grep", "Grep": "grep",
                    "task": "Task", "Task": "Task",
                    "rag_index": "rag_index", "RagIndex": "rag_index",
                    "rag_search": "rag_search", "RagSearch": "rag_search",
                    "duet": "Duet", "Duet": "Duet",
                    "send_to_bot": "send_to_bot", "SendToBot": "send_to_bot",
                    "create_task": "create_task", "CreateTask": "create_task",
                    "update_task": "update_task", "UpdateTask": "update_task",
                    "list_tasks": "list_tasks", "ListTasks": "list_tasks",
                    "ask_user": "ask_user", "AskUser": "ask_user",
                }
                internal_tool_name = _TOOL_NAME_MAP.get(tool_name, tool_name)

                resolved = settings.resolve(
                    state_root=settings.default_state_root(),
                    cwd=Path(_WORKDIR) if _WORKDIR else Path.cwd())
                deny_list, ask_list, allow_list = settings.as_rule_lists(resolved)

                # Also map rule tool names to internal names so rule matching works
                def _map_rule_tools(rules_list):
                    mapped = []
                    for rule in rules_list:
                        mapped_tool = _TOOL_NAME_MAP.get(rule.tool, rule.tool)
                        if mapped_tool != rule.tool:
                            mapped.append(permissions.Rule(
                                category=rule.category,
                                tool=mapped_tool,
                                specifier=rule.specifier,
                                raw=rule.raw
                            ))
                        else:
                            mapped.append(rule)
                    return mapped

                deny_rules, _ = permissions.parse_rules("deny", deny_list)
                ask_rules, _ = permissions.parse_rules("ask", ask_list)
                allow_rules, _ = permissions.parse_rules("allow", allow_list)
                deny_rules = _map_rule_tools(deny_rules)
                ask_rules = _map_rule_tools(ask_rules)
                allow_rules = _map_rule_tools(allow_rules)
                rules = (deny_rules, ask_rules, allow_rules)
                mode = str(resolved.value.get("permissionMode", "default"))
                registry = create_native_registry(RealTools())
                decision = permissions.evaluate(
                    tool_name=internal_tool_name,
                    tool_input=tool_input,
                    rules=rules,
                    mode=mode,
                    interactive=True,
                    tool_registry=registry)
                self._send_json({
                    "decision": decision.decision,
                    "reason_type": decision.reason_type,
                    "reason": decision.reason,
                    "source": decision.source,
                    "matched_rule": decision.matched_rule,
                    "operation_class": decision.operation_class,
                    "indeterminate": decision.indeterminate,
                })
                return
            if path != "/api/run":
                self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)
                return
            request = self._json_body(128_000, too_large="prompt too large")
            if request is None:
                return
            prompt = str(request.get("prompt", "")).strip()
            if not prompt:
                self._send_json({"error": "prompt must not be empty"},
                                HTTPStatus.BAD_REQUEST)
                return
            provider = str(request.get("provider", "auto"))
            permission_mode = str(request.get("permission_mode", "default"))
            accept_risk = bool(request.get("accept_risk", False))
            model = str(request.get("model", "") or "").strip()
            self._stream_run(prompt, provider, permission_mode, accept_risk, model)

        def _run_sync(self, prompt: str, provider: str = "auto") -> dict:
            """Run a prompt synchronously and return a single JSON result."""
            args = [sys.executable, "-m", "keel", "-p", prompt,
                    "--output-format", "json", "--provider", provider,
                    "--seed", "0"]
            fake_script = os.environ.get("KEEL_FAKE_SCRIPT")
            if fake_script:
                args += ["--fake-script", fake_script]
            kwargs = {}
            if _WORKDIR and Path(_WORKDIR).is_dir():
                kwargs["cwd"] = _WORKDIR
            try:
                proc = subprocess.run(
                    args, capture_output=True, text=True, timeout=120,
                    **kwargs)
            except (OSError, subprocess.TimeoutExpired) as exc:
                return {"ok": False, "error": str(exc)[:300]}
            lines = [line for line in proc.stdout.splitlines() if line.strip()]
            if not lines:
                return {"ok": False, "error": (proc.stderr or "no output")[:300]}
            try:
                envelope = json.loads(lines[-1])
            except json.JSONDecodeError:
                return {"ok": False, "error": "invalid runtime output"}
            return {"ok": not envelope.get("is_error", False),
                    "result": envelope.get("result"),
                    "subtype": envelope.get("subtype"),
                    "permission_denials": envelope.get("permission_denials", 0),
                    "errors": envelope.get("errors", [])}

        # ---------------- internals

        def do_PUT(self):
            if not self._origin_ok() or not self._authorized():
                self._refuse()
                return
            path = self.path.split("?", 1)[0]
            if path == "/api/permissions/mode":
                request = self._json_body(8_000)
                if request is None:
                    return
                mode = str(request.get("mode", "")).strip()
                if mode not in ("default", "acceptEdits", "dontAsk", "bypassPermissions"):
                    self._send_json({"error": "invalid mode; must be one of: default, acceptEdits, dontAsk, bypassPermissions"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                from . import settings_store
                doc = settings_store.load()
                doc["permissionMode"] = mode
                settings_store.save(doc)
                self._send_json({"ok": True, "mode": mode})
                return
            if path == "/api/permissions/rules":
                request = self._json_body(16_000)
                if request is None:
                    return
                allow = request.get("allow")
                ask = request.get("ask")
                deny = request.get("deny")
                if not isinstance(allow, list) or not all(isinstance(x, str) for x in allow):
                    self._send_json({"error": "allow must be a list of strings"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                if not isinstance(ask, list) or not all(isinstance(x, str) for x in ask):
                    self._send_json({"error": "ask must be a list of strings"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                if not isinstance(deny, list) or not all(isinstance(x, str) for x in deny):
                    self._send_json({"error": "deny must be a list of strings"},
                                    HTTPStatus.BAD_REQUEST)
                    return
                from . import settings_store
                doc = settings_store.load()
                perms = doc.get("permissions", {})
                perms["allow"] = allow
                perms["ask"] = ask
                perms["deny"] = deny
                doc["permissions"] = perms
                settings_store.save(doc)
                self._send_json({"ok": True, "allow": allow, "ask": ask, "deny": deny})
                return
            self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)

        def do_DELETE(self):
            if not self._origin_ok() or not self._authorized():
                self._refuse()
                return
            path = self.path.split("?", 1)[0]
            if path.startswith("/api/v2/sessions") or path == "/api/v2/sessions":
                from . import compat
                sid = path[len("/api/v2/sessions"):].strip("/")
                return self._v2_sessions(path, sid, compat)
            self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)

        def _sse_raw(self, payload: bytes) -> None:
            try:
                self.wfile.write(payload)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError,
                    ConnectionAbortedError, ValueError, OSError) as exc:
                raise ConnectionError(str(exc) or "client disconnected")

        def _sse_write(self, event: dict) -> None:
            import json as _json
            data = _json.dumps(event, separators=(",", ":"),
                               ensure_ascii=False).encode("utf-8")
            self._sse_raw(b"data: " + data + b"\n\n")

        def _session_action(self, path: str, request: dict) -> dict:
            from .session_export import import_bundle, statistics

            store = _fleet_routes.store()
            if path.endswith("/import"):
                bundle = request.get("bundle")
                if not isinstance(bundle, dict):
                    return {"error": "bundle must be an object"}
                bot = import_bundle(store, bundle)
                return {"session": bot}
            sid = str(request.get("session_id", ""))
            return statistics(store, sid)

        def _handle_session_endpoint(self, path: str) -> bool:
            """Handle POST /api/sessions/{id}/messages, /cancel, /steer."""
            from .fleet import routes as _fleet_routes
            from .compat import _bot_or_raise, SessionNotFound, run_message, cancel_session
            from .steering import SteeringController, SteeringMode

            parts = path.split("/")
            if len(parts) < 5 or parts[3] != "sessions":
                return False
            session_id = parts[4]
            if len(parts) < 6:
                return False
            action = parts[5]

            if action == "messages":
                return self._post_session_message(session_id)
            elif action == "cancel":
                return self._post_session_cancel(session_id)
            elif action == "steer":
                return self._post_session_steer(session_id)
            return False

        def _post_session_message(self, session_id: str) -> bool:
            """POST /api/sessions/{id}/messages - Send a message to a session."""
            from .fleet import routes as _fleet_routes
            from .compat import _bot_or_raise, SessionNotFound, run_message

            if not self._origin_ok() or not self._authorized():
                self._refuse()
                return True

            try:
                _bot_or_raise(session_id)
            except SessionNotFound:
                self._send_json({"error": "session not found"}, HTTPStatus.NOT_FOUND)
                return True

            request = self._json_body(32 * 1024 * 1024)  # 32 MB cap
            if request is None:
                return True

            text = str(request.get("text", "")).strip()
            workdir = str(request.get("workdir", "")).strip() or None
            if not workdir and _WORKDIR and Path(_WORKDIR).is_dir():
                workdir = _WORKDIR
            if not text:
                self._send_json({"error": "text must not be empty"},
                                HTTPStatus.BAD_REQUEST)
                return True

            # Parse images (same as v2)
            images = []
            raw_images = request.get("images")
            if isinstance(raw_images, list):
                if len(raw_images) > 8:
                    self._send_json({"error": "at most 8 images per message"},
                                    HTTPStatus.BAD_REQUEST)
                    return True
                for i, img in enumerate(raw_images):
                    if not isinstance(img, dict):
                        self._send_json({"error": f"images[{i}]: object expected"},
                                        HTTPStatus.BAD_REQUEST)
                        return True
                    mime = str(img.get("mime") or "").strip().lower()
                    if mime not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
                        self._send_json({"error": f"images[{i}]: mime {mime!r} not allowed (png|jpeg|gif|webp)"},
                                        HTTPStatus.BAD_REQUEST)
                        return True
                    data = img.get("data")
                    if not isinstance(data, str) or not data:
                        self._send_json({"error": f"images[{i}]: base64 data required"},
                                        HTTPStatus.BAD_REQUEST)
                        return True
                    if len(data) > 4 * 1024 * 1024 * 4 // 3 + 8:
                        self._send_json({"error": f"images[{i}]: exceeds 4 MB"},
                                        HTTPStatus.BAD_REQUEST)
                        return True
                    try:
                        import base64 as _b64
                        _b64.b64decode(data, validate=True)
                    except Exception:
                        self._send_json({"error": f"images[{i}]: invalid base64"},
                                        HTTPStatus.BAD_REQUEST)
                        return True
                    images.append({"mime": mime, "data": data,
                                   "name": str(img.get("name") or f"image-{i}")[:120]})

            permission_mode = str(request.get("permission_mode", "")).strip() or None
            steering_mode = str(request.get("steering_mode", "")).strip().lower() or None
            if steering_mode and steering_mode not in ("queue", "steer_at_boundary", "abort_resume"):
                self._send_json({"error": "steering_mode must be queue | steer_at_boundary | abort_resume"},
                                HTTPStatus.BAD_REQUEST)
                return True

            try:
                result = run_message(session_id, text, workdir=workdir,
                                     permission_mode=permission_mode, images=images,
                                     steering_mode=steering_mode)
            except ValueError:
                self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                return True

            if not result.get("ok") and result.get("terminal_reason") == "busy":
                self._send_json(result, HTTPStatus.CONFLICT)
                return True
            self._send_json(result, HTTPStatus.ACCEPTED)
            return True

        def _post_session_cancel(self, session_id: str) -> bool:
            """POST /api/sessions/{id}/cancel - Cancel an active turn."""
            from .compat import _bot_or_raise, SessionNotFound, cancel_session

            if not self._origin_ok() or not self._authorized():
                self._refuse()
                return True

            try:
                _bot_or_raise(session_id)
            except SessionNotFound:
                self._send_json({"error": "session not found"}, HTTPStatus.NOT_FOUND)
                return True

            cancelled = cancel_session(session_id)
            if cancelled:
                self._send_json({"ok": True, "cancelled": True})
            else:
                self._send_json({"ok": False,
                                 "error": "no active turn for this session"},
                                HTTPStatus.CONFLICT)
            return True

        def _post_session_steer(self, session_id: str) -> bool:
            """POST /api/sessions/{id}/steer - Inject a steering message into a running turn."""
            from .fleet import routes as _fleet_routes
            from .compat import _bot_or_raise, SessionNotFound
            from .steering import SteeringMode, SteeringError

            if not self._origin_ok() or not self._authorized():
                self._refuse()
                return True

            try:
                _bot_or_raise(session_id)
            except SessionNotFound:
                self._send_json({"error": "session not found"}, HTTPStatus.NOT_FOUND)
                return True

            request = self._json_body(64_000)
            if request is None:
                return True

            text = str(request.get("text", "")).strip()
            if not text:
                self._send_json({"error": "text must not be empty"},
                                HTTPStatus.BAD_REQUEST)
                return True

            mode_str = str(request.get("mode", "queue")).strip().lower()
            if mode_str not in ("queue", "steer_at_boundary", "abort_resume"):
                self._send_json({"error": "mode must be queue | steer_at_boundary | abort_resume"},
                                HTTPStatus.BAD_REQUEST)
                return True
            mode = SteeringMode(mode_str)

            tags = request.get("tags")
            if tags is not None:
                try:
                    tagset = frozenset(str(t).strip().lower() for t in (tags if isinstance(tags, list) else [tags]) if str(t).strip())
                except Exception:
                    self._send_json({"error": "tags must be strings"},
                                    HTTPStatus.BAD_REQUEST)
                    return True
            else:
                tagset = frozenset()

            # Get the steering controller from the active turn
            from .fleet import turn_core
            bot_id = session_id
            steering = turn_core._get_steering(bot_id)
            if steering is None:
                self._send_json({"ok": False,
                                 "error": "no active turn with steering to steer"},
                                HTTPStatus.CONFLICT)
                return True

            # Submit the steering message
            try:
                steering.submit_message(text, mode=mode, tags=tagset)
            except SteeringError as exc:
                self._send_json({"ok": False, "error": str(exc)},
                                HTTPStatus.BAD_REQUEST)
                return True

            self._send_json({"ok": True, "submitted": True})
            return True

        def _backup_action(self, path: str, request: dict) -> dict:
            from .backups import create_backup, restore_backup

            state_root = str(_state_root())
            if path.endswith("/create"):
                source = _resolve_workspace_path(str(request.get("source", "")))
                if source is None or not source.is_dir():
                    return {"error": "source directory not in workspace"}
                target = _resolve_workspace_path(str(request.get("target", "")))
                if target is None:
                    return {"error": "target must be inside workspace"}
                return create_backup(source, target,
                                     str(request.get("passphrase", "")))
            target = _resolve_workspace_path(str(request.get("target", "")))
            backup = _resolve_workspace_path(str(request.get("backup", "")))
            if target is None or backup is None:
                return {"error": "backup/target must be inside workspace"}
            files = restore_backup(backup, target,
                                   str(request.get("passphrase", "")))
            return {"restored": files}

        def _v2_sessions(self, path: str, sid: str, compat) -> None:
            """OpenCode-compatible sessions surface (tracer bullet)."""
            if sid == "":
                if path != "/api/v2/sessions":
                    self._send_json({"error": "bad v2 path"}, HTTPStatus.NOT_FOUND)
                    return
                if self.command == "POST":
                    request = self._json_body(16_000)
                    if request is None:
                        return
                    title = str(request.get("title", "Untitled")).strip() or "Untitled"
                    created = compat.create_session(title)
                    self._send_json(created, HTTPStatus.CREATED)
                    return
                if self.command != "GET":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                if not self._authorized():
                    self._refuse()
                    return
                self._send_json({"sessions": compat.sessions_list()})
                return

            if not self._authorized():
                self._refuse()
                return

            parts = sid.split("/")
            base = parts[0]
            rest = "/".join(parts[1:])

            if rest == "":
                if self.command == "DELETE":
                    if not compat.delete_session(base):
                        self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                        return
                    self._send_json({"ok": True})
                    return
                if self.command != "GET":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                summary = compat.get_session(base)
                if not summary:
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"session": summary,
                                 "messages": compat.message_history(base)})
                return

            if rest in ("messages",):
                if not compat.get_session(base):
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                if self.command == "GET":
                    self._send_json({"messages": compat.message_history(base)})
                    return
                if self.command != "POST":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                sid = base
                # 32 MB cap: text turns stay tiny; image turns can be several MB
                request = self._json_body(32 * 1024 * 1024)
                if request is None:
                    return
                text = str(request.get("text", "")).strip()
                workdir = str(request.get("workdir", "")).strip() or None
                if not workdir and _WORKDIR and Path(_WORKDIR).is_dir():
                    workdir = _WORKDIR  # honor the folder bound via the picker
                if not text:
                    self._send_json({"error": "text must not be empty"},
                                   HTTPStatus.BAD_REQUEST)
                    return
                # images: allowlist mime + 4 MB (base64) each, max 8
                images = []
                raw_images = request.get("images")
                if isinstance(raw_images, list):
                    if len(raw_images) > 8:
                        self._send_json({"error": "at most 8 images per message"},
                                        HTTPStatus.BAD_REQUEST)
                        return
                    for i, img in enumerate(raw_images):
                        if not isinstance(img, dict):
                            self._send_json({"error": f"images[{i}]: object expected"},
                                            HTTPStatus.BAD_REQUEST)
                            return
                        mime = str(img.get("mime") or "").strip().lower()
                        if mime not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
                            self._send_json({"error": f"images[{i}]: mime {mime!r} not allowed (png|jpeg|gif|webp)"},
                                            HTTPStatus.BAD_REQUEST)
                            return
                        data = img.get("data")
                        if not isinstance(data, str) or not data:
                            self._send_json({"error": f"images[{i}]: base64 data required"},
                                            HTTPStatus.BAD_REQUEST)
                            return
                        if len(data) > 4 * 1024 * 1024 * 4 // 3 + 8:
                            self._send_json({"error": f"images[{i}]: exceeds 4 MB"},
                                            HTTPStatus.BAD_REQUEST)
                            return
                        try:
                            import base64 as _b64
                            _b64.b64decode(data, validate=True)
                        except Exception:
                            self._send_json({"error": f"images[{i}]: invalid base64"},
                                            HTTPStatus.BAD_REQUEST)
                            return
                        images.append({"mime": mime, "data": data,
                                       "name": str(img.get("name") or f"image-{i}")[:120]})
                permission_mode = str(request.get("permission_mode", "")).strip() or None
                try:
                    result = compat.run_message(sid, text, workdir=workdir,
                                                permission_mode=permission_mode,
                                                images=images)
                except ValueError:
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                if not result.get("ok") and result.get("terminal_reason") == "busy":
                    self._send_json(result, HTTPStatus.CONFLICT)
                    return
                self._send_json(result, HTTPStatus.ACCEPTED)
                return

            if rest == "events":
                if self.command != "GET":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                if not compat.get_session(base):
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                sid = base
                query = urllib.parse.urlparse(self.path).query
                params = urllib.parse.parse_qs(query)
                raw_since = (params.get("since") or ["0"])[0]
                try:
                    since = max(0, int(float(raw_since)))
                except (TypeError, ValueError):
                    since = 0

                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "keep-alive")
                self.end_headers()

                # Register the live subscription BEFORE replay so no event is
                # lost between the two reads; seq-dedup handles the overlap.
                from .fleet import routes as _fleet_routes
                store = _fleet_routes.store()
                q = store.subscribe()
                try:
                    last_seq = since
                    for e in compat.session_events(sid, since):
                        if e.get("seq") is not None:
                            last_seq = max(last_seq, e["seq"])
                        self._sse_write(e)
                    while True:
                        event = store.poll_subscribed(q, timeout=15)
                        if event is None:
                            self._sse_raw(b": ping\n\n")
                            continue
                        if event.get("bot_id") != sid:
                            continue
                        if event.get("type") == "row":
                            seq = event.get("seq") or 0
                            if seq <= last_seq:
                                continue  # already replayed
                            last_seq = seq
                        mapped = compat.live_event_to_v2(event)
                        if mapped is None:
                            continue
                        self._sse_write(mapped)
                except (BrokenPipeError, ConnectionResetError,
                        ConnectionAbortedError, ValueError, OSError,
                        ConnectionError):
                    pass
                finally:
                    store.unsubscribe(q)
                return

            if rest in ("approve", "reject"):
                if self.command != "POST":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                sid = base
                body = self._json_body(16_000)
                if body is None:
                    return
                approval_id = body.get("approval_id")
                try:
                    if rest == "approve":
                        result = compat.approve(sid, approval_id=approval_id)
                    else:
                        result = compat.reject(sid, approval_id=approval_id)
                except ValueError:
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                except KeyError as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.NOT_FOUND)
                    return
                except RuntimeError as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.CONFLICT)
                    return
                self._send_json(result)
                return

            if rest == "pending":
                if self.command != "GET":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                try:
                    pending = compat.pending_approvals(base)
                except ValueError:
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"approvals": pending})
                return

            if rest == "cancel":
                if self.command != "POST":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                try:
                    cancelled = compat.cancel_session(base)
                except ValueError:
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                if cancelled:
                    self._send_json({"ok": True, "cancelled": True})
                else:
                    self._send_json({"ok": False,
                                     "error": "no active turn for this session"},
                                    HTTPStatus.CONFLICT)
                return

            if rest == "context":
                if self.command != "GET":
                    self._send_json({"error": "method not allowed"},
                                   HTTPStatus.METHOD_NOT_ALLOWED)
                    return
                if not compat.get_session(base):
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                context = compat.get_session_context(base)
                if context is None:
                    self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"context": context})
                return

            self._send_json({"error": "bad v2 path"}, HTTPStatus.NOT_FOUND)

        def _serve_file(self, path: Path, content_type: Optional[str] = None,
                        extra_headers=()):
            if not path.is_file():
                self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)
                return
            if content_type is None:
                suffix = path.suffix.lower()
                content_type = {
                    ".html": "text/html; charset=utf-8",
                    ".css": "text/css; charset=utf-8",
                    ".js": "application/javascript; charset=utf-8",
                    ".png": "image/png",
                    ".ico": "image/x-icon",
                    ".svg": "image/svg+xml",
                    ".webmanifest": "application/manifest+json",
                }.get(suffix, "application/octet-stream")
            body = path.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Security-Policy",
                             _STATIC_CSP)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            for key, value in extra_headers:
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def _stream_run(self, prompt: str, provider: str,
                        permission_mode: str, accept_risk: bool,
                        model: str = ""):
            args = [sys.executable, "-m", "keel",
                    "-p", prompt,
                    "--output-format", "stream-json",
                    "--provider", provider,
                    "--permission-mode", permission_mode,
                    "--seed", "0"]
            if permission_mode == "bypassPermissions":
                if not accept_risk:
                    self._send_json(
                        {"error": "bypassPermissions requires accept_risk"},
                        HTTPStatus.FORBIDDEN)
                    return
                args.append("--i-accept-the-risk")
            fake_script = os.environ.get("KEEL_FAKE_SCRIPT")
            if fake_script:
                args += ["--fake-script", fake_script]

            run_kwargs = {}
            if _WORKDIR and Path(_WORKDIR).is_dir():
                run_kwargs["cwd"] = _WORKDIR
            run_env = dict(os.environ)
            _MODEL_ENV = {"openrouter": "KEEL_OPENROUTER_MODEL",
                          "google": "KEEL_GOOGLE_MODEL",
                          "nvidia": "KEEL_NVIDIA_MODEL",
                          "anthropic": "KEEL_ANTHROPIC_MODEL",
                          "openai-compatible": "KEEL_COMPAT_MODEL"}
            if model and provider in _MODEL_ENV:
                run_env[_MODEL_ENV[provider]] = model
            run_kwargs["env"] = run_env

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            try:
                proc = subprocess.Popen(
                    args,
                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    text=True, encoding="utf-8", errors="replace",
                    **run_kwargs)
                assert proc.stdout is not None
                for line in proc.stdout:
                    self.wfile.write(line.encode("utf-8"))
                    self.wfile.flush()
                proc.wait()
                self.wfile.write(b'{"type":"bridge","subtype":"done","exit_code":%d}\n'
                                 % proc.returncode)
            except (BrokenPipeError, ConnectionResetError,
                    ConnectionAbortedError, ValueError, OSError):
                pass
            except Exception as exc:  # reported, never fatal
                try:
                    self.wfile.write(json.dumps(
                        {"type": "bridge", "subtype": "error",
                         "error": str(exc)}).encode("utf-8") + b"\n")
                except Exception:
                    pass

        def log_message(self, format, *args):  # keep stderr quiet; keel owns logs
            pass

    return _KeelThreadingHTTPServer(("127.0.0.1", port), Handler)


def serve(port: int = DEFAULT_PORT, *, start: bool = True) -> int:
    """Serve until SIGINT/SIGTERM (SIGBREAK on Windows), then shut down cleanly.

    Returns 0 after a graceful stop, 1 if a cleanup step failed. The HTTP
    loop runs on its own thread so signal handlers only set an event and never
    call ``server.shutdown()`` from inside ``serve_forever()`` (which deadlocks).
    """
    global _SERVER, _HTTP_THREAD
    server = _SERVER = make_server(port)
    prepare_runtime()
    bound_port = server.server_address[1]
    url = f"http://127.0.0.1:{bound_port}/?t={_TOKEN}"
    fleet_url = f"http://127.0.0.1:{bound_port}/fleet?t={_TOKEN}"
    sys.stderr.write(f"keel webapp running at {url}\n")
    sys.stderr.write(f"Keel Fleet at {fleet_url}\n")
    sys.stderr.write("Ctrl+C (or SIGTERM) to stop\n")
    sys.stderr.flush()

    installed: dict[int, object] = {}

    def _on_signal(signum, frame):
        _SHUTDOWN.set()

    try:
        for sig in _shutdown_signals():
            try:
                installed[sig] = signal.signal(sig, _on_signal)
            except (ValueError, OSError):
                pass  # not the main thread — the event can still be set
    except Exception:
        pass

    thread = None
    exit_code = 0
    try:
        if start:
            thread = _HTTP_THREAD = threading.Thread(
                target=server.serve_forever, name="keel-http", daemon=True)
            thread.start()
            while not _SHUTDOWN.wait(0.25):
                pass
    except KeyboardInterrupt:
        _SHUTDOWN.set()
    except Exception:
        exit_code = 1
    finally:
        try:
            report = shutdown_runtime(server)
            if any(report.get(key) is False
                   for key in ("worker_stopped", "db_closed", "events_flushed")):
                exit_code = 1
            sys.stderr.write("keel webapp stopped: "
                             + json.dumps(report, sort_keys=True) + "\n")
            sys.stderr.flush()
        finally:
            for sig, handler in installed.items():
                try:
                    signal.signal(sig, handler)  # type: ignore[arg-type]
                except (ValueError, OSError):
                    pass
            try:
                server.server_close()
                if thread is not None:
                    thread.join(timeout=5)
            finally:
                _SERVER = None
    return exit_code
