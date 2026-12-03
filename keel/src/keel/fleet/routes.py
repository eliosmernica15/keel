"""keel.fleet.routes — HTTP handlers mounted by keel.webapp.

All fleet routes require the same token as the rest of the bridge and the
same Origin rule on non-GET. SSE stream at /api/fleet/events delivers
`event: row\ndata: <row json>\n\n` frames with `: ping` keep-alives.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from http import HTTPStatus
from pathlib import Path
from typing import Optional

from ..providers import registry as provider_registry
from . import echo as _echo
from . import groups as _groups
from . import provider_turn as _provider_turn
from . import scheduler as _scheduler
from . import turn_core as _turn_core
from .service import FleetStore

FLEET_UI_DIR = Path(__file__).resolve().parents[3] / "desktop" / "fleet"

_store: Optional[FleetStore] = None


def _fire_task_hook(event: str, payload: dict) -> None:
    """Fire a configured task lifecycle hook without blocking the request."""
    try:
        from .. import settings_store
        from ..hooks import fire, parse_hooks

        hooks = parse_hooks(settings_store.load().get("hooks", {}))
        if hooks:
            fire(hooks, event, payload)
    except Exception:
        pass  # hooks are advisory; task CRUD must remain reliable


def store() -> FleetStore:
    global _store
    if _store is None:
        _store = FleetStore()
    return _store


def reset_store_for_tests(path=None) -> FleetStore:
    """Point the module-level store at a fresh DB (test hook)."""
    global _store
    if _store is not None:
        try:
            _store.close()
        except Exception:
            pass
    _store = FleetStore(path)
    return _store


def _send(handler, obj, status=HTTPStatus.OK, extra_headers=()):
    body = json.dumps(obj, ensure_ascii=False,
                      separators=(",", ":")).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("X-Content-Type-Options", "nosniff")
    handler.send_header("Content-Security-Policy",
                        "default-src 'none'; frame-ancestors 'none'")
    for key, value in extra_headers:
        handler.send_header(key, value)
    handler.end_headers()
    handler.wfile.write(body)


def _read_json(handler, limit: int = 256_000):
    length = int(handler.headers.get("Content-Length", "0") or 0)
    if length > limit:
        return None, "payload too large"
    raw = handler.rfile.read(length) if length else b"{}"
    try:
        return json.loads(raw or b"{}"), None
    except json.JSONDecodeError:
        return None, "invalid json"


def _path_parts(path: str) -> list[str]:
    return [p for p in path.split("/") if p]


def _query_after(path: str) -> int:
    if "after=" in path:
        raw = path.split("after=", 1)[1].split("&", 1)[0]
        try:
            return max(0, int(raw))
        except ValueError:
            return 0
    return 0


# --------------------------------------------------------------- GET

def dispatch_get(handler, *, _authorized, _origin_ok, _token=""):
    path = handler.path.split("?", 1)[0]
    raw_path = handler.path

    if not path.startswith("/fleet") and not path.startswith("/api/fleet"):
        return False
    if not _authorized():
        _send(handler, {"refused": "token required or mismatch"},
              HTTPStatus.FORBIDDEN)
        return True

    # static app shell
    if path in ("/fleet", "/fleet/"):
        _serve_fleet_file(handler, FLEET_UI_DIR / "index.html", _token)
        return True
    if path.startswith("/fleet/"):
        name = path[len("/fleet/"):]
        candidate = (FLEET_UI_DIR / name).resolve()
        if candidate.is_file() and candidate.is_relative_to(FLEET_UI_DIR.resolve()):
            _serve_fleet_file(handler, candidate, _token)
            return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    if not path.startswith("/api/fleet"):
        return False

    parts = _path_parts(path)  # ['api','fleet', ...]

    if parts == ["api", "fleet", "bots"]:
        _send(handler, {"bots": store().list_bots()})
        return True

    if parts == ["api", "fleet", "events"]:
        _stream_events(handler)
        return True

    if parts == ["api", "fleet", "providers"]:
        from . import session_keys
        providers = provider_registry.list_providers()
        for p in providers:
            p["session"] = session_keys.is_session_key(p["name"])
        _send(handler, {"providers": providers,
                        "session_keys": session_keys.session_providers()})
        return True

    if parts == ["api", "fleet", "groups"]:
        _send(handler, {"groups": store().list_groups()})
        return True

    # ---------------- terminals
    if parts == ["api", "fleet", "terminals"]:
        from .. import terminal as _terminal
        terminals = _terminal.get_terminal_manager().list()
        _send(handler, {"terminals": terminals})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "terminals":
        term_id = parts[3]
        from .. import terminal as _terminal
        terminal = _terminal.get_terminal_manager().get(term_id)
        if not terminal:
            _send(handler, {"error": "terminal_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        _send(handler, {"terminal": terminal.to_dict()})
        return True

    # ---------------- tasks (F2)
    if parts == ["api", "fleet", "tasks"]:
        assigned = None
        status = None
        if "assigned=" in (raw_path or ""):
            assigned = raw_path.split("assigned=", 1)[1].split("&", 1)[0] or None
            if assigned == "all":
                assigned = None
            elif assigned == "unassigned":
                pass  # store handles sentinel
        if "status=" in (raw_path or ""):
            status = raw_path.split("status=", 1)[1].split("&", 1)[0] or None
        tasks = store().list_tasks(assigned_bot_id=assigned,
                                   status=status or None, limit=500)
        _send(handler, {"tasks": tasks})
        return True

    # ---------------- routines (F4)
    if parts == ["api", "fleet", "routines"]:
        bot_id = None
        if "bot_id=" in (raw_path or ""):
            bot_id = raw_path.split("bot_id=", 1)[1].split("&", 1)[0] or None
        _send(handler, {"routines": store().list_routines(bot_id=bot_id)})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "routines":
        rid = parts[3]
        routine = store().get_routine(rid)
        if routine is None:
            _send(handler, {"error": "routine_not_found"},
                  HTTPStatus.NOT_FOUND)
            return True
        extra = parts[4] if len(parts) >= 5 else None
        if extra == "runs":
            _send(handler, {"routine_id": rid,
                            "runs": store().list_routine_runs(rid, 50)})
            return True
        if extra is None:
            _send(handler, {"routine": routine,
                            "runs": store().list_routine_runs(rid, 10)})
            return True
        return False

    # ---------------- library (F2)
    if parts == ["api", "fleet", "library"]:
        bot_id = None
        task_id = None
        if "bot_id=" in (raw_path or ""):
            bot_id = raw_path.split("bot_id=", 1)[1].split("&", 1)[0] or None
        if "task_id=" in (raw_path or ""):
            task_id = raw_path.split("task_id=", 1)[1].split("&", 1)[0] or None
        files = store().list_library(bot_id=bot_id, task_id=task_id,
                                     limit=1000)
        _send(handler, {"files": files,
                        "usage_bytes": store().library_usage(bot_id)
                        if bot_id else None})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "tasks":
        tid = parts[3]
        task = store().get_task(tid)
        if task is None:
            _send(handler, {"error": "task_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        extra = parts[4] if len(parts) >= 5 else None
        if extra == "events":
            _send(handler, {"task_id": tid,
                            "events": store().list_task_events(tid, 50)})
            return True
        if extra is None:
            _send(handler, {"task": task,
                            "events": store().list_task_events(tid, 50)})
            return True
        return False

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "library":
        fid = parts[3]
        entry = store().get_library_entry(fid)
        if entry is None:
            _send(handler, {"error": "file_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        extra = parts[4] if len(parts) >= 5 else None
        if extra is None:
            _send(handler, {"file": entry})
            return True
        if extra in ("download", "preview"):
            from . import library as library_fs
            try:
                data = library_fs.read_bytes(entry["bot_id"], entry["id"])
            except (OSError, ValueError) as exc:
                _send(handler, {"error": "file_missing",
                                "detail": str(exc)},
                      HTTPStatus.GONE)
                return True
            disposition = ("attachment" if extra == "download"
                           else "inline")
            filename = entry["name"].replace('"', "_")
            # previews of active content must never execute as a document:
            # text/plain for anything non-image/PDF, and CSP everywhere
            stored_mime = entry.get("mime") or "application/octet-stream"
            if extra == "preview" and not (
                    stored_mime.startswith("image/")
                    or stored_mime == "application/pdf"):
                content_type = "text/plain; charset=utf-8"
            else:
                content_type = stored_mime
            handler.send_response(HTTPStatus.OK)
            handler.send_header("Content-Type", content_type)
            handler.send_header("Content-Length", str(len(data)))
            handler.send_header("Content-Disposition",
                                f'{disposition}; filename="{filename}"')
            handler.send_header("X-Content-Type-Options", "nosniff")
            handler.send_header("Content-Security-Policy",
                                "default-src 'none'; "
                                "style-src 'unsafe-inline'")
            handler.send_header("Cache-Control", "no-store")
            handler.end_headers()
            handler.wfile.write(data)
            return True
        return False

    if len(parts) >= 3 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "groups":
        gid = parts[3] if len(parts) >= 4 else None
        if not gid:
            return False
        extra = parts[4] if len(parts) >= 5 else None
        group = store().get_group(gid)
        if group is None:
            _send(handler, {"error": "group_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if extra is None:
            after = _query_after(raw_path)
            _send(handler, {"group": group,
                            "rows": store().list_group_rows(gid, after, 500)})
            return True
        if extra == "rows":
            after = _query_after(raw_path)
            _send(handler, {"group_id": gid,
                            "rows": store().list_group_rows(gid, after, 500)})
            return True
        return False

    if len(parts) >= 3 and parts[0] == "api" and parts[1] == "fleet" and parts[2] == "bots":
        bot_id = parts[3] if len(parts) >= 4 else None
        if not bot_id:
            return False
        extra = parts[4] if len(parts) >= 5 else None
        bot = store().get_bot(bot_id)
        if bot is None:
            _send(handler, {"error": "bot_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if extra is None:
            _send(handler, {"bot": bot})
            return True
        if extra == "rows":
            after = _query_after(raw_path)
            limit = 500
            if "limit=" in raw_path:
                try:
                    limit = max(1, min(2000, int(raw_path.split("limit=", 1)[1].split("&", 1)[0])))
                except ValueError:
                    limit = 500
            _send(handler, {"bot_id": bot_id,
                            "rows": store().list_rows(bot_id, after, limit)})
            return True
        if extra == "latest_seq":
            _send(handler, {"bot_id": bot_id,
                            "seq": store().latest_seq(bot_id)})
            return True
        if extra == "policies":
            _send(handler, {"bot_id": bot_id,
                            "policies": store().list_policies(bot_id)})
            return True
        if extra == "audit":
            limit = 50
            if "limit=" in raw_path:
                try:
                    limit = max(1, min(500, int(raw_path.split("limit=", 1)[1].split("&", 1)[0])))
                except ValueError:
                    limit = 50
            _send(handler, {"bot_id": bot_id,
                            "audit": store().list_audit(bot_id, limit)})
            return True
        if extra == "export.md":
            markdown = store().export_chat_markdown(bot_id, bot)
            data = markdown.encode("utf-8")
            filename = f"{bot.get('name', 'chat').replace(' ', '-')}.md"
            handler.send_response(HTTPStatus.OK)
            handler.send_header("Content-Type", "text/markdown; charset=utf-8")
            handler.send_header("Content-Length", str(len(data)))
            handler.send_header("Content-Disposition",
                                f'attachment; filename="{filename}"')
            handler.send_header("X-Content-Type-Options", "nosniff")
            handler.send_header("Cache-Control", "no-store")
            handler.end_headers()
            handler.wfile.write(data)
            return True
        return False

    # ---------------- sessions (compat sessions are bots with kind='session')
    if parts == ["api", "fleet", "sessions"]:
        project_id = None
        if "project_id=" in (raw_path or ""):
            project_id = raw_path.split("project_id=", 1)[1].split("&", 1)[0] or None
        _send(handler, {"sessions": store().list_sessions(project_id=project_id)})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "sessions":
        session_id = parts[3] if len(parts) >= 4 else None
        if not session_id:
            return False
        extra = parts[4] if len(parts) >= 5 else None
        session = store().get_session(session_id)
        if session is None:
            _send(handler, {"error": "session_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if extra is None:
            _send(handler, {"session": session})
            return True
        if extra == "rows":
            after = _query_after(raw_path)
            limit = 500
            if "limit=" in raw_path:
                try:
                    limit = max(1, min(2000, int(raw_path.split("limit=", 1)[1].split("&", 1)[0])))
                except ValueError:
                    limit = 500
            _send(handler, {"session_id": session_id,
                            "rows": store().list_rows(session_id, after, limit)})
            return True
        if extra == "export":
            markdown = store().export_session_markdown(session_id)
            if markdown is None:
                _send(handler, {"error": "session_not_found"}, HTTPStatus.NOT_FOUND)
                return True
            data = markdown.encode("utf-8")
            filename = f"{session.get('name', 'session').replace(' ', '-')}.md"
            handler.send_response(HTTPStatus.OK)
            handler.send_header("Content-Type", "text/markdown; charset=utf-8")
            handler.send_header("Content-Length", str(len(data)))
            handler.send_header("Content-Disposition",
                                f'attachment; filename="{filename}"')
            handler.send_header("X-Content-Type-Options", "nosniff")
            handler.send_header("Cache-Control", "no-store")
            handler.end_headers()
            handler.wfile.write(data)
            return True
        if extra == "context":
            context = store().get_session_context(session_id)
            if context is None:
                _send(handler, {"error": "session_not_found"}, HTTPStatus.NOT_FOUND)
                return True
            _send(handler, {"context": context})
            return True
        return False

    if parts == ["api", "fleet", "projects"]:
        _send(handler, {"projects": store().list_projects()})
        return True

    if parts == ["api", "fleet", "usage"]:
        _send(handler, {"usage": store().project_usage()})
        return True

    # ---------------- approvals — list all pending (fleet-wide or per-bot)
    if parts == ["api", "fleet", "approvals"]:
        bot_id = None
        if "bot_id=" in (raw_path or ""):
            bot_id = raw_path.split("bot_id=", 1)[1].split("&", 1)[0] or None
        approvals = []
        if bot_id:
            approvals = store().list_pending_approvals(bot_id)
        else:
            # fleet-wide: scan all bots
            for bot in store().list_bots():
                approvals.extend(store().list_pending_approvals(bot["id"]))
        # sort by created_at ascending (oldest first)
        approvals.sort(key=lambda a: a.get("created_at", ""))
        _send(handler, {"approvals": approvals})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "projects":
        pid = parts[3]
        sub = parts[4] if len(parts) >= 5 else None
        if sub == "tree":
            try:
                _send(handler, {"entries": store().list_project_tree(pid)})
            except PermissionError:
                _send(handler, {"error": "workspace_not_trusted",
                                "detail": "Trust this workspace before reading its files"},
                      HTTPStatus.FORBIDDEN)
            return True
        if sub == "review":
            import subprocess as _sp
            proj = store().get_project(pid)
            if not proj:
                _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
                return True
            if not proj.get("trusted"):
                _send(handler, {"error": "workspace_not_trusted",
                                "detail": "Trust this workspace before reviewing its git state"},
                      HTTPStatus.FORBIDDEN)
                return True
            cwd = proj["path"]
            result = {"is_git": False, "status": "", "log": "", "diff_stat": ""}
            try:
                probe = _sp.run(["git", "rev-parse", "--is-inside-work-tree"],
                                cwd=cwd, capture_output=True, text=True,
                                timeout=8)
                if probe.returncode == 0 and probe.stdout.strip() == "true":
                    result["is_git"] = True
                    st = _sp.run(["git", "status", "--porcelain"],
                                 cwd=cwd, capture_output=True, text=True,
                                 timeout=8)
                    result["status"] = st.stdout[:12000]
                    lg = _sp.run(["git", "log", "--oneline", "-n", "8"],
                                 cwd=cwd, capture_output=True, text=True,
                                 timeout=8)
                    result["log"] = lg.stdout[:4000]
                    df = _sp.run(["git", "--no-pager", "diff", "--stat", "HEAD"],
                                 cwd=cwd, capture_output=True, text=True,
                                 timeout=8)
                    result["diff_stat"] = (df.stdout or df.stderr or "")[:12000]
            except (_sp.TimeoutExpired, OSError) as exc:
                result["error"] = f"git unavailable: {exc}"
            _send(handler, result)
            return True
        if sub == "git-init":
            proj = store().get_project(pid)
            if not proj:
                _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
                return True
            if not proj.get("trusted"):
                _send(handler, {"error": "workspace_not_trusted",
                                "detail": "Trust this workspace before initializing git"},
                      HTTPStatus.FORBIDDEN)
                return True
            import subprocess as _sp
            try:
                r = _sp.run(["git", "init"], cwd=proj["path"], capture_output=True,
                            text=True, timeout=15)
                if r.returncode == 0:
                    _send(handler, {"ok": True, "message": "Git repository initialized."})
                else:
                    _send(handler, {"error": "git_init_failed",
                                    "detail": r.stderr.strip() or "git init failed"},
                          HTTPStatus.BAD_REQUEST)
            except (_sp.TimeoutExpired, OSError) as exc:
                _send(handler, {"error": "git_unavailable",
                                "detail": str(exc)}, HTTPStatus.SERVICE_UNAVAILABLE)
            return True
        if sub == "file" and len(parts) >= 6 and parts[5] == "read":
            rel = None
            if "path=" in (raw_path or ""):
                from urllib.parse import unquote
                rel = unquote(raw_path.split("path=", 1)[1].split("&", 1)[0])
            if not rel:
                _send(handler, {"error": "path required"}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                _send(handler, store().read_project_file(pid, rel))
            except FileNotFoundError:
                _send(handler, {"error": "file_not_found"}, HTTPStatus.NOT_FOUND)
            except PermissionError as exc:
                _send(handler, {"error": "workspace_not_trusted", "detail": str(exc)},
                      HTTPStatus.FORBIDDEN)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if sub == "git" and len(parts) >= 6:
            git_action = parts[5]
            if git_action == "status":
                from .service import get_git_status
                _send(handler, get_git_status(pid, store()))
                return True
            if git_action == "diff":
                staged = "staged" in (raw_path or "")
                from .service import get_git_diff
                _send(handler, get_git_diff(pid, store(), staged=staged))
                return True
            if git_action == "log":
                limit = 20
                if "limit=" in (raw_path or ""):
                    try:
                        limit = max(1, min(100, int(raw_path.split("limit=", 1)[1].split("&", 1)[0])))
                    except ValueError:
                        limit = 20
                from .service import get_git_log
                _send(handler, get_git_log(pid, store(), limit=limit))
                return True
            if git_action == "diff-stat":
                from .service import get_git_diff_stat
                _send(handler, get_git_diff_stat(pid, store()))
                return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    # ---------------- workspaces (extend projects infrastructure)
    if parts == ["api", "fleet", "workspaces"]:
        _send(handler, {"workspaces": store().list_projects()})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "workspaces":
        wid = parts[3]
        sub = parts[4] if len(parts) >= 5 else None
        if sub == "tree":
            path = ""
            if "path=" in (raw_path or ""):
                from urllib.parse import unquote
                path = unquote(raw_path.split("path=", 1)[1].split("&", 1)[0])
            try:
                _send(handler, {"entries": store().list_workspace_tree(wid, path=path)})
            except PermissionError:
                _send(handler, {"error": "workspace_not_trusted",
                                "detail": "Trust this workspace before reading its files"},
                      HTTPStatus.FORBIDDEN)
            return True
        if sub == "file":
            rel = None
            if "path=" in (raw_path or ""):
                from urllib.parse import unquote
                rel = unquote(raw_path.split("path=", 1)[1].split("&", 1)[0])
            if not rel:
                _send(handler, {"error": "path required"}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                _send(handler, store().read_workspace_file(wid, rel))
            except FileNotFoundError:
                _send(handler, {"error": "file_not_found"}, HTTPStatus.NOT_FOUND)
            except PermissionError as exc:
                _send(handler, {"error": "workspace_not_trusted", "detail": str(exc)},
                      HTTPStatus.FORBIDDEN)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if sub == "search":
            query = ""
            if "q=" in (raw_path or ""):
                from urllib.parse import unquote
                query = unquote(raw_path.split("q=", 1)[1].split("&", 1)[0])
            if not query:
                _send(handler, {"error": "query required"}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                _send(handler, {"results": store().search_workspace(wid, query)})
            except PermissionError as exc:
                _send(handler, {"error": "workspace_not_trusted", "detail": str(exc)},
                      HTTPStatus.FORBIDDEN)
            return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    # ---------------- changes (review workflow)
    if parts == ["api", "fleet", "changes"]:
        # GET /api/fleet/changes?turn=
        turn = None
        if "turn=" in (raw_path or ""):
            turn_str = raw_path.split("turn=", 1)[1].split("&", 1)[0]
            if turn_str.isdigit():
                turn = int(turn_str)
        # For now, return empty list - would be populated from git diff hunks
        _send(handler, {"changes": [], "turn": turn})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "changes":
        change_id = parts[3]
        # GET /api/fleet/changes/{id}
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    # ---------------- checkpoints (git snapshots)
    if parts == ["api", "fleet", "checkpoints"]:
        # GET /api/fleet/checkpoints - list checkpoints for a project
        project_id = None
        if "project_id=" in (raw_path or ""):
            project_id = raw_path.split("project_id=", 1)[1].split("&", 1)[0]
        # For now, return empty list - would use git tags or stashes
        _send(handler, {"checkpoints": [], "project_id": project_id})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "checkpoints":
        checkpoint_id = parts[3]
        # GET /api/fleet/checkpoints/{id}
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    # ---------------- pinned ECC catalog (read-only; Keel remains the runtime)
    if parts[:3] == ["api", "fleet", "ecc"]:
        from .. import ecc as _ecc

        if handler.command != "GET":
            _send(handler, {"error": "method_not_allowed"}, HTTPStatus.METHOD_NOT_ALLOWED)
            return True
        if parts == ["api", "fleet", "ecc"]:
            _send(handler, _ecc.summary())
            return True
        if parts == ["api", "fleet", "ecc", "agents"]:
            try:
                _send(handler, {"agents": _ecc.list_assets("agents"),
                                "revision": _ecc.UPSTREAM_REVISION})
            except Exception as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if len(parts) == 5 and parts[:4] == ["api", "fleet", "ecc", "agents"]:
            try:
                _send(handler, {"agent": _ecc.read_asset("agents", parts[4])})
            except FileNotFoundError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.NOT_FOUND)
            except (ValueError, OSError) as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if len(parts) == 5 and parts[:4] == ["api", "fleet", "ecc", "assets"]:
            category = parts[4]
            try:
                _send(handler, {"assets": _ecc.list_assets(category)})
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if len(parts) >= 6 and parts[:4] == ["api", "fleet", "ecc", "assets"]:
            category = parts[4]
            from urllib.parse import unquote as _unquote
            identifier = "/".join(_unquote(part) for part in parts[5:])
            try:
                _send(handler, {"asset": _ecc.read_asset(category, identifier)})
            except FileNotFoundError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.NOT_FOUND)
            except (ValueError, OSError) as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        # ---- verified, additive ECC capability + Agentic Harness read surface
        if parts[:4] == ["api", "fleet", "ecc", "harness"] and len(parts) == 5:
            from .. import ecc as _ecc
            from .. import ecc_harness as _eh
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(getattr(handler, "path", "")).query)
            view = parts[4]
            try:
                if view == "overview":
                    _send(handler, {
                        "ecc": _ecc.summary(),
                        "imported_agents": len(_eh.list_imported_agents()),
                        "tasks": len(_eh.list_tasks()),
                        "agents": len(_eh.list_hierarchy().get("roots", [])),
                        "activity": len(_eh.list_activity(limit=100)),
                        "note": "counts are recorded data only; no fabricated progress",
                    })
                    return True
                if view == "agents":
                    _send(handler, {"agents": _eh.list_imported_agents()})
                    return True
                if view == "tasks":
                    status = qs.get("status", [None])[0]
                    _send(handler, {"tasks": _eh.list_tasks(status=status)})
                    return True
                if view == "activity":
                    limit = qs.get("limit", ["100"])[0]
                    _send(handler, {"activity": _eh.list_activity(limit=int(limit))})
                    return True
                if view == "hierarchy":
                    _send(handler, _eh.list_hierarchy())
                    return True
                if view == "ecc2":
                    _send(handler, _eh.ecc2_info())
                    return True
            except (ValueError, OSError) as exc:
                _send(handler, {"error": "invalid_request"}, HTTPStatus.BAD_REQUEST)
                return True
            _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if parts == ["api", "fleet", "ecc", "security"]:
            from .. import agentshield as _shield
            _send(handler, _shield.status(query_version=False))
            return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    if parts == ["api", "fleet", "skills"]:
        from .. import skills as skills_mod
        try:
            found = skills_mod.discover()
        except Exception as exc:
            _send(handler, {"skills": [], "error": str(exc)})
            return True
        out = []
        for s in found:
            out.append({
                "name": s.name,
                "description": (s.description or "")[:300],
                "scope": s.scope,
                "source": s.source,
                "trusted": bool(s.trusted),
                "injection_suspects": len(s.injection_suspects),
            })
        out.sort(key=lambda s: (s["scope"] != "user", s["scope"] != "bundled", s["name"]))
        _send(handler, {"skills": out})
        return True

    if parts == ["api", "fleet", "skills", "manage"]:
        from .. import skills_manager as _sm
        from urllib.parse import urlparse, parse_qs
        qs = parse_qs(urlparse(getattr(handler, "path", "")).query)
        project_root = qs.get("project_root", [None])[0]
        try:
            from pathlib import Path as _P
            managed = _sm.list_managed(_P(project_root) if project_root else None)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"skills": managed})
        return True

    if parts == ["api", "fleet", "commands"]:
        from .. import commands as _cmds
        from urllib.parse import urlparse, parse_qs
        qs = parse_qs(urlparse(getattr(handler, "path", "")).query)
        project_root = qs.get("project_root", [None])[0]
        from pathlib import Path as _P
        root = _P(project_root) if project_root else _P.cwd()
        try:
            found = _cmds.discover(root)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        out = [{"name": c.name, "description": c.description,
                "source": c.source, "argument_hint": c.argument_hint}
               for c in found]
        _send(handler, {"commands": out})
        return True

    if parts == ["api", "fleet", "workflows"]:
        from .. import workflows as _wfs
        from urllib.parse import urlparse, parse_qs
        qs = parse_qs(urlparse(getattr(handler, "path", "")).query)
        project_root = qs.get("project_root", [None])[0]
        from pathlib import Path as _P
        root = _P(project_root) if project_root else None
        try:
            found = _wfs.discover(root)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        out = [{"name": w.name, "description": w.description, "source": w.source,
                "steps": len(w.steps)} for w in found]
        _send(handler, {"workflows": out})
        return True

    if parts == ["api", "fleet", "mcp", "servers"]:
        from .. import settings_store as _ss
        from ..mcp import parse_servers
        try:
            settings = _ss.load()
        except Exception:
            settings = {}
        servers = parse_servers(settings.get("mcpServers", {}))
        out = [{"name": s.name, "transport": s.transport, "scope": s.scope,
                "command": s.command, "url": s.url} for s in servers]
        _send(handler, {"servers": out})
        return True

    if parts == ["api", "fleet", "connectors"]:
        from . import connector_ops as _cops
        _send(handler, _cops.list_configured())
        return True

    if parts == ["api", "fleet", "keep-awake"]:
        from . import keepawake as _ka
        _send(handler, _ka.status())
        return True

    # ---------------- jobs (unified background jobs view)
    if parts == ["api", "fleet", "jobs"]:
        from . import shells as _shells
        from .. import terminal as _terminal
        from . import scheduler as _scheduler

        jobs = []

        # Add routine runs
        fleet_store = store()
        for routine in fleet_store.list_routines():
            runs = fleet_store.list_routine_runs(routine["id"], limit=10)
            for run in runs:
                if run.get("status") in ("running", "awaiting_approval"):
                    jobs.append({
                        "id": f"routine-run-{run['id']}",
                        "type": "routine_run",
                        "routine_id": routine["id"],
                        "routine_name": routine["name"],
                        "run_id": run["id"],
                        "task_id": run.get("task_id"),
                        "status": run["status"],
                        "scheduled_at": run.get("scheduled_at"),
                        "started_at": run.get("started_at"),
                        "summary": run.get("summary", ""),
                    })

        # Add active tasks
        for bot in fleet_store.list_bots():
            tasks = fleet_store.list_tasks(assigned_bot_id=bot["id"], status="in_progress", limit=50)
            for task in tasks:
                jobs.append({
                    "id": f"task-{task['id']}",
                    "type": "task",
                    "task_id": task["id"],
                    "title": task["title"],
                    "status": task["status"],
                    "progress": task.get("progress", 0),
                    "assigned_bot_id": bot["id"],
                    "created_at": task.get("created_at"),
                    "updated_at": task.get("updated_at"),
                })

        # Add background shells
        for shell in _shells.list_shells(include_internal=False):
            if shell.get("running"):
                jobs.append({
                    "id": f"shell-{shell['handle']}",
                    "type": "background_shell",
                    "handle": shell["handle"],
                    "command": shell["command"],
                    "shell": shell["shell"],
                    "pid": shell["pid"],
                    "started_at": shell["started_at"],
                    "bot_id": shell["bot_id"],
                })

        # Add interactive terminals
        term_mgr = _terminal.get_terminal_manager()
        for term in term_mgr.list():
            if term.get("running"):
                jobs.append({
                    "id": f"terminal-{term['id']}",
                    "type": "terminal",
                    "terminal_id": term["id"],
                    "cwd": term["cwd"],
                    "shell": term["shell"],
                    "command": term["command"],
                    "pid": term["pid"],
                    "created_at": term["created_at"],
                    "size": term["size"],
                })

        # Sort by creation time (newest first) - convert to float for comparison
        def _get_sort_key(job):
            for key in ("created_at", "started_at", "scheduled_at"):
                val = job.get(key)
                if val is not None:
                    try:
                        # Try to parse as ISO timestamp string
                        if isinstance(val, str):
                            from datetime import datetime, timezone
                            return datetime.fromisoformat(val.replace("Z", "+00:00")).timestamp()
                        # If already a number (float timestamp)
                        return float(val)
                    except (ValueError, TypeError):
                        continue
            return 0.0

        jobs.sort(key=_get_sort_key, reverse=True)

        _send(handler, {"jobs": jobs})
        return True

    if parts == ["api", "fleet", "shells"]:
        bot_id = None
        if "bot_id=" in (raw_path or ""):
            bot_id = raw_path.split("bot_id=", 1)[1].split("&", 1)[0] or None
        from . import shells as _shells
        listing = _shells.list_shells(bot_id)
        _send(handler, {"shells": listing,
                        "running": sum(1 for s in listing if s.get("running"))})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "shells":
        handle = parts[3]
        if handle == "clear" and parts[4:] == ["finished"]:
            from . import shells as _shells
            _send(handler, {"cleared": _shells.clear_finished()})
            return True
        from . import shells as _shells
        extra = parts[4] if len(parts) >= 5 else None
        if extra == "output":
            _send(handler, _shells.read_output(handle))
            return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    return False


# --------------------------------------------------------------- POST

def dispatch_post(handler, *, _authorized, _origin_ok):
    path = handler.path.split("?", 1)[0]

    if path.startswith("/fleet"):
        return False  # read-only shell; writes all go through /api/fleet/*

    if not path.startswith("/api/fleet"):
        return False
    if not _origin_ok() or not _authorized():
        _send(handler, {"refused": "origin or token mismatch"},
              HTTPStatus.FORBIDDEN)
        return True

    parts = _path_parts(path)

    # ---- verified, additive ECC capability + Agentic Harness actions
    # Only an explicit whitelist of (function, allowed body keys) is reachable.
    if parts[:4] == ["api", "fleet", "ecc", "harness"] and len(parts) == 5 \
            and parts[4] == "action":
        from .. import ecc_harness as _eh
        _harness_actions = {
            "import_agent": ("asset_id", "project_id", "name"),
            "list_imported_agents": (),
            "enable_agent": ("import_id", "enabled"),
            "remove_agent": ("import_id",),
            "import_rule": ("asset_id", "scope"),
            "import_context": ("asset_id", "scope"),
            "review_hook": ("asset_id", "approved", "argv"),
            "workflow_compatibility": ("asset_id",),
            "validate_mcp_config": ("asset_id",),
            "import_mcp_config": ("asset_id", "approved"),
            "inspect_integration": ("asset_id",),
            "inspect_plugin": ("asset_id",),
            "inspect_manifest": ("asset_id",),
            "register_agent": ("name", "role", "parent_id", "worktree", "agent_id"),
            "create_task": ("name", "description", "assigned_agent", "parent_task",
                            "dependencies", "priority", "acceptance_criteria"),
            "assign_task": ("task_id", "agent_id"),
            "update_agent_state": ("agent_id", "state", "note"),
            "append_event": ("agent_id", "kind", "summary", "task_id", "data"),
            "record_handoff": ("task_id", "agent_id", "summary", "files_changed",
                               "tests", "risks", "verification"),
        }
        payload, err = _read_json(handler, limit=8192)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        action = str(payload.get("action", "")).strip()
        allowed = _harness_actions.get(action)
        if allowed is None:
            _send(handler, {"error": "unknown_action"}, HTTPStatus.BAD_REQUEST)
            return True
        kwargs = {key: payload[key] for key in allowed if key in payload}
        try:
            result = getattr(_eh, action)(**kwargs)
        except (_eh.HarnessError, _eh.UnsupportedError, ValueError, KeyError,
                TypeError, RuntimeError) as exc:
            _send(handler, {"ok": False, "error": type(exc).__name__,
                            "detail": str(exc)[:300]}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"ok": True, "action": action, "result": result})
        return True

    if parts == ["api", "fleet", "ecc", "security", "scan"]:
        from .. import agentshield as _shield
        payload, err = _read_json(handler, limit=4096)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        paths = payload.get("paths")
        if paths is not None and (not isinstance(paths, list) or len(paths) > 20):
            _send(handler, {"error": "invalid_paths"}, HTTPStatus.BAD_REQUEST)
            return True
        try:
            result = (_shield.scan(paths) if paths else _shield.scan_ecc_assets())
        except (ValueError, OSError) as exc:
            _send(handler, {"ok": False, "error": type(exc).__name__,
                            "detail": str(exc)[:300]}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, result)
        return True

    if parts == ["api", "fleet", "providers", "catalog"]:
        from . import session_keys
        payload, err = _read_json(handler, limit=1024)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip().lower()
        source = str(payload.get("source", "live")).strip().lower()
        if source == "offline":
            from ..provider_catalog import CatalogError, catalog_info, model_ids

            try:
                models = model_ids(name)
            except CatalogError as exc:
                _send(handler, {"ok": False, "error": "unknown_provider",
                                "detail": str(exc)},
                      HTTPStatus.BAD_REQUEST)
                return True
            info = catalog_info()
            _send(handler, {
                "ok": True,
                "provider": name,
                "source": "offline",
                "catalog_version": info.version,
                "models": models,
                "model_count": len(models),
            })
            return True
        cap = provider_registry.capability(name)
        if cap is None:
            _send(handler, {"ok": False, "error": "unknown_provider",
                            "detail": f"unknown provider {name!r}"},
                  HTTPStatus.BAD_REQUEST)
            return True
        key = os.environ.get(cap.env_var, "").strip()
        if not key:
            _send(handler, {"ok": False, "error": "not_configured",
                            "detail": f"{name}: no key in env or session"})
            return True
        try:
            models, models_meta = session_keys.fetch_models_with_meta(name, key)
        except session_keys.ProviderKeyError as exc:
            _send(handler, {"ok": False, "error": exc.category,
                            "detail": exc.detail})
            return True
        _send(handler, {"ok": True, "provider": name, "models": models,
                        "model_count": len(models),
                        "models_meta": models_meta,
                        "key_source": ("session" if session_keys.is_session_key(name)
                                       else f"env:{cap.env_var}")})
        return True

    if parts == ["api", "fleet", "providers", "credential"]:
        from . import session_keys
        payload, err = _read_json(handler, limit=4096)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip().lower()
        key = str(payload.get("key", "")).strip()
        cap = provider_registry.capability(name)
        if cap is None:
            _send(handler, {"ok": False, "error": "unknown_provider",
                            "detail": f"unknown provider {name!r}"},
                  HTTPStatus.BAD_REQUEST)
            return True
        if not key or len(key) > 512:
            _send(handler, {"ok": False, "error": "bad_key",
                            "detail": "key must be 1–512 characters"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            models, models_meta = session_keys.fetch_models_with_meta(name, key)
        except session_keys.ProviderKeyError as exc:
            _send(handler, {"ok": False, "error": exc.category,
                            "detail": exc.detail})
            return True
        session_keys.set_session_key(name, key)
        _log_safe = name
        import logging
        logging.getLogger("keel.fleet").info(
            "session key accepted for provider %s (%d models)",
            _log_safe, len(models))
        _send(handler, {"ok": True, "provider": name,
                        "models": models, "model_count": len(models),
                        "models_meta": models_meta,
                        "key_source": "session",
                        "note": "held for this process only; nothing was "
                                "written to disk. Restart the bridge to forget."})
        return True

    if parts == ["api", "fleet", "providers", "credential", "clear"]:
        from . import session_keys
        payload, err = _read_json(handler, limit=1024)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip().lower()
        cleared = session_keys.clear_session_key(name)
        if not cleared:
            _send(handler, {"ok": False,
                            "error": "not_session_key",
                            "detail": "no session key to clear for this "
                                      "provider; its key (if any) came from "
                                      "the environment and is untouched"})
            return True
        _send(handler, {"ok": True, "provider": name})
        return True

    if parts == ["api", "fleet", "providers", "save"]:
        from . import session_keys
        from .. import settings_store
        payload, err = _read_json(handler, limit=4096)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip().lower()
        key = str(payload.get("key", "")).strip()
        cap = provider_registry.capability(name)
        if cap is None:
            _send(handler, {"ok": False, "error": "unknown_provider",
                            "detail": f"unknown provider {name!r}"},
                  HTTPStatus.BAD_REQUEST)
            return True
        if not key or len(key) > 512:
            _send(handler, {"ok": False, "error": "bad_key",
                            "detail": "key must be 1-512 characters"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            models, models_meta = session_keys.fetch_models_with_meta(name, key)
        except session_keys.ProviderKeyError as exc:
            _send(handler, {"ok": False, "error": exc.category,
                            "detail": exc.detail})
            return True
        settings_store.save_provider_key(name, key)
        _send(handler, {"ok": True, "provider": name,
                        "models": models, "model_count": len(models),
                        "models_meta": models_meta,
                        "hint": key[-4:],
                        "note": "saved to ~/.keel/settings.json (this machine "
                                "only) and applied to this bridge process. "
                                "Shell env vars still take precedence."})
        return True

    if parts == ["api", "fleet", "providers", "remove"]:
        from .. import settings_store
        payload, err = _read_json(handler, limit=1024)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip().lower()
        removed = settings_store.remove_provider_key(name)
        if not removed:
            _send(handler, {"ok": False, "error": "not_saved",
                            "detail": f"{name}: no stored key; env vars are "
                                      "never touched by this route"})
            return True
        _send(handler, {"ok": True, "provider": name})
        return True

    if parts == ["api", "fleet", "bots"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip()
        role = str(payload.get("role", "")).strip()
        if not name:
            _send(handler, {"error": "name must not be empty"},
                  HTTPStatus.BAD_REQUEST)
            return True
        engine = str(payload.get("engine", "provider"))
        notes = str(payload.get("notes", ""))[:4096]
        if engine not in ("provider", "echo"):
            engine = "provider"
        avatar_hue = payload.get("avatar_hue")
        try:
            bot = store().create_bot(name=name, role=role, engine=engine,
                                     notes=notes,
                                     avatar_hue=int(avatar_hue) if avatar_hue is not None else None)
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"bot": bot}, HTTPStatus.CREATED)
        return True

    # ---------------- sessions (compat sessions are bots with kind='session')
    if parts == ["api", "fleet", "sessions"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip()
        project_id = str(payload.get("project_id", "")).strip() or None
        parent_session_id = str(payload.get("parent_session_id", "")).strip() or None
        if not name:
            _send(handler, {"error": "name must not be empty"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            session = store().create_session(
                name=name, project_id=project_id, parent_session_id=parent_session_id)
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"session": session}, HTTPStatus.CREATED)
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "sessions":
        session_id = parts[3] if len(parts) >= 4 else None
        if not session_id:
            return False
        action = parts[4] if len(parts) >= 5 else None
        session = store().get_session(session_id)
        if session is None:
            _send(handler, {"error": "session_not_found"}, HTTPStatus.NOT_FOUND)
            return True

        # PATCH /sessions/{id} - rename session (also support POST with action=update)
        if action == "update" or (
                handler.command == "PATCH" and action is None):
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                updated = store().update_session(session_id, **payload)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return True
            if updated is None:
                _send(handler, {"error": "session_not_found"}, HTTPStatus.NOT_FOUND)
                return True
            _send(handler, {"session": updated})
            return True

        if action == "delete" or handler.command == "DELETE":
            deleted = store().delete_session(session_id)
            _send(handler, {"deleted": bool(deleted)})
            return True

        if action == "fork":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            name = str(payload.get("name", "")).strip() or None
            forked = store().fork_session(session_id, name=name)
            if forked is None:
                _send(handler, {"error": "session_not_found"}, HTTPStatus.NOT_FOUND)
                return True
            _send(handler, {"session": forked}, HTTPStatus.CREATED)
            return True

        return False

    if parts == ["api", "fleet", "groups"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip()
        bot_ids = payload.get("bot_ids", [])
        if not isinstance(bot_ids, list):
            _send(handler, {"error": "bot_ids must be a list"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            group = store().create_group(name=name,
                                         bot_ids=[str(b) for b in bot_ids])
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"group": group}, HTTPStatus.CREATED)
        return True

    if parts == ["api", "fleet", "keep-awake"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        from . import keepawake as _ka
        if bool(payload.get("on")):
            _send(handler, _ka.set_on(store()))
        else:
            _send(handler, _ka.set_off())
        return True

    if len(parts) == 5 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "shells" and parts[4] == "kill":
        from . import shells as _shells
        _send(handler, _shells.kill(parts[3]))
        return True

    # ---------------- connectors — add / test / remove
    if parts == ["api", "fleet", "connectors", "add"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        from . import connector_ops as _cops
        preset = str(payload.get("preset", "")).strip().lower()
        env = payload.get("env") if isinstance(payload.get("env"), dict) else None
        args = payload.get("args") if isinstance(payload.get("args"), list) else []
        try:
            if preset:
                spec = _cops.preset_spec(preset,
                                         [str(a) for a in args],
                                         {str(k): str(v) for k, v in (env or {}).items()})
                name = str(payload.get("name") or preset or "connector").strip()
                _send(handler, _cops.add_connector(name, spec["command"], spec["args"], spec.get("env")))
            else:
                name = str(payload.get("name", "")).strip()
                command = str(payload.get("command", "")).strip()
                env_dict = {str(k): str(v) for k, v in (env or {}).items()} if env else None
                _send(handler, _cops.add_connector(name, command,
                                                   [str(a) for a in (payload.get("args") or [])],
                                                   env_dict))
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
        return True

    if parts == ["api", "fleet", "connectors", "test"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip()
        if not name:
            _send(handler, {"error": "name required"}, HTTPStatus.BAD_REQUEST)
            return True
        from ..mcp import parse_servers, McpServer
        from ..settings import resolve, default_state_root
        from pathlib import Path as _Path
        try:
            resolved = resolve(state_root=default_state_root(), cwd=_Path.cwd())
            servers = parse_servers(resolved.value.get("mcpServers", {}) or {})
        except Exception as exc:
            _send(handler, {"error": f"settings resolve failed: {exc}"},
                  HTTPStatus.BAD_GATEWAY)
            return True
        target = next((s for s in servers if s.name == name), None)
        if target is None:
            _send(handler, {"error": f"connector {name!r} is not configured"},
                  HTTPStatus.NOT_FOUND)
            return True
        server = McpServer(target, timeout=25.0)
        try:
            server.start()
            tools = [{"name": t.get("name"),
                      "description": str(t.get("description", ""))[:120]}
                     for t in server.tools]
            _send(handler, {"ok": True, "name": name,
                            "tool_count": len(tools), "tools": tools})
        except Exception as exc:
            _send(handler, {"ok": False, "name": name,
                            "error": (str(exc) or "handshake failed")[:300]})
        finally:
            server._kill()
        return True

    if parts == ["api", "fleet", "connectors", "remove"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = str(payload.get("name", "")).strip()
        if not name:
            _send(handler, {"error": "name required"}, HTTPStatus.BAD_REQUEST)
            return True
        from . import connector_ops as _cops
        _send(handler, _cops.remove_connector(name))
        return True

    # ---------------- project — get/create its dedicated chat
    if len(parts) == 5 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "projects" and parts[4] == "chat":
        pid = parts[3]
        proj = store().get_project(pid)
        if proj is None:
            _send(handler, {"error": "project_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        bot = store().chat_for_project(pid)
        _send(handler, {"bot": bot}, HTTPStatus.OK)
        return True

    # ---------------- projects — terminal exec in the picked folder
    if len(parts) == 6 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "projects" and parts[4] == "terminal" \
            and parts[5] == "exec":
        pid = parts[3]
        proj = store().get_project(pid)
        if not proj:
            _send(handler, {"error": "project_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if not proj.get("trusted"):
            _send(handler, {"error": "workspace_not_trusted",
                            "detail": "Trust this workspace before running commands in it"},
                  HTTPStatus.FORBIDDEN)
            return True
        payload, err = _read_json(handler, limit=64 * 1024)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        command = str(payload.get("command", "")).strip()
        if not command:
            _send(handler, {"error": "command must not be empty"},
                  HTTPStatus.BAD_REQUEST)
            return True
        shell = str(payload.get("shell", "")).strip() or None
        cols = int(payload.get("cols", 80))
        rows = int(payload.get("rows", 24))
        from .. import terminal as _terminal
        try:
            term = _terminal.get_terminal_manager().create(
                cwd=proj["path"], shell=shell, command=command, cols=cols, rows=rows
            )
        except Exception as exc:
            _send(handler, {"error": f"failed to create terminal: {exc}"},
                  HTTPStatus.INTERNAL_SERVER_ERROR)
            return True
        # Return terminal info with WebSocket URL for the client to connect
        ws_url = f"/terminals/{term.id}"
        _send(handler, {
            "terminal": term.to_dict(),
            "websocket_url": ws_url,
        }, HTTPStatus.CREATED)
        return True

    # ---------------- projects — mutating subroutes (POST)
    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "projects":
        pid = parts[3]
        sub = parts[4] if len(parts) >= 5 else None
        if sub == "trust":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            trusted = bool(payload.get("trusted"))
            proj = store().set_project_trusted(pid, trusted)
            _send(handler, {"project": proj} if proj else {"error": "not_found"},
                  200 if proj else 404)
            return True
        if sub == "open":
            proj = store().open_project(pid)
            _send(handler, {"project": proj} if proj else {"error": "not_found"},
                  200 if proj else 404)
            return True
        if sub == "remove":
            ok = store().remove_project(pid)
            _send(handler, {"removed": ok})
            return True
        if sub == "model":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            proj = store().set_project_model(pid, payload.get("model"))
            _send(handler, {"project": proj} if proj else {"error": "not_found"},
                  200 if proj else 404)
            return True
        if sub == "git" and len(parts) >= 6:
            git_action = parts[5]
            if git_action == "init":
                from .service import git_init
                result = git_init(pid, store())
                _send(handler, result, 200 if result.get("ok") else HTTPStatus.CONFLICT)
                return True
            if git_action == "commit":
                payload, err = _read_json(handler)
                if err:
                    _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                    return True
                message = str(payload.get("message", "")).strip()
                if not message:
                    _send(handler, {"error": "message required"}, HTTPStatus.BAD_REQUEST)
                    return True
                add_all = bool(payload.get("add_all", True))
                from .service import git_commit
                result = git_commit(pid, store(), message, add_all=add_all)
                _send(handler, result, 200 if result.get("ok") else HTTPStatus.CONFLICT)
                return True
        if sub == "file" and len(parts) >= 6 and parts[5] == "write":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            rel = str(payload.get("path", "")).strip()
            content = str(payload.get("content", ""))
            if not rel:
                _send(handler, {"error": "path required"}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                _send(handler, store().write_project_file(pid, rel, content))
            except PermissionError as exc:
                _send(handler, {"error": "workspace_not_trusted", "detail": str(exc)},
                      HTTPStatus.FORBIDDEN)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    # ---------------- projects — user picks a folder on their computer
    if parts == ["api", "fleet", "projects"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        path = str(payload.get("path", "")).strip().strip('"')
        if not path:
            _send(handler, {"error": "path must not be empty"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            proj = store().create_project(path=path,
                                          name=(str(payload.get("name", "")).strip()
                                                or None))
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"project": proj}, HTTPStatus.CREATED)
        return True

    # ---------------- workspaces — create (open + trust in one call)
    if parts == ["api", "fleet", "workspaces"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        path = str(payload.get("path", "")).strip().strip('"')
        if not path:
            _send(handler, {"error": "path must not be empty"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            proj = store().create_project(path=path,
                                          name=(str(payload.get("name", "")).strip()
                                                or None))
            # Auto-trust the workspace
            proj = store().set_project_trusted(proj["id"], True)
            # Also open it (update last_opened_at)
            proj = store().open_project(proj["id"])
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"workspace": proj}, HTTPStatus.CREATED)
        return True

    # ---------------- workspaces — mutating subroutes (POST)
    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "workspaces":
        wid = parts[3]
        sub = parts[4] if len(parts) >= 5 else None
        if sub == "trust":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            trusted = bool(payload.get("trusted"))
            proj = store().set_project_trusted(wid, trusted)
            _send(handler, {"workspace": proj} if proj else {"error": "not_found"},
                  200 if proj else 404)
            return True
        if sub == "open":
            proj = store().open_project(wid)
            _send(handler, {"workspace": proj} if proj else {"error": "not_found"},
                  200 if proj else 404)
            return True
        if sub == "file":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            rel = str(payload.get("path", "")).strip()
            content = str(payload.get("content", ""))
            if not rel:
                _send(handler, {"error": "path required"}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                _send(handler, store().write_workspace_file(wid, rel, content))
            except PermissionError as exc:
                _send(handler, {"error": "workspace_not_trusted", "detail": str(exc)},
                      HTTPStatus.FORBIDDEN)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if sub == "file-ops":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            operation = str(payload.get("operation", "")).strip()
            src = str(payload.get("src", "")).strip()
            dst = str(payload.get("dst", "")).strip()
            if not operation or not src:
                _send(handler, {"error": "operation and src required"},
                      HTTPStatus.BAD_REQUEST)
                return True
            try:
                _send(handler, store().workspace_file_ops(wid, operation=operation,
                                                           src=src, dst=dst))
            except PermissionError as exc:
                _send(handler, {"error": "workspace_not_trusted", "detail": str(exc)},
                      HTTPStatus.FORBIDDEN)
            except (ValueError, FileNotFoundError) as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
        return True

    # ---------------- tasks (F2) — user-facing CRUD
    if parts == ["api", "fleet", "tasks"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        try:
            task = store().create_task(
                title=str(payload.get("title", "")),
                description=str(payload.get("description", "")),
                priority=str(payload.get("priority", "normal")),
                assigned_bot_id=(str(payload["assigned_bot_id"]).strip()
                                 if payload.get("assigned_bot_id") else None),
                created_by="user",
                source="user",
                source_task_id=(str(payload["source_task_id"]).strip()
                                if payload.get("source_task_id") else None))
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        if task.get("assigned_bot_id"):
            store().append_row(task["assigned_bot_id"], "notice", {
                "text": f"Task assigned by operator: “{task['title']}” "
                        f"(id {task['id']})",
                "level": "info",
                "icon": "task"})
        _fire_task_hook("TaskCreated", {
            "task_id": task["id"],
            "title": task["title"],
            "status": task.get("status", "pending"),
            "source": "user",
        })
        _send(handler, {"task": task}, HTTPStatus.CREATED)
        return True

    if parts == ["api", "fleet", "tasks", "reorder"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        ids = payload.get("ids") or []
        if not isinstance(ids, list):
            _send(handler, {"error": "ids must be a list"}, HTTPStatus.BAD_REQUEST)
            return True
        tasks = store().reorder_tasks([str(i) for i in ids], actor="user")
        _send(handler, {"tasks": tasks})
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "tasks":
        tid = parts[3]
        action = parts[4] if len(parts) >= 5 else None
        if action == "undo":
            try:
                undone = store().undo_task(tid, actor="user")
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.CONFLICT)
                return True
            if undone is None:
                _send(handler, {"error": "task_not_found"},
                      HTTPStatus.NOT_FOUND)
                return True
            _send(handler, {"task": undone})
            return True
        task = store().get_task(tid)
        if task is None:
            _send(handler, {"error": "task_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        payload, err = _read_json(handler) if action in (
            "update", "assign") else ({}, None)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        if action == "update":
            fields = {}
            if "title" in payload:
                fields["title"] = payload["title"]
            if "description" in payload:
                fields["description"] = payload["description"]
            if "priority" in payload:
                fields["priority"] = payload["priority"]
            try:
                updated = store().update_task(
                    tid, actor="user",
                    status=(str(payload["status"]).strip().lower()
                            if payload.get("status") else None),
                    progress=(int(payload["progress"])
                              if payload.get("progress") is not None else None),
                    note=(str(payload["note"]) if payload.get("note") else None),
                    fields=fields or None)
            except (ValueError, TypeError) as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return True
            if (str(updated.get("status", "")).lower() == "completed"
                    and str(task.get("status", "")).lower() != "completed"):
                _fire_task_hook("TaskCompleted", {
                    "task_id": tid,
                    "title": updated.get("title", ""),
                    "status": "completed",
                    "source": "user",
                })
            _send(handler, {"task": updated})
            return True
        if action == "assign":
            assignee = payload.get("assigned_bot_id")
            assignee = str(assignee).strip() if assignee else None
            try:
                updated = store().assign_task(tid, assignee, actor="user")
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return True
            if updated and updated.get("assigned_bot_id"):
                store().append_row(updated["assigned_bot_id"], "notice", {
                    "text": f"Task assigned by operator: “{updated['title']}” "
                            f"(id {tid})",
                    "level": "info",
                    "icon": "task"})
            _send(handler, {"task": updated})
            return True
        if action == "cancel":
            updated = store().update_task(tid, actor="user", status="cancelled")
            _send(handler, {"task": updated})
            return True
        if action == "delete":
            deleted = store().delete_task(tid)
            _send(handler, {"deleted": bool(deleted)})
            return True
        return False

    # ---------------- routines (F4) — create/update/enable/pause/run/delete
    if parts == ["api", "fleet", "routines"]:
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        try:
            routine = store().create_routine(
                name=str(payload.get("name", "")),
                bot_id=str(payload.get("bot_id", "")),
                prompt=str(payload.get("prompt", "")),
                cron_expr=str(payload.get("cron_expr", "")),
                timezone=str(payload.get("timezone", "UTC")),
                enabled=bool(payload.get("enabled", True)),
                created_by="user")
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"routine": routine}, HTTPStatus.CREATED)
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "routines":
        rid = parts[3]
        action = parts[4] if len(parts) >= 5 else None
        routine = store().get_routine(rid)
        if routine is None:
            _send(handler, {"error": "routine_not_found"},
                  HTTPStatus.NOT_FOUND)
            return True
        if action == "update":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                updated = store().update_routine(rid, fields=payload)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return True
            _send(handler, {"routine": updated})
            return True
        if action in ("enable", "disable", "pause", "resume"):
            payload, err = _read_json(handler) if action == "pause" else ({}, None)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            if action == "enable":
                updated = store().update_routine(rid, fields={"enabled": True})
            elif action == "disable":
                updated = store().update_routine(rid, fields={"enabled": False})
            elif action == "pause":
                updated = store().update_routine(
                    rid, fields={"paused": True,
                                 "pause_reason": str(payload.get("reason", ""))[:200]})
            else:  # resume
                updated = store().update_routine(
                    rid, fields={"paused": False, "pause_reason": ""})
            _send(handler, {"routine": updated})
            return True
        if action == "run":
            if routine.get("paused"):
                _send(handler, {"error": "routine is paused"},
                      HTTPStatus.CONFLICT)
                return True
            if not routine.get("enabled"):
                _send(handler, {"error": "routine is disabled"},
                      HTTPStatus.CONFLICT)
                return True
            if not store().claim_routine(rid):
                _send(handler, {"error": "routine is already running"},
                      HTTPStatus.CONFLICT)
                return True
            def _go():
                from . import scheduler as _sched
                try:
                    _sched.execute_routine(store(), routine,
                                           scheduled_at=None, manual=True)
                except Exception:
                    try:
                        store().release_routine(rid)
                    except Exception:
                        pass
            threading.Thread(target=_go, name=f"fleet-routine-now-{rid}",
                             daemon=True).start()
            _send(handler, {"queued": True, "routine_id": rid},
                  HTTPStatus.ACCEPTED)
            return True
        if action == "delete":
            deleted = store().delete_routine(rid)
            _send(handler, {"deleted": bool(deleted)})
            return True
        return False

    # ---------------- library (F2) — user upload + delete
    if parts == ["api", "fleet", "library"]:
        payload, err = _read_json(handler, limit=6_000_000)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        from . import library as library_fs
        name = str(payload.get("filename", "")).strip()
        bot_id = str(payload.get("bot_id", "")).strip()
        if not bot_id or store().get_bot(bot_id) is None:
            _send(handler, {"error": "unknown or missing bot_id"},
                  HTTPStatus.BAD_REQUEST)
            return True
        try:
            name = library_fs.validate_filename(name)
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        task_id = str(payload.get("task_id") or "").strip() or None
        if task_id and store().get_task(task_id) is None:
            _send(handler, {"error": "unknown task_id"}, HTTPStatus.BAD_REQUEST)
            return True
        import base64 as _b64
        try:
            if "content_base64" in payload:
                data = _b64.b64decode(str(payload["content_base64"]),
                                      validate=True)
            else:
                data = str(payload.get("content", "")).encode("utf-8")
        except Exception:
            _send(handler, {"error": "content_base64 is not valid base64"},
                  HTTPStatus.BAD_REQUEST)
            return True
        if len(data) > library_fs.MAX_FILE_BYTES:
            _send(handler, {"error": f"file too large "
                            f"(max {library_fs.MAX_FILE_BYTES} bytes)"},
                  HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return True
        try:
            library_fs.check_quota(store().list_library(
                bot_id=bot_id, limit=10000), len(data))
        except ValueError as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        import hashlib
        import secrets
        sha = hashlib.sha256(data).hexdigest()
        file_id = "f_" + secrets.token_hex(6)
        try:
            library_fs.write_bytes(bot_id, file_id, data)
        except OSError as exc:
            _send(handler, {"error": f"could not write the file: {exc}"},
                  HTTPStatus.INTERNAL_SERVER_ERROR)
            return True
        entry = store().create_library_entry(
            bot_id=bot_id, name=name,
            mime=(str(payload["mime"])[:120] if payload.get("mime")
                  else library_fs.guess_mime(name)),
            size=len(data), sha256=sha, task_id=task_id, source="user",
            file_id=file_id)
        _send(handler, {"file": entry}, HTTPStatus.CREATED)
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "library":
        fid = parts[3]
        action = parts[4] if len(parts) >= 5 else None
        if action == "delete":
            from . import library as library_fs
            entry = store().delete_library_entry(fid)
            if entry is None:
                _send(handler, {"error": "file_not_found"},
                      HTTPStatus.NOT_FOUND)
                return True
            library_fs.delete_file(entry["bot_id"], entry["id"])
            _send(handler, {"deleted": True})
            return True
        return False

    if len(parts) >= 3 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "groups":
        gid = parts[3] if len(parts) >= 4 else None
        if not gid:
            return False
        action = parts[4] if len(parts) >= 5 else None

        if action == "delete":
            deleted = store().delete_group(gid)
            _send(handler, {"deleted": bool(deleted)})
            return True

        if action == "messages":
            group = store().get_group(gid)
            if group is None:
                _send(handler, {"error": "group_not_found"},
                      HTTPStatus.NOT_FOUND)
                return True
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            content = str(payload.get("content", "")).strip()
            if not content:
                _send(handler, {"error": "content must not be empty"},
                      HTTPStatus.BAD_REQUEST)
                return True
            if len(content) > 32_000:
                _send(handler, {"error": "content too long"},
                      HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return True
            user_row = store().append_group_row(gid, "user", "message", {
                "role": "user",
                "content": content,
            })
            lock, started = _groups.start_group_round(store(), group, content)
            if not started:
                _send(handler, {"queued": False,
                                "busy": True,
                                "seq": user_row["seq"]},
                      HTTPStatus.CONFLICT)
                return True
            _send(handler, {"queued": True, "seq": user_row["seq"]},
                  HTTPStatus.ACCEPTED)
            return True
        return False

    if len(parts) >= 3 and parts[0] == "api" and parts[1] == "fleet" and parts[2] == "bots":
        bot_id = parts[3] if len(parts) >= 4 else None
        if not bot_id:
            return False
        action = parts[4] if len(parts) >= 5 else None
        bot = store().get_bot(bot_id)
        if bot is None:
            _send(handler, {"error": "bot_not_found"}, HTTPStatus.NOT_FOUND)
            return True

        if action == "fork":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            name = str(payload.get("name", "")).strip() or None
            up_to = payload.get("up_to_seq")
            try:
                up_to_seq = int(up_to) if up_to is not None else None
            except (TypeError, ValueError):
                _send(handler, {"error": "up_to_seq must be an integer"},
                      HTTPStatus.BAD_REQUEST)
                return True
            forked = store().fork_bot(bot_id, name=name, up_to_seq=up_to_seq)
            _send(handler, {"bot": forked}, HTTPStatus.CREATED)
            return True

        if action == "rewind":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                from_seq = int(payload.get("from_seq") or 0)
            except (TypeError, ValueError):
                _send(handler, {"error": "from_seq must be an integer"},
                      HTTPStatus.BAD_REQUEST)
                return True
            if from_seq <= 0:
                _send(handler, {"error": "from_seq must be positive"},
                      HTTPStatus.BAD_REQUEST)
                return True
            deleted = store().delete_rows_from(bot_id, from_seq)
            _send(handler, {"rows": deleted, "deleted": len(deleted)})
            return True

        if action == "restore":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            rows = payload.get("rows")
            if not isinstance(rows, list):
                _send(handler, {"error": "rows must be a list"},
                      HTTPStatus.BAD_REQUEST)
                return True
            restored = store().restore_rows(bot_id, rows)
            _send(handler, {"restored": restored})
            return True

        if action == "asks" and len(parts) >= 7:
            ask_id = parts[5]
            sub = parts[6]
            if sub == "answer":
                payload, err = _read_json(handler)
                if err:
                    _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                    return True
                answer = str(payload.get("answer", "")).strip()
                if not answer:
                    _send(handler, {"error": "answer must not be empty"},
                          HTTPStatus.BAD_REQUEST)
                    return True
                from . import asks as _asks
                ok = _asks.broker.answer(bot_id, ask_id, answer)
                if not ok:
                    _send(handler, {"error": "ask_not_found_or_expired"},
                          HTTPStatus.NOT_FOUND)
                    return True
                _send(handler, {"ok": True})
                return True

        if action == "messages":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            content = str(payload.get("content", "")).strip()
            if not content:
                _send(handler, {"error": "content must not be empty"},
                      HTTPStatus.BAD_REQUEST)
                return True
            if len(content) > 32_000:
                _send(handler, {"error": "content too long"},
                      HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return True
            mode = str(payload.get("mode", "build")).strip().lower()
            if mode not in ("build", "plan", "autopilot", "acceptEdits"):
                mode = "build"
            # A bot bound to a project must run in that project's trusted
            # folder, never in the Keel state root. Trust is enforced here, at
            # the Python boundary, not only by the renderer.
            workdir: str | None = None
            project_id = store().project_id_of(bot_id)
            if project_id:
                project = store().get_project(project_id)
                if not project or not project.get("trusted"):
                    _send(handler, {"error": "workspace_not_trusted"},
                          HTTPStatus.FORBIDDEN)
                    return True
                workdir = str(project.get("path") or "") or None
            # engine gate — F0/F-provider: echo + provider both wired here
            if bot["engine"] == "echo":
                seq_bot = store().append_row(bot_id, "message", {
                    "role": "user",
                    "content": content,
                })
                lock, started = _echo.start_turn(store(), bot, content)
            elif bot["engine"] == "provider":
                seq_bot = store().append_row(bot_id, "message", {
                    "role": "user",
                    "content": content,
                })
                lock, started = _provider_turn.start_provider_turn(
                    store(), bot, content, permission_mode=mode,
                    workdir=workdir)
            else:
                _send(handler, {"error": "unknown_engine",
                                "detail": f"engine {bot['engine']!r} not supported"},
                      HTTPStatus.CONFLICT)
                return True
            if not started:
                _send(handler, {"queued": False,
                                "busy": True,
                                "seq": seq_bot["seq"]},
                      HTTPStatus.CONFLICT)
                return True
            _send(handler, {"queued": True, "seq": seq_bot["seq"]},
                  HTTPStatus.ACCEPTED)
            return True

        if action == "cancel":
            cancelled = _turn_core.cancel_active_turn(bot_id)
            _send(handler, {"cancelled": bool(cancelled)})
            return True

        if action == "update":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            try:
                updated = store().update_bot(bot_id, **payload)
            except ValueError as exc:
                _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return True
            _send(handler, {"bot": updated})
            return True

        if action == "delete":
            deleted = store().delete_bot(bot_id)
            _send(handler, {"deleted": bool(deleted)})
            return True

        if action == "policies":
            sub = parts[5] if len(parts) > 5 else None
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            if sub == "revoke":
                tool_name = str(payload.get("tool_name", "")).strip()
                if not tool_name:
                    _send(handler, {"error": "tool_name must not be empty"},
                          HTTPStatus.BAD_REQUEST)
                    return True
                revoked = store().revoke_policy(bot_id, tool_name)
                if revoked:
                    store().append_audit(bot_id=bot_id, tool_name=tool_name,
                                         fingerprint="policy",
                                         event="policy_revoked",
                                         decision=None, outcome=None)
                _send(handler, {"bot_id": bot_id, "tool_name": tool_name,
                                "revoked": bool(revoked)})
                return True
            _send(handler, {"error": "unknown_policy_action"},
                  HTTPStatus.NOT_FOUND)
            return True

        if action == "approvals":
            approval_id = parts[5] if len(parts) > 5 else None
            verb = parts[6] if len(parts) > 6 else None
            if not approval_id or verb != "decide":
                _send(handler, {"error": "expected /approvals/<id>/decide"},
                      HTTPStatus.NOT_FOUND)
                return True
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            decision = str(payload.get("decision", "")).strip().lower()
            if decision not in ("once", "always", "never"):
                _send(handler, {"error": "decision must be once | always | never"},
                      HTTPStatus.BAD_REQUEST)
                return True
            changed, approval, error = store().approvals.decide(
                bot_id=bot_id, approval_id=approval_id, decision=decision)
            if error == "approval_not_found":
                _send(handler, {"error": "approval_not_found"},
                      HTTPStatus.NOT_FOUND)
                return True
            if error:
                _send(handler, {"error": error,
                                "approval": {k: approval[k] for k in
                                             ("approval_id", "status", "decision",
                                              "decided_at") if k in approval}},
                      HTTPStatus.CONFLICT)
                return True
            _send(handler, {"bot_id": bot_id,
                            "approval": approval,
                            "outcome": "granted" if decision != "never" else "refused"})
            return True

    if parts == ["api", "fleet", "skills", "install"]:
        from .. import skills_manager as _sm
        payload, err = _read_json(handler, limit=64_000)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        source = payload.get("source")
        scope = str(payload.get("scope", "user"))
        project_root = payload.get("project_root")
        name = payload.get("name")
        if not source:
            _send(handler, {"error": "source is required"}, HTTPStatus.BAD_REQUEST)
            return True
        try:
            from pathlib import Path as _P
            skill = _sm.install(source, scope=scope,
                                project_root=_P(project_root) if project_root else None,
                                name=name)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"ok": True, "name": skill.name, "scope": scope,
                        "path": str(skill.path)})
        return True

    if parts == ["api", "fleet", "skills", "remove"]:
        from .. import skills_manager as _sm
        payload, err = _read_json(handler, limit=4096)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = payload.get("name")
        scope = str(payload.get("scope", "user"))
        project_root = payload.get("project_root")
        if not name:
            _send(handler, {"error": "name is required"}, HTTPStatus.BAD_REQUEST)
            return True
        try:
            from pathlib import Path as _P
            removed = _sm.remove(name, scope=scope,
                                 project_root=_P(project_root) if project_root else None)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"ok": True, "removed": removed})
        return True

    if parts == ["api", "fleet", "skills", "enable"]:
        from .. import skills_manager as _sm
        payload, err = _read_json(handler, limit=4096)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = payload.get("name")
        enabled = bool(payload.get("enabled", True))
        if not name:
            _send(handler, {"error": "name is required"}, HTTPStatus.BAD_REQUEST)
            return True
        _sm.set_enabled(name, enabled)
        _send(handler, {"ok": True, "name": name, "enabled": enabled})
        return True

    if parts == ["api", "fleet", "commands", "execute"]:
        from .. import commands as _cmds
        payload, err = _read_json(handler, limit=64_000)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = payload.get("name")
        args = str(payload.get("args", ""))
        project_root = payload.get("project_root")
        if not name:
            _send(handler, {"error": "name is required"}, HTTPStatus.BAD_REQUEST)
            return True
        from pathlib import Path as _P
        root = _P(project_root) if project_root else _P.cwd()
        cmd = _cmds.find(name, root)
        if cmd is None:
            _send(handler, {"error": "command not found"}, HTTPStatus.NOT_FOUND)
            return True
        try:
            if cmd.source == "builtin":
                result = _cmds.execute_builtin(cmd.name, args, root)
            else:
                result = _cmds.render_custom(cmd, args)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        _send(handler, {"ok": True, "name": name, "result": result})
        return True

    if parts == ["api", "fleet", "workflows", "execute"]:
        from .. import workflows as _wfs
        payload, err = _read_json(handler, limit=64_000)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        name = payload.get("name")
        project_root = payload.get("project_root")
        if not name:
            _send(handler, {"error": "name is required"}, HTTPStatus.BAD_REQUEST)
            return True
        from pathlib import Path as _P
        root = _P(project_root) if project_root else None
        wf = _wfs.find(name, root)
        if wf is None:
            _send(handler, {"error": "workflow not found"}, HTTPStatus.NOT_FOUND)
            return True
        def _exec_tool(n, inp):
            # A workflow invoked from the desktop UI is non-interactive:
            # every tool step must pass the same Tier-1 gate as print mode.
            # Tier-2 stays inside RealTools.invoke.
            from ..permissions import evaluate_noninteractive
            from ..runner import RealTools

            decision = evaluate_noninteractive(n, inp, project_root=root)
            if decision.decision != "allow":
                raise PermissionError(f"{n}: {decision.reason}")
            return RealTools().invoke(n, inp)
        try:
            results = _wfs.execute_workflow(wf, tool_executor=_exec_tool,
                                           project_root=root)
        except Exception as exc:
            _send(handler, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return True
        ok = all(r.get("ok") for r in results)
        _send(handler, {"ok": ok, "name": name, "results": results})
        return True

    if parts == ["api", "fleet", "mcp", "health"]:
        from .. import settings_store as _ss
        from ..mcp import parse_servers, McpManager
        try:
            settings = _ss.load()
        except Exception:
            settings = {}
        servers = parse_servers(settings.get("mcpServers", {}))
        mgr = McpManager(servers)
        try:
            mgr.start_all()
        except Exception:
            pass
        health = mgr.health_all()
        _send(handler, {"health": health})
        try:
            mgr.shutdown_all()
        except Exception:
            pass
        return True

    # ---------------- approvals — fleet-wide decide (POST /api/fleet/approvals/{id}/decide)
    if len(parts) == 5 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "approvals" and parts[4] == "decide":
        approval_id = parts[3]
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        decision = str(payload.get("decision", "")).strip().lower()
        if decision not in ("once", "always", "never", "reject"):
            _send(handler, {"error": "decision must be once | always | never | reject"},
                  HTTPStatus.BAD_REQUEST)
            return True
        feedback = str(payload.get("feedback", "")).strip()
        if len(feedback) > 2000:
            feedback = feedback[:2000]
        # Find the approval to get its bot_id
        approval = store().get_approval(approval_id)
        if approval is None:
            _send(handler, {"error": "approval_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        bot_id = approval["bot_id"]
        changed, final_approval, error = store().approvals.decide(
            bot_id=bot_id, approval_id=approval_id, decision=decision)
        if error == "approval_not_found":
            _send(handler, {"error": "approval_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if error:
            _send(handler, {"error": error,
                            "approval": {k: final_approval[k] for k in
                                         ("approval_id", "status", "decision",
                                          "decided_at") if k in final_approval}},
                      HTTPStatus.CONFLICT)
            return True
        # Add feedback to audit if provided
        if feedback:
            store().append_audit(bot_id=bot_id,
                                tool_name=final_approval["tool_name"],
                                fingerprint=final_approval["fingerprint"],
                                event="decided",
                                decision=decision,
                                outcome="granted" if decision in ("once", "always") else "refused",
                                approval_id=approval_id)
            # We could also store feedback in a separate table or in the approval row
            # For now, we'll include it in the response
        granted = decision in ("once", "always")
        _send(handler, {"approval": final_approval,
                        "outcome": "granted" if granted else "refused",
                        "feedback": feedback if feedback else None})
        return True

    # ---------------- questions — fleet-wide answer (POST /api/fleet/questions/{id}/answer)
    if len(parts) == 5 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "questions" and parts[4] == "answer":
        ask_id = parts[3]
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        answer = str(payload.get("answer", "")).strip()
        if not answer:
            _send(handler, {"error": "answer must not be empty"},
                  HTTPStatus.BAD_REQUEST)
            return True
        if len(answer) > 8000:
            _send(handler, {"error": "answer too long"},
                  HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return True
        # Find which bot this question belongs to by checking pending asks
        from . import asks as _asks
        found = False
        for bot in store().list_bots():
            pending = _asks.broker.get_pending(bot["id"])
            for p in pending:
                if p["ask_id"] == ask_id:
                    ok = _asks.broker.answer(bot["id"], ask_id, answer)
                    if ok:
                        found = True
                    break
            if found:
                break
        if not found:
            _send(handler, {"error": "question_not_found_or_expired"},
                  HTTPStatus.NOT_FOUND)
            return True
        _send(handler, {"ok": True})
        return True

    # ---------------- changes — accept/reject (review workflow)
    if len(parts) == 5 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "changes" and parts[4] in ("accept", "reject"):
        change_id = parts[3]
        action = parts[4]
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        # For now, return a placeholder response
        # In a full implementation, this would apply/revert a git patch/hunk
        _send(handler, {
            "change_id": change_id,
            "action": action,
            "ok": True,
            "message": f"Change {action}ed (placeholder - full implementation pending)"
        })
        return True

    # ---------------- checkpoints — restore
    if len(parts) == 5 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "checkpoints" and parts[4] == "restore":
        checkpoint_id = parts[3]
        payload, err = _read_json(handler)
        if err:
            _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
            return True
        project_id = str(payload.get("project_id", "")).strip()
        if not project_id:
            _send(handler, {"error": "project_id required"}, HTTPStatus.BAD_REQUEST)
            return True
        proj = store().get_project(project_id)
        if not proj:
            _send(handler, {"error": "project_not_found"}, HTTPStatus.NOT_FOUND)
            return True
        if not proj.get("trusted"):
            _send(handler, {"error": "workspace_not_trusted",
                            "detail": "Trust this workspace before restoring checkpoint"},
                  HTTPStatus.FORBIDDEN)
            return True
        # For now, return a placeholder response
        # In a full implementation, this would git checkout a tag or apply a stash
        _send(handler, {
            "checkpoint_id": checkpoint_id,
            "project_id": project_id,
            "ok": True,
            "message": f"Checkpoint restored (placeholder - full implementation pending)"
        })
        return True

    # ---------------- terminals — create / list / get / resize / close
    if parts == ["api", "fleet", "terminals"]:
        # POST /api/fleet/terminals - create terminal
        # GET /api/fleet/terminals - list terminals
        if handler.command == "POST":
            payload, err = _read_json(handler)
            if err:
                _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                return True
            cwd = str(payload.get("cwd", "")).strip()
            if not cwd:
                _send(handler, {"error": "cwd required"}, HTTPStatus.BAD_REQUEST)
                return True
            # Verify path exists and is directory
            cwd_path = Path(cwd).expanduser().resolve()
            if not cwd_path.is_dir():
                _send(handler, {"error": "cwd must be a directory"}, HTTPStatus.BAD_REQUEST)
                return True
            shell = str(payload.get("shell", "")).strip() or None
            command = str(payload.get("command", "")).strip() or ""
            cols = int(payload.get("cols", 80))
            rows = int(payload.get("rows", 24))
            from .. import terminal as _terminal
            try:
                term = _terminal.get_terminal_manager().create(
                    cwd=str(cwd_path), shell=shell, command=command, cols=cols, rows=rows
                )
            except Exception as exc:
                _send(handler, {"error": f"failed to create terminal: {exc}"},
                      HTTPStatus.INTERNAL_SERVER_ERROR)
                return True
            _send(handler, {"terminal": term.to_dict()}, HTTPStatus.CREATED)
            return True

        if handler.command == "GET":
            from .. import terminal as _terminal
            terminals = _terminal.get_terminal_manager().list()
            _send(handler, {"terminals": terminals})
            return True

        _send(handler, {"error": "method not allowed"}, HTTPStatus.METHOD_NOT_ALLOWED)
        return True

    if len(parts) >= 4 and parts[0] == "api" and parts[1] == "fleet" \
            and parts[2] == "terminals":
        term_id = parts[3]
        from .. import terminal as _terminal
        terminal = _terminal.get_terminal_manager().get(term_id)
        if not terminal:
            _send(handler, {"error": "terminal_not_found"}, HTTPStatus.NOT_FOUND)
            return True

        extra = parts[4] if len(parts) >= 5 else None

        if handler.command == "GET":
            if extra is None:
                _send(handler, {"terminal": terminal.to_dict()})
                return True
            _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
            return True

        if handler.command == "POST":
            if extra == "resize":
                payload, err = _read_json(handler)
                if err:
                    _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                    return True
                cols = int(payload.get("cols", 80))
                rows = int(payload.get("rows", 24))
                ok = _terminal.get_terminal_manager().resize(term_id, cols, rows)
                _send(handler, {"ok": ok})
                return True
            if extra == "write":
                payload, err = _read_json(handler)
                if err:
                    _send(handler, {"error": err}, HTTPStatus.BAD_REQUEST)
                    return True
                data_b64 = str(payload.get("data", ""))
                if not data_b64:
                    _send(handler, {"error": "data required"}, HTTPStatus.BAD_REQUEST)
                    return True
                import base64
                try:
                    data = base64.b64decode(data_b64, validate=True)
                except Exception:
                    _send(handler, {"error": "invalid base64"}, HTTPStatus.BAD_REQUEST)
                    return True
                ok = _terminal.get_terminal_manager().write(term_id, data)
                _send(handler, {"ok": ok})
                return True
            if extra == "close":
                ok = _terminal.get_terminal_manager().close(term_id)
                _send(handler, {"ok": ok})
                return True
            _send(handler, {"error": "not_found"}, HTTPStatus.NOT_FOUND)
            return True

        if handler.command == "DELETE":
            ok = _terminal.get_terminal_manager().close(term_id)
            _send(handler, {"ok": ok})
            return True

    return False

def _serve_fleet_file(handler, path: Path, token: str = "") -> None:
    suffix = path.suffix.lower()
    content_type = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".png": "image/png",
        ".ico": "image/x-icon",
        ".svg": "image/svg+xml",
    }.get(suffix, "application/octet-stream")
    body = path.read_bytes()
    handler.send_response(HTTPStatus.OK)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-cache")
    from ..webapp import _STATIC_CSP
    handler.send_header("Content-Security-Policy", _STATIC_CSP)
    handler.send_header("X-Content-Type-Options", "nosniff")
    handler.send_header("Referrer-Policy", "no-referrer")
    if token:
        handler.send_header("Set-Cookie",
                            f"keel_token={token}; HttpOnly; "
                            f"SameSite=Strict; Path=/")
    handler.end_headers()
    handler.wfile.write(body)


# --------------------------------------------------------------- SSE

def _stream_events(handler) -> None:
    try:
        handler.send_response(HTTPStatus.OK)
        handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
        handler.send_header("Cache-Control", "no-cache")
        handler.send_header("X-Accel-Buffering", "no")
        handler.send_header("Connection", "keep-alive")
        handler.end_headers()
    except (BrokenPipeError, ConnectionResetError):
        return

    q = store().subscribe()
    try:
        while True:
            event = store().poll_subscribed(q, timeout=10)
            try:
                if event is None:
                    payload = b": ping\n\n"
                else:
                    data = json.dumps(event, separators=(",", ":"),
                                      ensure_ascii=False).encode("utf-8")
                    payload = b"event: row\ndata: " + data + b"\n\n"
                handler.wfile.write(payload)
                handler.wfile.flush()
            except (BrokenPipeError, ConnectionResetError,
                    ConnectionAbortedError, ValueError, OSError):
                break
    finally:
        store().unsubscribe(q)
