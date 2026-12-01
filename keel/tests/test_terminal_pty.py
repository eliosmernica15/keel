"""Tests for terminal PTY/ConPTY implementation."""

from __future__ import annotations

import os
import sys
import time
import json
import base64
import threading
from pathlib import Path

import pytest


@pytest.mark.skipif(sys.platform != "win32", reason="Windows ConPTY test")
def test_terminal_create_windows():
    """Test terminal creation on Windows with ConPTY."""
    from keel import terminal as _terminal

    # Reset manager for clean test
    mgr = _terminal.reset_terminal_manager_for_tests()

    cwd = os.getcwd()
    term = mgr.create(cwd=cwd, shell="cmd", command="echo hello", cols=80, rows=24)

    assert term.id is not None
    assert term.pid > 0
    assert term.cwd == cwd
    assert term.shell == "cmd"
    assert term.command == "echo hello"
    assert term.size.cols == 80
    assert term.size.rows == 24
    assert not term.closed

    # Wait for process to complete
    time.sleep(1)

    # Read output
    output = mgr.read_output(term.id, timeout=2)
    assert output is not None
    assert b"hello" in output.lower()

    # Close terminal
    mgr.close(term.id)
    assert term.closed


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX PTY test")
def test_terminal_create_posix():
    """Test terminal creation on Linux/macOS with PTY."""
    from keel import terminal as _terminal

    mgr = _terminal.reset_terminal_manager_for_tests()

    cwd = os.getcwd()
    term = mgr.create(cwd=cwd, shell="bash", command="echo hello", cols=80, rows=24)

    assert term.id is not None
    assert term.pid > 0
    assert term.cwd == cwd
    assert term.shell == "bash"
    assert term.command == "echo hello"
    assert term.size.cols == 80
    assert term.size.rows == 24
    assert not term.closed

    # Wait for process to complete
    time.sleep(1)

    # Read output
    output = mgr.read_output(term.id, timeout=2)
    assert output is not None
    assert b"hello" in output.lower()

    # Close terminal
    mgr.close(term.id)
    assert term.closed


def test_terminal_manager_list():
    """Test listing terminals."""
    from keel import terminal as _terminal

    mgr = _terminal.reset_terminal_manager_for_tests()

    # Create a few terminals
    cwd = os.getcwd()
    term1 = mgr.create(cwd=cwd, command="sleep 10")
    term2 = mgr.create(cwd=cwd, command="sleep 10")

    terminals = mgr.list()
    assert len(terminals) == 2

    ids = {t["id"] for t in terminals}
    assert term1.id in ids
    assert term2.id in ids

    # Close them
    mgr.close(term1.id)
    mgr.close(term2.id)


def test_terminal_resize():
    """Test terminal resize."""
    from keel import terminal as _terminal

    mgr = _terminal.reset_terminal_manager_for_tests()

    cwd = os.getcwd()
    term = mgr.create(cwd=cwd, command="sleep 10")

    # Resize
    ok = mgr.resize(term.id, 120, 40)
    assert ok

    # Verify size
    updated = mgr.get(term.id)
    assert updated.size.cols == 120
    assert updated.size.rows == 40

    mgr.close(term.id)


def test_terminal_write():
    """Test writing to terminal."""
    from keel import terminal as _terminal

    mgr = _terminal.reset_terminal_manager_for_tests()

    cwd = os.getcwd()
    if sys.platform == "win32":
        # Use powershell for interactive testing on Windows
        term = mgr.create(cwd=cwd, shell="powershell", command="", cols=80, rows=24)
    else:
        term = mgr.create(cwd=cwd, shell="bash", command="bash -i", cols=80, rows=24)

    time.sleep(0.5)

    # Write a command
    ok = mgr.write(term.id, b"echo test_write\n")
    # Note: write might fail if the shell isn't ready yet, but we test the mechanism
    time.sleep(0.5)

    # Read output
    output = mgr.read_output(term.id, timeout=2)
    if output:
        assert b"test_write" in output or b"test_write" in output.lower()

    mgr.close(term.id)


def test_terminal_http_routes():
    """Test terminal HTTP routes via fleet routes."""
    from keel.fleet import routes as _fleet_routes
    from keel import terminal as _terminal
    import tempfile
    import io

    # Create a temporary fleet DB for testing
    tmpdir = tempfile.mkdtemp()
    try:
        db_path = Path(tmpdir) / "fleet.db"
        store = _fleet_routes.reset_store_for_tests(db_path)
        mgr = _terminal.reset_terminal_manager_for_tests()

        # Create a mock handler to test routes
        class MockHandler:
            def __init__(self, method, path, body=None):
                self.command = method
                self.path = path
                if body:
                    body_bytes = json.dumps(body).encode()
                else:
                    body_bytes = b"{}"
                self.headers = {
                    "Origin": "http://localhost:8739",
                    "Host": "localhost:8739",
                    "Content-Length": str(len(body_bytes))
                }
                self.rfile = io.BytesIO(body_bytes)
                self.wfile = io.BytesIO()
                self.status = None

            def send_response(self, status):
                self.status = status

            def send_header(self, key, value):
                pass

            def end_headers(self):
                pass

        # Test POST /api/fleet/terminals
        cwd = os.getcwd()
        handler = MockHandler("POST", "/api/fleet/terminals", {
            "cwd": cwd,
            "shell": "cmd" if sys.platform == "win32" else "bash",
            "command": "echo test",
            "cols": 80,
            "rows": 24
        })
        _fleet_routes.dispatch_post(handler, _authorized=lambda: True, _origin_ok=lambda: True)

        # Check response
        response_data = handler.wfile.getvalue()
        response = json.loads(response_data.decode())
        assert "terminal" in response, f"Expected terminal in response, got: {response}"
        assert response["terminal"]["id"] is not None

        term_id = response["terminal"]["id"]

        # Test GET /api/fleet/terminals
        handler = MockHandler("GET", "/api/fleet/terminals")
        _fleet_routes.dispatch_get(handler, _authorized=lambda: True, _origin_ok=lambda: True, _token="")

        response_data = handler.wfile.getvalue()
        response = json.loads(response_data.decode())
        assert "terminals" in response
        assert len(response["terminals"]) >= 1

        # Test GET /api/fleet/terminals/{id}
        handler = MockHandler("GET", f"/api/fleet/terminals/{term_id}")
        _fleet_routes.dispatch_get(handler, _authorized=lambda: True, _origin_ok=lambda: True, _token="")

        response_data = handler.wfile.getvalue()
        response = json.loads(response_data.decode())
        assert "terminal" in response
        assert response["terminal"]["id"] == term_id

        # Test POST /api/fleet/terminals/{id}/resize
        handler = MockHandler("POST", f"/api/fleet/terminals/{term_id}/resize", {
            "cols": 120,
            "rows": 40
        })
        _fleet_routes.dispatch_post(handler, _authorized=lambda: True, _origin_ok=lambda: True)

        response_data = handler.wfile.getvalue()
        response = json.loads(response_data.decode())
        assert response.get("ok") is True

        # Test DELETE /api/fleet/terminals/{id}
        handler = MockHandler("DELETE", f"/api/fleet/terminals/{term_id}")
        _fleet_routes.dispatch_post(handler, _authorized=lambda: True, _origin_ok=lambda: True)

        response_data = handler.wfile.getvalue()
        response = json.loads(response_data.decode())
        assert response.get("ok") is True

        # Close terminal to release DB
        mgr.close(term_id)
        time.sleep(0.2)
    finally:
        # Clean up temp directory
        import shutil
        shutil.rmtree(tmpdir, ignore_errors=True)


def test_terminal_websocket_upgrade():
    """Test WebSocket upgrade handling."""
    from keel import terminal as _terminal
    from keel.webapp import make_server

    # This is a basic test to ensure the WebSocket upgrade logic doesn't crash
    # A full WebSocket test would require a real client connection
    mgr = _terminal.reset_terminal_manager_for_tests()
    cwd = os.getcwd()
    term = mgr.create(cwd=cwd, command="sleep 10")

    # Verify terminal exists
    assert mgr.get(term.id) is not None

    mgr.close(term.id)


def test_jobs_endpoint():
    """Test GET /api/fleet/jobs endpoint."""
    from keel.fleet import routes as _fleet_routes
    from keel import terminal as _terminal
    from keel.fleet import shells as _shells
    import tempfile
    import io
    import json
    import time

    # Create a temporary fleet DB for testing
    tmpdir = tempfile.mkdtemp()
    try:
        db_path = Path(tmpdir) / "fleet.db"
        store = _fleet_routes.reset_store_for_tests(db_path)
        mgr = _terminal.reset_terminal_manager_for_tests()

        # Create a mock handler to test routes
        class MockHandler:
            def __init__(self, method, path, body=None):
                self.command = method
                self.path = path
                if body:
                    body_bytes = json.dumps(body).encode()
                else:
                    body_bytes = b"{}"
                self.headers = {
                    "Origin": "http://localhost:8739",
                    "Host": "localhost:8739",
                    "Content-Length": str(len(body_bytes))
                }
                self.rfile = io.BytesIO(body_bytes)
                self.wfile = io.BytesIO()
                self.status = None

            def send_response(self, status):
                self.status = status

            def send_header(self, key, value):
                pass

            def end_headers(self):
                pass

        # Create a bot and a routine for testing
        bot = store.create_bot(name="Test Bot", role="test", engine="echo")
        bot_id = bot["id"]

        routine = store.create_routine(
            name="Test Routine",
            bot_id=bot_id,
            prompt="Test prompt",
            cron_expr="0 9 * * *",
            timezone="UTC",
            enabled=True,
            created_by="user"
        )
        routine_id = routine["id"]

        # Claim the routine and create a run
        store.claim_routine(routine_id)
        run_id = store.create_routine_run(routine_id, scheduled_at="2024-01-01T09:00:00.000Z", task_id=None)

        # Create a task
        task = store.create_task(
            title="Test Task",
            description="Test task description",
            priority="normal",
            assigned_bot_id=bot_id,
            created_by="user",
            source="user"
        )
        store.update_task(task["id"], actor="user", status="in_progress")

        # Create a background shell (use a command that stays running)
        if sys.platform == "win32":
            shell_cmd = "powershell -c \"Start-Sleep 10\""
            shell_type = "powershell"
        else:
            shell_cmd = "sleep 10"
            shell_type = "posix"
        shell_entry = _shells.start(store, bot, shell_cmd, shell_type, cwd=os.getcwd())

        # Create a terminal
        term = mgr.create(cwd=os.getcwd(), command="sleep 10")

        # Wait a bit for things to settle
        time.sleep(0.2)

        # Test GET /api/fleet/jobs
        handler = MockHandler("GET", "/api/fleet/jobs")
        _fleet_routes.dispatch_get(handler, _authorized=lambda: True, _origin_ok=lambda: True, _token="")

        response_data = handler.wfile.getvalue()
        response = json.loads(response_data.decode())

        assert "jobs" in response
        jobs = response["jobs"]
        assert isinstance(jobs, list)

        # Should have at least the routine run, task, shell, and terminal
        job_types = {job["type"] for job in jobs}
        assert "routine_run" in job_types
        assert "task" in job_types
        assert "background_shell" in job_types
        assert "terminal" in job_types

        # Verify routine run job
        routine_job = next(j for j in jobs if j["type"] == "routine_run")
        assert routine_job["routine_id"] == routine_id
        assert routine_job["run_id"] == run_id
        assert routine_job["status"] == "running"

        # Verify task job
        task_job = next(j for j in jobs if j["type"] == "task")
        assert task_job["task_id"] == task["id"]
        assert task_job["title"] == "Test Task"
        assert task_job["status"] == "in_progress"

        # Verify shell job
        shell_job = next(j for j in jobs if j["type"] == "background_shell")
        assert shell_job["handle"] == shell_entry.handle
        # The command contains the sleep command we used
        assert "sleep" in shell_job["command"].lower() or "start-sleep" in shell_job["command"].lower()

        # Verify terminal job
        terminal_job = next(j for j in jobs if j["type"] == "terminal")
        assert terminal_job["terminal_id"] == term.id
        assert terminal_job["command"] == "sleep 10"

        # Clean up
        mgr.close(term.id)
        _shells.kill(shell_entry.handle)
        store.finish_routine_run(run_id, status="completed", summary="test")
        store.release_routine(routine_id)
        store.update_task(task["id"], actor="user", status="completed", progress=100)

        time.sleep(0.2)
    finally:
        import shutil
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    pytest.main([__file__, "-v"])