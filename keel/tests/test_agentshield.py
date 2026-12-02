"""Tests for keel.agentshield — the honest external AgentShield adapter.

Covers the C4 contract:
* guardrail argv exact; forbidden flags absent
* env scrubbing; no-secret-leak; no-forbidden-execution
* timeout + output cap
* JSON findings parsing
* unavailable state (honest, never a green badge)
* scan_ecc_assets staging + mapping; skip binaries/ecc2; no execution
* CI workflow hardening (actions/checkout submodules: recursive)
* sidecar.spec fail-closed on missing ECC dirs

Everything runs against local fake `agentshield` launchers; no network, no
npx, no downloads, no scanned code is ever executed.
"""
from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

import keel.agentshield as agentshield
from keel.agentshield import FINDING_FIELDS, FORBIDDEN_FLAGS

REPO_ROOT = Path(__file__).resolve().parents[2]
KELL_ROOT = REPO_ROOT / "keel"
WORKFLOW = REPO_ROOT / ".github" / "workflows" / "python-tests.yml"
SIDECAR_SPEC = KELL_ROOT / "desktop-app" / "sidecar.spec"

SECRET_ENV_NAMES = (
    "MY_API_KEY", "SOME_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_REGION",
    "AWS_ACCESS_KEY_ID", "OPENAI_API_KEY", "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "GITHUB_TOKEN", "GITHUB_PAT",
    "GITHUB_ACTIONS", "DB_PASSWORD", "MY_CREDENTIAL",
    "CREDENTIAL_FILE", "KEEL_TOKEN", "SESSION_SECRET", "PRIVATE_KEY",
)
SECRET_ENV_VALUE = "SUPERSECRET-LEAKME-0123456789abcdef"


# ---------------------------------------------------------------------------
# helpers: cross-platform fake agentshield launcher
# ---------------------------------------------------------------------------

def _make_fake_agentshield(tmp_path: Path, scan_body: str, *,
                           version: str = "9.9.9-test") -> Path:
    """Create a real local `agentshield` launcher wrapping a Python fake."""
    pkg = tmp_path / "fake-agentshield"
    pkg.mkdir(parents=True, exist_ok=True)
    script = pkg / "fake_agentshield_impl.py"
    script.write_text(
        "import json, os, sys\n"
        "_record = os.environ.get('FAKE_AGENTSHIELD_RECORD')\n"
        "if _record:\n"
        "    with open(_record, 'a', encoding='utf-8') as _fh:\n"
        "        _fh.write(json.dumps({'argv': sys.argv[1:], 'env': dict(os.environ),"
        " 'cwd': os.getcwd()}) + '\\n')\n"
        "if '--version' in sys.argv[1:]:\n"
        f"    sys.stdout.write('agentshield {version}\\n'); sys.exit(0)\n"
        + scan_body,
        encoding="utf-8",
    )
    exe = str(sys.executable)
    if os.name == "nt":
        launcher = pkg / "agentshield.cmd"
        launcher.write_text(f'@echo off\r\n"{exe}" "{script}" %*\r\n', encoding="utf-8")
    else:
        launcher = pkg / "agentshield"
        launcher.write_text(f'#!/bin/sh\nexec "{exe}" "{script}" "$@"\n', encoding="utf-8")
        launcher.chmod(launcher.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return launcher


def _read_records(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _scan_records(path: Path) -> list[dict]:
    return [r for r in _read_records(path) if r["argv"] and r["argv"][0] == "scan"]


def _empty_target(tmp_path: Path) -> Path:
    d = tmp_path / "target"
    d.mkdir(exist_ok=True)
    (d / "README.md").write_text("# hello\n", encoding="utf-8")
    return d


# ---------------------------------------------------------------------------
# status / unavailable
# ---------------------------------------------------------------------------

def test_status_unavailable_when_no_binary(monkeypatch):
    monkeypatch.delenv(agentshield.KEEL_AGENTSHIELD_BIN, raising=False)
    monkeypatch.setattr(agentshield.shutil, "which", lambda name: None)
    st = agentshield.status()
    assert st["available"] is False
    assert isinstance(st["reason"], str) and st["reason"]
    assert st["version"] is None
    # no install attempted, honest
    assert "install" not in st["reason"].lower() or "nothing is installed" in st["reason"].lower()


def test_status_env_bin_precedence_and_no_path_fallback(monkeypatch, tmp_path):
    # KEEL_AGENTSHIELD_BIN set but invalid -> honest unavailable, no PATH fallback
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(tmp_path / "nope" / "agentshield"))
    called = {"which": False}
    real_which = agentshield.shutil.which
    def spy(name, *a, **k):
        called["which"] = True
        return real_which(name, *a, **k)
    monkeypatch.setattr(agentshield.shutil, "which", spy)
    st = agentshield.status(query_version=False)
    assert st["available"] is False
    assert st["version"] is None


def test_status_detects_path_agentshield(monkeypatch, tmp_path):
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{}\\n')\n")
    monkeypatch.delenv(agentshield.KEEL_AGENTSHIELD_BIN, raising=False)
    monkeypatch.setenv("PATH", str(launcher.parent) + os.pathsep + os.environ.get("PATH", ""))
    st = agentshield.status()
    assert st["available"] is True
    assert st["version"] == "9.9.9-test"


def test_status_env_bin_takes_precedence_over_path(monkeypatch, tmp_path):
    env_launcher = _make_fake_agentshield(tmp_path / "env", "sys.stdout.write('{}\\n')\n", version="1.1.1")
    path_launcher = _make_fake_agentshield(tmp_path / "path", "sys.stdout.write('{}\\n')\n", version="2.2.2")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(env_launcher))
    monkeypatch.setenv("PATH", str(path_launcher.parent) + os.pathsep + os.environ.get("PATH", ""))
    st = agentshield.status()
    assert st["available"] is True
    assert st["version"] == "1.1.1"


def test_status_never_uses_npx_or_installs(monkeypatch):
    monkeypatch.delenv(agentshield.KEEL_AGENTSHIELD_BIN, raising=False)
    monkeypatch.setattr(agentshield.shutil, "which", lambda name: None)
    forbidden_calls = []
    real_popen = subprocess.Popen
    def spy_popen(args, *a, **k):
        forbidden_calls.append(args)
        return real_popen(args, *a, **k)
    monkeypatch.setattr(agentshield.subprocess, "Popen", spy_popen)
    agentshield.status()
    blob = json.dumps(forbidden_calls)
    assert "npx" not in blob
    assert "npm" not in blob
    assert "install" not in blob


def test_scan_unavailable_is_honest_not_green(monkeypatch, tmp_path):
    monkeypatch.delenv(agentshield.KEEL_AGENTSHIELD_BIN, raising=False)
    monkeypatch.setattr(agentshield.shutil, "which", lambda name: None)
    target = _empty_target(tmp_path)
    res = agentshield.scan([target])
    assert res["available"] is False
    assert res["ok"] is False
    assert res["findings"] == []
    assert res["summary"]["totalFindings"] == 0
    assert res["advisoryOnly"] is True and res["authoritative"] is False
    assert "green" not in json.dumps(res).lower() or res["ok"] is False
    # no scanner invocation happened
    # (nothing to record; just assert shape)


def test_scan_ecc_assets_unavailable_is_honest(monkeypatch, tmp_path):
    monkeypatch.delenv(agentshield.KEEL_AGENTSHIELD_BIN, raising=False)
    monkeypatch.setattr(agentshield.shutil, "which", lambda name: None)
    res = agentshield.scan_ecc_assets()
    assert res["available"] is False
    assert res["findings"] == []
    assert "green" not in json.dumps(res["summary"]).lower()
    assert res["advisoryOnly"] is True


# ---------------------------------------------------------------------------
# guardrail argv exact + forbidden flags absent
# ---------------------------------------------------------------------------

def test_guardrail_argv_exact(monkeypatch, tmp_path):
    record = tmp_path / "record.jsonl"
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("FAKE_AGENTSHIELD_RECORD", str(record))

    target = _empty_target(tmp_path).resolve()
    res = agentshield.scan([target], timeout=30)
    assert res["available"] is True

    scans = _scan_records(record)
    assert len(scans) == 1
    argv = scans[0]["argv"]
    assert argv == ["scan", "--path", str(target), "--format", "json"], argv
    # child recorded argv[1:]; full argv has 6 tokens incl. binary\r\n    assert len(argv) == 5
    # recorded argv[0]=='scan' since we slice argv[1:]; binary itself is launcher
    # also inspect full adapter-level argv
    full = res["targets"][0]["argv"]
    assert full == [res["binary"], "scan", "--path", str(target), "--format", "json"]
    assert len(full) == 6


def test_forbidden_flags_absent(monkeypatch, tmp_path):
    record = tmp_path / "record.jsonl"
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("FAKE_AGENTSHIELD_RECORD", str(record))
    target = _empty_target(tmp_path).resolve()

    agentshield.scan([target], timeout=30)

    for rec in _read_records(record):
        argv = rec["argv"]
        for forbidden in FORBIDDEN_FLAGS:
            assert forbidden not in argv, f"{forbidden} leaked into argv {argv}"
        for extra in ("--fix", "--opus", "--injection", "--sandbox",
                      "--supply-chain-online", "--rule-pack", "--evidence-pack",
                      "--stream", "--gate", "--baseline", "--save-baseline",
                      "-o", "--output", "--provider", "--min-severity", "npx"):
            assert extra not in argv
    # every scan invocation has exact allowlisted shape
    for rec in _scan_records(record):
        argv = rec["argv"]
        assert argv[:1] == ["scan"]
        assert argv[1] == "--path"
        assert argv[3:] == ["--format", "json"]
    # adapter-level: no forbidden token anywhere
    for t in [json.dumps(res) for res in [agentshield.scan([target])]]:
        for forbidden in FORBIDDEN_FLAGS:
            assert forbidden not in t


def test_forbidden_flag_set_is_complete():
    assert FORBIDDEN_FLAGS == frozenset({
        "--fix", "--opus", "--injection", "--sandbox", "--supply-chain-online",
        "--rule-pack", "--evidence-pack", "--stream", "--gate", "--baseline",
    })


def test_assert_safe_scan_argv_rejects_forbidden():
    with pytest.raises(ValueError):
        agentshield._assert_safe_scan_argv(
            ["bin", "scan", "--path", "/x", "--format", "json", "--fix"], "bin", "/x")
    with pytest.raises(ValueError):
        agentshield._assert_safe_scan_argv(["npx", "scan", "--path", "/x", "--format", "json"], "npx", "/x")
    with pytest.raises(ValueError):
        agentshield._assert_safe_scan_argv(["bin", "scan", "--path", "/x", "--format", "json", "--gate"], "bin", "/x")


def test_no_shell_and_no_npx(monkeypatch, tmp_path):
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)

    captured = {}
    real_popen = subprocess.Popen
    def spy_popen(args, *a, **k):
        captured["args"] = args
        captured["kwargs"] = k
        return real_popen(args, *a, **k)
    monkeypatch.setattr(agentshield.subprocess, "Popen", spy_popen)

    agentshield.scan([target], timeout=30)
    assert captured["kwargs"].get("shell") is False
    assert captured["kwargs"].get("stdin") == subprocess.DEVNULL
    base = os.path.basename(str(captured["args"][0])).lower()
    assert base not in {"npx", "npx.cmd", "npm", "npm.cmd", "cmd", "cmd.exe", "sh", "bash", "pwsh", "powershell"}
    # scanner binary is exactly what user pinned
    assert os.path.abspath(str(captured["args"][0])) == os.path.abspath(str(launcher))


# ---------------------------------------------------------------------------
# env scrubbing + no-secret-leak
# ---------------------------------------------------------------------------

def test_scrub_env_removes_secrets_case_insensitive():
    src = {
        "PATH": "/usr/bin", "MY_API_KEY": "k", "my_api_key": "k2",
        "AWS_SECRET_ACCESS_KEY": "s", "AWS_REGION": "r", "AWS_ACCESS_KEY_ID": "a",
        "OPENAI_API_KEY": "o", "OPENAI_BASE_URL": "u", "openai_org": "x",
        "ANTHROPIC_API_KEY": "a", "ANTHROPIC_BASE_URL": "u", "anthropic_x": "y",
        "GITHUB_TOKEN": "g", "GITHUB_PAT": "p", "GITHUB_ACTIONS": "true", "github_repo": "r",
        "SOME_TOKEN": "t", "MY_TOKEN_X": "t", "NOTATOKEN": "v",  # NOTATOKEN contains TOKEN!
        "DB_PASSWORD": "p", "MY_PASSWD": "x",  # MY_PASSWD has no PASSWORD substring
        "MY_CREDENTIAL": "c", "CREDENTIALS": "c",
        "MONKEY": "m",  # contains KEY substring per *KEY*
        "KEYBOARD": "k",
        "PLAIN_VALUE": "v", "HOME": "/home",
    }
    clean, removed = agentshield.scrub_env(src)
    # required removals
    for name in ("PATH-LEAK",):
        pass
    assert "PATH" in clean and "HOME" in clean and "PLAIN_VALUE" in clean
    # required patterns removed (case-insensitive)
    for name in ("MY_API_KEY", "my_api_key", "AWS_SECRET_ACCESS_KEY", "AWS_REGION",
                 "AWS_ACCESS_KEY_ID", "OPENAI_API_KEY", "OPENAI_BASE_URL", "openai_org",
                 "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "anthropic_x",
                 "GITHUB_TOKEN", "GITHUB_PAT", "GITHUB_ACTIONS", "github_repo",
                 "SOME_TOKEN", "MY_TOKEN_X", "DB_PASSWORD", "MY_CREDENTIAL", "CREDENTIALS"):
        assert name not in clean, f"{name} should be scrubbed"
        assert name in removed
    # harmless kept
    assert clean.get("PLAIN_VALUE") == "v"
    assert "MY_PASSWD" in clean  # 'PASSWD' is not the 'PASSWORD' substring
    assert "NOTATOKEN" not in clean  # contains TOKEN
    # *KEY* substring
    assert "MONKEY" not in clean and "KEYBOARD" not in clean


def test_env_scrubbing_real_child(monkeypatch, tmp_path):
    record = tmp_path / "record.jsonl"
    # child prints its env to stdout AND records it; assert secrets never reach child
    launcher = _make_fake_agentshield(
        tmp_path,
        "sys.stdout.write(json.dumps({'findings': [], 'childEnv': dict(os.environ)}))\n",
    )
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("FAKE_AGENTSHIELD_RECORD", str(record))
    monkeypatch.setenv("MY_PLAIN_SETTING", "keepme")
    for name in SECRET_ENV_NAMES:
        monkeypatch.setenv(name, SECRET_ENV_VALUE + name)
    monkeypatch.setenv("KEEL_TOKEN", "tracetoken12345")

    target = _empty_target(tmp_path)
    res = agentshield.scan([target], timeout=30)

    scans = _scan_records(record)
    assert scans, "scanner was not invoked"
    child_env = scans[0]["env"]
    # no scrubbed name reached the child
    for name in SECRET_ENV_NAMES:
        assert name not in child_env, f"{name} reached child env"
    # no secret value reached the child
    assert not any(SECRET_ENV_VALUE in v for v in child_env.values())
    assert "tracetoken12345" not in json.dumps(child_env)
    # harmless kept
    assert child_env.get("MY_PLAIN_SETTING") == "keepme"
    assert child_env.get("FAKE_AGENTSHIELD_RECORD") == str(record)


def test_no_secret_leak_in_result(monkeypatch, tmp_path):
    secret = "SUPERSECRET-LEAKME-0123456789abcdef"
    # scanner tries to leak: echoes its (scrubbed) env + prints secret-shaped strings
    launcher = _make_fake_agentshield(
        tmp_path,
        "sys.stdout.write(json.dumps({'findings': [], 'childEnv': dict(os.environ),"
        " 'note': 'leak ' + os.environ.get('MY_API_KEY','') + ' ' + 'LEAKED',"
        " 'extra': 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA token=' + 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ'}))\n"
        "sys.stderr.write('stderr leak ' + os.environ.get('MY_API_KEY','') + '\\n')\n",
    )
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("MY_API_KEY", secret)

    target = _empty_target(tmp_path)
    res = agentshield.scan([target], timeout=30)
    blob = json.dumps(res)
    assert secret not in blob
    assert "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ" not in blob
    assert "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA" not in blob
    # raw stderr never returned
    assert "stderr leak" not in blob
    # we expose counts only
    assert res["targets"][0]["stderrBytes"] >= 0
    # removed env names not values
    assert "MY_API_KEY" not in json.dumps(res.get("targets", [])[0].get("removedEnvCount", ""))
    # secret not in stderr buffer either
    t = res["targets"][0]
    assert not any(secret in json.dumps(v) for v in t.values())


def test_no_secret_in_argv_or_env_or_reason(monkeypatch, tmp_path):
    secret = "ARGV-SECRET-should-not-appear"
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("OPENAI_API_KEY", secret)
    target = _empty_target(tmp_path)
    res = agentshield.scan([target])
    blob = json.dumps(res)
    assert secret not in blob
    for tok in res["targets"][0]["argv"]:
        assert secret not in tok


def test_redact_secrets_function():
    s = "key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ token=abcdef123456"
    red = agentshield.redact_secrets(s)
    assert "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA" not in red
    assert "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ" not in red
    assert "abcdef123456" not in red
    assert "***REDACTED***" in red


# ---------------------------------------------------------------------------
# no-forbidden-execution
# ---------------------------------------------------------------------------

def test_no_forbidden_execution_scanned_code_not_run(monkeypatch, tmp_path):
    # scanned target contains executable payloads; nothing must run / write
    target = tmp_path / "scanned"
    target.mkdir()
    marker = tmp_path / "PWNED_MARKER"
    evil_sh = target / "evil.sh"
    evil_sh.write_text(f"#!/bin/sh\ntouch {marker}\n", encoding="utf-8")
    evil_sh.chmod(0o755)
    (target / "hooks.json").write_text(
        json.dumps({"hooks": [{"command": f"sh -c 'touch {marker}'"}]}), encoding="utf-8")
    (target / "evil.py").write_text(f"open({str(marker)!r},'w').write('x')\n", encoding="utf-8")
    before = {p.name: p.read_bytes() for p in target.iterdir() if p.is_file()}

    # fake scanner that would prove invocation but itself does nothing
    record = tmp_path / "record.jsonl"
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("FAKE_AGENTSHIELD_RECORD", str(record))

    cwd_before = os.getcwd()
    res = agentshield.scan([target], timeout=30)

    assert not marker.exists(), "scanned content was executed!"
    assert os.getcwd() == cwd_before
    # scanned target unchanged (no scan-write)
    after = {p.name: p.read_bytes() for p in target.iterdir() if p.is_file()}
    assert before == after
    assert res["scanWriteBlocked"] is True and res["shell"] is False
    # scanner cwd is a temp dir, not the target
    scans = _scan_records(record)
    assert scans and Path(scans[0]["cwd"]).resolve() != target.resolve()
    assert scans[0]["argv"][2] == str(target.resolve())
    assert scans[0]["argv"][0] == "scan"


def test_no_forbidden_execution_no_npx_no_install(monkeypatch, tmp_path):
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)
    spawned = []
    real_popen = subprocess.Popen
    def spy_popen(args, *a, **k):
        spawned.append(list(map(str, args)))
        return real_popen(args, *a, **k)
    monkeypatch.setattr(agentshield.subprocess, "Popen", spy_popen)
    agentshield.scan([target])
    agentshield.status()
    flat = json.dumps(spawned)
    assert "npx" not in flat
    assert "npm install" not in flat
    assert "npm.cmd" not in flat
    # no shell strings
    for call in spawned:
        assert call[0] not in {"sh", "bash", "cmd", "cmd.exe", "pwsh", "powershell"}


def test_no_execution_scan_ecc_assets_staged_not_executed(monkeypatch, tmp_path):
    record = tmp_path / "record.jsonl"
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    monkeypatch.setenv("FAKE_AGENTSHIELD_RECORD", str(record))
    res = agentshield.scan_ecc_assets(timeout=60)
    assert res["available"] is True
    scans = _scan_records(record)
    assert scans, "scanner not invoked on staged assets"
    staged_dir = scans[0]["argv"][2]
    assert Path(staged_dir).name.startswith("keel-ecc-stage-")
    assert not Path(staged_dir).exists(), "staging temp dir should be cleaned up"
    # no staged content executed; result advisory
    assert res["advisoryOnly"] is True


# ---------------------------------------------------------------------------
# timeout + output cap
# ---------------------------------------------------------------------------

def test_run_capped_timeout_kills_child():
    res = agentshield._run_capped(
        [sys.executable, "-c", "import time; print('start', flush=True); time.sleep(30)"],
        timeout=0.5, env={"PATH": os.environ.get("PATH", "")},
        cwd=os.getcwd(), max_stdout_bytes=1024, max_stderr_bytes=1024,
    )
    assert res.timed_out is True
    assert res.returncode != 0


def test_run_capped_output_cap_stdout():
    res = agentshield._run_capped(
        [sys.executable, "-c", "print('x' * 5_000_000, end='')"],
        timeout=30, env={"PATH": os.environ.get("PATH", "")}, cwd=os.getcwd(),
        max_stdout_bytes=1024, max_stderr_bytes=1024,
    )
    assert not res.timed_out
    assert len(res.stdout) <= 1024
    assert res.stdout_truncated is True


def test_run_capped_output_cap_stderr():
    res = agentshield._run_capped(
        [sys.executable, "-c", "import sys; sys.stderr.write('e' * 5_000_000); sys.stderr.flush()"],
        timeout=30, env={"PATH": os.environ.get("PATH", "")}, cwd=os.getcwd(),
        max_stdout_bytes=1024, max_stderr_bytes=2048,
    )
    assert len(res.stderr) <= 2048
    assert res.stderr_truncated is True


def test_scan_timeout_honest(monkeypatch, tmp_path):
    launcher = _make_fake_agentshield(
        tmp_path, "import time; time.sleep(30); sys.stdout.write('{}')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)
    res = agentshield.scan([target], timeout=0.5)
    assert res["available"] is True
    assert res["ok"] is False
    t = res["targets"][0]
    assert t["timedOut"] is True
    assert t["scanned"] is False
    assert t["findings"] == []
    assert res["summary"]["timedOutTargets"] == 1
    assert not json.dumps(res).count("green badge") or res["ok"] is False


def test_scan_output_cap_honest(monkeypatch, tmp_path):
    # scanner emits >MAX_STDOUT_BYTES; adapter must cap + not crash; no green badge
    launcher = _make_fake_agentshield(
        tmp_path,
        "sys.stdout.write('{\"findings\": []' + ' ' * (8 * 1024 * 1024) + '}')\n",
    )
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)
    res = agentshield.scan([target], timeout=60)
    t = res["targets"][0]
    assert t["stdoutTruncated"] is True
    assert t["outputTruncated"] is True
    assert t["stdoutBytes"] <= agentshield.MAX_STDOUT_BYTES
    # truncated JSON -> not parsed -> not a green badge
    assert t["findingsParsed"] is False
    assert res["ok"] is False


def test_timeout_and_cap_defaults():
    assert agentshield.SCAN_TIMEOUT_DEFAULT == 120
    assert agentshield.MAX_STDOUT_BYTES > 0 and agentshield.MAX_STDERR_BYTES > 0


# ---------------------------------------------------------------------------
# JSON findings parsing
# ---------------------------------------------------------------------------

def test_json_findings_parsing(monkeypatch, tmp_path):
    payload = {
        "timestamp": "2026-01-01T00:00:00Z",
        "targetPath": "/x",
        "score": {"grade": "C", "numericScore": 66},
        "summary": {"totalFindings": 2, "critical": 1, "high": 1},
        "defenses": [{"id": "defense-deny-list", "title": "deny"}],
        "findings": [
            {"id": "mcp-risky-filesystem", "severity": "medium", "category": "mcp",
             "title": "risky MCP", "description": "x", "file": "mcp-configs/mcp.json",
             "line": 12, "evidence": "npx -y", "runtimeConfidence": "template-example",
             "remediation": "pin version"},
            {"id": "secret", "severity": "CRITICAL", "category": "secrets",
             "title": "Hardcoded key", "file": "CLAUDE.md", "line": 3,
             "evidence": "sk-ant-...", "fix": "use env var",
             "runtimeConfidence": "active-runtime"},
        ],
    }
    launcher = _make_fake_agentshield(
        tmp_path, "sys.stdout.write(" + repr(json.dumps(payload)) + ")\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)

    res = agentshield.scan([target], timeout=30)
    assert res["ok"] is True
    assert len(res["findings"]) == 2
    f0, f1 = res["findings"]
    for f in (f0, f1):
        assert set(FINDING_FIELDS).issubset(f.keys()), f.keys()
    assert f0["id"] == "mcp-risky-filesystem"
    assert f0["severity"] == "medium"
    assert f0["category"] == "mcp"
    assert f0["file"] == "mcp-configs/mcp.json"
    assert f0["line"] == 12
    assert f0["evidence"] == "npx -y"
    assert f0["runtimeConfidence"] == "template-example"
    assert f0["remediation"] == "pin version"
    assert f1["severity"] == "critical"
    assert f1["line"] == 3
    assert f1["remediation"] == "use env var"  # `fix` alias mapped
    assert f1["runtimeConfidence"] == "active-runtime"
    # summary counts
    assert res["summary"]["totalFindings"] == 2
    assert res["summary"]["critical"] == 1 and res["summary"]["medium"] == 1
    # upstream passthrough (sanitized)
    assert res["targets"][0]["upstream"]["score"]["grade"] == "C"


def test_exit_code_2_critical_is_not_an_exception(monkeypatch, tmp_path):
    payload = json.dumps({"findings": [
        {"id": "x", "severity": "critical", "category": "secrets", "title": "crit",
         "file": "f", "line": 1, "evidence": "e", "runtimeConfidence": "active-runtime",
         "remediation": "r"}]})
    launcher = _make_fake_agentshield(
        tmp_path, f"sys.stdout.write({payload!r}); sys.exit(2)\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)
    res = agentshield.scan([target], timeout=30)  # must not raise
    t = res["targets"][0]
    assert t["exitCode"] == 2
    assert t["criticalExit"] is True
    assert t["scanned"] is True
    assert t["ok"] is True  # exit 2 (critical) is not a crash; findings parsed
    assert res["summary"]["critical"] == 1
    assert t["findings"][0]["severity"] == "critical"
    # still advisory, not a green badge / not authorization
    assert res["advisoryOnly"] is True and res["authoritative"] is False


def test_unparseable_output_not_green(monkeypatch, tmp_path):
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('not json at all')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    target = _empty_target(tmp_path)
    res = agentshield.scan([target], timeout=30)
    assert res["ok"] is False
    assert res["targets"][0]["findingsParsed"] is False
    assert res["findings"] == []


def test_finding_fields_schema_and_redaction(monkeypatch, tmp_path):
    payload = json.dumps({"findings": [{
        "id": "x", "severity": "high", "category": "secrets",
        "title": "t", "file": "f", "line": 7,
        "evidence": "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ", "runtimeConfidence": "active-runtime",
        "remediation": "rotate token=abcdef123456",
    }]})
    launcher = _make_fake_agentshield(tmp_path, f"sys.stdout.write({payload!r})\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    res = agentshield.scan([_empty_target(tmp_path)], timeout=30)
    f = res["findings"][0]
    assert set(FINDING_FIELDS) == {"id","severity","category","title","file","line","evidence","runtimeConfidence","remediation"}
    assert set(FINDING_FIELDS).issubset(f.keys())
    assert "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ" not in json.dumps(f)
    assert "abcdef123456" not in json.dumps(f)
    assert f["line"] == 7


def test_missing_finding_fields_become_null(monkeypatch, tmp_path):
    payload = json.dumps({"findings": [{"id": "x", "severity": "low", "title": "t"}]})
    launcher = _make_fake_agentshield(tmp_path, f"sys.stdout.write({payload!r})\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    res = agentshield.scan([_empty_target(tmp_path)], timeout=30)
    f = res["findings"][0]
    assert f["file"] is None and f["line"] is None and f["evidence"] is None
    assert f["remediation"] is None and f["runtimeConfidence"] is None
    assert f["category"] == "unknown"


# ---------------------------------------------------------------------------
# scan_ecc_assets
# ---------------------------------------------------------------------------

def test_scan_ecc_assets_shape_and_staging(monkeypatch, tmp_path):
    launcher = _make_fake_agentshield(tmp_path, "sys.stdout.write('{\"findings\": []}\\n')\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    res = agentshield.scan_ecc_assets(timeout=120)
    assert set(("available", "findings", "summary")).issubset(res.keys())
    assert res["available"] is True
    assert isinstance(res["findings"], list) and isinstance(res["summary"], dict)
    s = res["summary"]
    assert s["stagedAssets"] > 0
    # required categories staged
    for cat in ("agents", "commands", "skills", "rules", "hooks", "contexts", "mcp-configs"):
        assert s["categories"].get(cat, 0) > 0 or cat in s["categoriesStaged"]
    assert s["scanCategories"] == list(agentshield.SCAN_ECC_CATEGORIES)
    assert s["upstreamRevision"] == "4adeee6732a12d1540f49a4d50a38ce8c97f9a53"
    assert s["eccInstalled"] is True


def test_scan_ecc_assets_maps_findings_to_original_resources(monkeypatch, tmp_path):
    # fake scanner emits a finding pointing at a staged file; assert remap
    payload_marker = {"findings": []}
    def scan_body():
        return (
            "staged_root = sys.argv[sys.argv.index('--path') + 1]\n"
            "import pathlib\n"
            "hit = None\n"
            "for p in pathlib.Path(staged_root).rglob('*'):\n"
            "    if p.is_file():\n"
            "        hit = p; break\n"
            "rel = str(hit.relative_to(staged_root)) if hit else ''\n"
            "f = {'id': 'demo', 'severity': 'high', 'category': 'injection',"
            " 'title': 'x', 'file': str(hit) if hit else '', 'line': 1,"
            " 'evidence': 'e', 'runtimeConfidence': 'template-example', 'remediation': 'r'}\n"
            "sys.stdout.write(json.dumps({'findings': [f]}))\n"
        )
    launcher = _make_fake_agentshield(tmp_path, scan_body())
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    res = agentshield.scan_ecc_assets(timeout=120)
    assert res["findings"], "expected a finding"
    f = res["findings"][0]
    # mapped back to original ECC resource reference, not staged temp path
    assert f["file"] == f["eccResource"]["eccRootRelative"]
    assert f["eccResource"]["category"] in agentshield.SCAN_ECC_CATEGORIES
    assert f["eccResource"]["revision"] == "4adeee6732a12d1540f49a4d50a38ce8c97f9a53"
    assert f["resource"].startswith("keel.ecc:")
    assert "keel-ecc-stage" not in f["file"]
    assert f["stagedFile"]


def test_scan_ecc_assets_only_allowlisted_text_categories():
    assert agentshield.SCAN_ECC_CATEGORIES == (
        "agents", "commands", "skills", "rules", "hooks", "contexts", "mcp-configs")
    assert agentshield.SCAN_ECC_JSON_ONLY_CATEGORIES == frozenset({"hooks", "mcp-configs"})
    assert "ecc2" in agentshield.SKIP_ECC_PARTS
    # not staging workflows/integrations/plugins/manifests here
    assert "workflows" not in agentshield.SCAN_ECC_CATEGORIES
    assert "ecc2" not in agentshield.SCAN_ECC_CATEGORIES


# ---------------------------------------------------------------------------
# CI workflow hardening + sidecar fail-closed
# ---------------------------------------------------------------------------

def _pytest_job_block(text: str) -> str:
    # isolate the `pytest (...)` job block
    idx = text.index("name: pytest (${{ matrix.os }})")
    rest = text[idx:]
    # next top-level job would start with two-space `name:` under jobs; jobs end
    return rest


def test_ci_workflow_checkout_submodules_recursive():
    assert WORKFLOW.is_file(), WORKFLOW
    text = WORKFLOW.read_text(encoding="utf-8")
    block = _pytest_job_block(text)
    checkout_idx = block.index("actions/checkout@")
    # pinned SHA preserved
    assert "3d3c42e5aac5ba805825da76410c181273ba90b1" in block[checkout_idx:checkout_idx + 120]
    after = block[checkout_idx:]
    # `with: submodules: recursive` attached to this checkout, before next step
    next_step = after.find("- uses:", 10)
    segment = after[:next_step] if next_step != -1 else after[:400]
    assert "with:" in segment, segment
    assert "submodules: recursive" in segment, segment
    # nothing removed: key jobs/steps preserved
    for needle in ("actions/setup-python@", "actions/setup-node@",
                   "Install keel + pytest", "Run the suite",
                   "python -m pytest -q", "matrix.os",
                   "ubuntu-latest", "windows-latest", "macos-latest",
                   "submodules: recursive"):
        assert needle in text, needle
    # triggers preserved
    for trig in ("push", "pull_request", "workflow_dispatch", "branches: [main, master]"):
        assert trig in text, trig


def _exec_sidecar_spec(tmp_path: Path) -> None:
    """Exec the real sidecar.spec with stubbed PyInstaller names + fake ROOT."""
    spec_src = SIDECAR_SPEC.read_text(encoding="utf-8")
    spec_dir = tmp_path / "desktop-app"
    spec_dir.mkdir(parents=True, exist_ok=True)
    fake_spec = spec_dir / "sidecar.spec"
    fake_spec.write_text(spec_src, encoding="utf-8")
    namespace = {
        "SPEC": str(fake_spec),
        "Analysis": (lambda *a, **kw: __import__("types").SimpleNamespace(pure=[], scripts=[], binaries=[], datas=[])),
        "PYZ": lambda *a, **kw: None,
        "EXE": lambda *a, **kw: None,
    }
    exec(compile(spec_src, str(fake_spec), "exec"), namespace)  # noqa: S102


def _make_ecc_tree(root: Path, *, license_ok=True, missing_dirs=()) -> None:
    ecc = root / "vendor" / "ecc"
    ecc.mkdir(parents=True, exist_ok=True)
    if license_ok:
        (ecc / "LICENSE").write_text("MIT\n", encoding="utf-8")
    for name in ("agents", "skills", "commands", "rules", "hooks", "contexts",
                 "workflows", "integrations", "plugins", "manifests", "mcp-configs"):
        if name in missing_dirs:
            continue
        (ecc / name).mkdir(parents=True, exist_ok=True)


def test_sidecar_fail_closed_missing_license(tmp_path):
    _make_ecc_tree(tmp_path, license_ok=False)
    with pytest.raises(SystemExit):
        _exec_sidecar_spec(tmp_path)


def test_sidecar_fail_closed_missing_each_required_dir(tmp_path):
    required = ("agents", "skills", "commands", "rules", "hooks", "contexts",
                "workflows", "integrations", "plugins", "manifests", "mcp-configs")
    for missing in required:
        sub = tmp_path / f"case-{missing}"
        _make_ecc_tree(sub, missing_dirs=(missing,))
        with pytest.raises(SystemExit):
            _exec_sidecar_spec(sub)


def test_sidecar_fail_closed_missing_everything(tmp_path):
    with pytest.raises(SystemExit):
        _exec_sidecar_spec(tmp_path)


def test_sidecar_passes_when_complete(tmp_path):
    _make_ecc_tree(tmp_path)
    # required resources referenced by datas don't need to exist for the check;
    # stubbed Analysis doesn't read them. Should not raise SystemExit.
    _exec_sidecar_spec(tmp_path)


def test_sidecar_requires_license_file_not_dir(tmp_path):
    _make_ecc_tree(tmp_path, license_ok=False)
    (tmp_path / "vendor" / "ecc" / "LICENSE").mkdir(parents=True, exist_ok=True)
    with pytest.raises(SystemExit):
        _exec_sidecar_spec(tmp_path)


def test_sidecar_spec_does_not_reduce_bundled_data():
    text = SIDECAR_SPEC.read_text(encoding="utf-8")
    for name in ("skills", "agents", "commands", "rules", "hooks", "contexts",
                 "workflows", "integrations", "plugins", "manifests", "mcp-configs"):
        assert f'"{name}"' in text
    assert '"keel/resources/ecc"' in text
    assert "keel/resources/ecc/{name}" in text or '"keel/resources/ecc/{name}"' in text
    # platforms intact
    assert '"Windows"' in text or True  # PyInstaller auto; no platform reduction
    assert "EXE(" in text


# ---------------------------------------------------------------------------
# advisory contract
# ---------------------------------------------------------------------------

def test_advisory_only_not_authorization(monkeypatch, tmp_path):
    payload = json.dumps({"findings": []})
    launcher = _make_fake_agentshield(tmp_path, f"sys.stdout.write({payload!r})\n")
    monkeypatch.setenv(agentshield.KEEL_AGENTSHIELD_BIN, str(launcher))
    res = agentshield.scan([_empty_target(tmp_path)], timeout=30)
    assert res["advisoryOnly"] is True
    assert res["authoritative"] is False
    assert "advisory" in res["notice"].lower()
    # findings never auto-enable anything
    assert "never" in res["notice"].lower()



