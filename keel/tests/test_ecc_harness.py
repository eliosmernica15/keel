from __future__ import annotations

import pytest

from keel import ecc, ecc_harness as h


@pytest.fixture(autouse=True)
def _state(tmp_path, monkeypatch):
    monkeypatch.setenv("KEEL_STATE_DIR", str(tmp_path / "state"))
    yield


# ---------- harness runtime ----------

def test_state_machine_rejects_invalid_transition():
    main = h.register_agent("orchestrator", "main")
    assert main["state"] == "queued"
    sub = h.register_agent("worker", "subagent", parent_id=main["id"])
    h.update_agent_state(sub["id"], "starting")
    h.update_agent_state(sub["id"], "running")
    with pytest.raises(h.HarnessError):
        h.update_agent_state(sub["id"], "ready")      # running -> ready invalid
    with pytest.raises(h.HarnessError):
        h.update_agent_state(sub["id"], "starting")   # running -> starting invalid
    h.update_agent_state(sub["id"], "completed")
    assert h.list_hierarchy()["count"] == 2


def test_unknown_state_rejected():
    a = h.register_agent("x", "subagent")
    with pytest.raises(h.HarnessError):
        h.update_agent_state(a["id"], "made-up-state")


def test_tasks_dependencies_and_handoff():
    a = h.register_agent("worker", "subagent")
    t1 = h.create_task("first", assigned_agent=a["id"])
    t2 = h.create_task("second", dependencies=[t1["id"]], assigned_agent=a["id"])
    assert t2["dependencies"] == [t1["id"]]
    with pytest.raises(h.HarnessError):
        h.create_task("bad", dependencies=["nope"])
    h.assign_task(t2["id"], a["id"])
    h.record_handoff(t2["id"], a["id"], "done", files_changed=["f.py"], tests=["pytest"], verification="ok")
    tasks = h.list_tasks()
    assert tasks and any(t["handoff"] for t in tasks if t["id"] == t2["id"])
    acts = h.list_activity()
    assert all("chain_of_thought" not in a for a in acts)


def test_event_drops_secrets_and_is_bounded():
    a = h.register_agent("worker", "subagent")
    ev = h.append_event(a["id"], "tool", "called", data={"api_key": "sk-secret", "ok": 1})
    assert "api_key" not in ev["data"]
    assert ev["data"].get("ok") == 1


def test_worktree_info_records_only():
    a = h.register_agent("worker", "subagent", worktree={"branch": "work/x", "changed_files": ["a"]})
    info = h.worktree_info(a["id"])
    assert info["worktree"]["branch"] == "work/x"
    assert "no filesystem or git mutation" in info["note"]


# ---------- ECC adapters (no execution, untrusted) ----------

def _has_ecc():
    return ecc.ecc_root() is not None


def test_import_agent_disabled_untrusted_inherit_keel():
    if not _has_ecc():
        pytest.skip("ECC submodule not initialized")
    agents = ecc.list_assets("agents")
    if not agents:
        pytest.skip("no ECC agents")
    a = h.import_agent(agents[0]["id"])
    assert a["enabled"] is False
    assert a["trusted"] is False
    assert a["source"] == "ecc"
    assert a["trust"] == "untrusted"
    assert a["permissions"] == "inherit-keel"
    assert h.list_imported_agents()
    assert h.enable_agent(a["id"], True)["enabled"] is True
    assert h.remove_agent(a["id"]) is True


def test_execute_hook_always_unsupported():
    with pytest.raises(h.UnsupportedError):
        h.execute_hook("anything")


def test_workflow_js_unsupported_never_runnable():
    if not _has_ecc():
        pytest.skip("ECC submodule not initialized")
    wf = ecc.list_assets("workflows")
    js = next((w for w in wf if w["path"].endswith(".js")), None)
    if js is None:
        pytest.skip("no JS workflow")
    c = h.workflow_compatibility(js["id"])
    assert c["state"] == "unsupported" and c["runnable"] is False


def test_mcp_config_no_secrets_no_connection():
    if not _has_ecc():
        pytest.skip("ECC submodule not initialized")
    mc = ecc.list_assets("mcp-configs")
    if not mc:
        pytest.skip("no mcp configs")
    info = h.validate_mcp_config(mc[0]["id"])
    assert "no connection" in info["note"].lower() or info["note"].startswith("validation only")
    for s in info["servers"]:
        assert "env" not in s  # values never included; only env_var_names
        # no raw secret values anywhere
        for k, v in s.items():
            assert not (isinstance(v, str) and v.startswith("sk-"))
    pend = h.import_mcp_config(mc[0]["id"], approved=False)
    assert pend["ok"] is False and pend["pending"] is True
    appr = h.import_mcp_config(mc[0]["id"], approved=True)
    assert appr["applied"] is False and appr["connected"] is False


def test_ecc2_reference_only():
    info = h.ecc2_info()
    assert info["state"] == "reference_only"


def test_instruction_precedence_documented():
    r = h.resolve_instructions()
    assert r["order"] == list(h.PRECEDENCE_ORDER)
    assert r["order"][0] == "keel_system"
    assert r["order"].index("ecc_rules") < r["order"].index("session_context")
    assert "NOT appended" in r["note"] or "not appended" in r["note"].lower()
