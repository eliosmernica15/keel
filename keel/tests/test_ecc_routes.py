from __future__ import annotations

import io
import json

import pytest

from keel.fleet import routes as fleet_routes


class MockHandler:
    def __init__(self, method: str, path: str, body: dict | None = None):
        self.command = method
        self.path = path
        raw = json.dumps(body or {}).encode()
        self.headers = {
            "Origin": "http://localhost:8739",
            "Host": "localhost:8739",
            "Content-Length": str(len(raw)),
        }
        self.rfile = io.BytesIO(raw)
        self.wfile = io.BytesIO()
        self.status = None

    def send_response(self, status):
        self.status = status

    def send_header(self, key, value):
        pass

    def end_headers(self):
        pass


def _get(path: str) -> dict:
    h = MockHandler("GET", path)
    fleet_routes.dispatch_get(h, _authorized=lambda: True, _origin_ok=lambda: True, _token="")
    return json.loads(h.wfile.getvalue().decode())


def _post(path: str, body: dict) -> tuple[int, dict]:
    h = MockHandler("POST", path, body)
    fleet_routes.dispatch_post(h, _authorized=lambda: True, _origin_ok=lambda: True)
    return h.status, json.loads(h.wfile.getvalue().decode())


@pytest.fixture(autouse=True)
def _state(tmp_path, monkeypatch):
    monkeypatch.setenv("KEEL_STATE_DIR", str(tmp_path / "state"))


def test_harness_overview_is_real_recorded_data():
    data = _get("/api/fleet/ecc/harness/overview")
    assert "ecc" in data and "imported_agents" in data
    assert data["imported_agents"] == 0
    assert "no fabricated progress" in data["note"]


def test_security_status_honest_when_no_binary(monkeypatch):
    monkeypatch.delenv("KEEL_AGENTSHIELD_BIN", raising=False)
    monkeypatch.setattr("shutil.which", lambda name: None)
    data = _get("/api/fleet/ecc/security")
    assert data["available"] is False
    assert isinstance(data["reason"], str) and data["reason"]


def test_harness_action_register_task_state_and_hierarchy():
    status, result = _post("/api/fleet/ecc/harness/action",
                           {"action": "register_agent", "name": "orchestrator", "role": "main"})
    assert status == 200 and result["ok"] is True
    agent_id = result["result"]["id"]

    status, result = _post("/api/fleet/ecc/harness/action",
                           {"action": "create_task", "name": "audit", "assigned_agent": agent_id})
    assert status == 200 and result["ok"] is True
    task_id = result["result"]["id"]

    status, result = _post("/api/fleet/ecc/harness/action",
                           {"action": "update_agent_state", "agent_id": agent_id,
                            "state": "starting", "note": "begin"})
    assert status == 200 and result["result"]["state"] == "starting"

    hierarchy = _get("/api/fleet/ecc/harness/hierarchy")
    assert hierarchy["count"] == 1
    tasks = _get("/api/fleet/ecc/harness/tasks")
    assert len(tasks["tasks"]) == 1 and tasks["tasks"][0]["id"] == task_id
    activity = _get("/api/fleet/ecc/harness/activity?limit=10")
    assert activity["activity"]


def test_harness_unknown_action_and_invalid_transition():
    status, result = _post("/api/fleet/ecc/harness/action", {"action": "os_system", "cmd": "id"})
    assert status == 400 and result["error"] == "unknown_action"

    _, created = _post("/api/fleet/ecc/harness/action",
                       {"action": "register_agent", "name": "w", "role": "subagent"})
    agent_id = created["result"]["id"]
    status, result = _post("/api/fleet/ecc/harness/action",
                           {"action": "update_agent_state", "agent_id": agent_id,
                            "state": "completed"})
    # queued -> completed is not a valid transition
    assert status == 400 and result["ok"] is False


def test_harness_action_whitelist_ignores_extra_keys():
    _, result = _post("/api/fleet/ecc/harness/action",
                      {"action": "register_agent", "name": "w", "role": "subagent",
                       "trusted": True, "permissions": "unrestricted"})
    assert result["ok"] is True
    assert result["result"]["state"] == "queued"
    # no arbitrary trust/permission escalation was accepted
    assert "trusted" not in result["result"]
    assert "permissions" not in result["result"]
