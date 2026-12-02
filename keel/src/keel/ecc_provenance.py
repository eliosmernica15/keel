"""keel.ecc_provenance — provenance for ECC-origin skills.

ECC ("Everything Claude Code", the pinned submodule at ``keel/vendor/ecc``)
is *data*, never executable code.  Skills sourced from ECC are marked
``source='ecc'`` + ``trusted=False``, and that marking is STICKY: it survives
copying/installing the skill into ``user``/``project`` scope via a
``.keel-provenance.json`` sidecar written into the installed directory.

There is no code path that launders ECC -> user scope into ``trusted``:
provenance can only ever force ``source='ecc'`` + ``trusted=false``; it can
never elevate a skill to trusted, and ``is_enabled`` independently re-verifies
ECC provenance before honouring an explicit enable.

The provenance sidecar itself is treated as untrusted data: it is size-capped,
parsed defensively, rejected if it is a symlink, and never carries executable
content.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path

PROVENANCE_FILENAME = ".keel-provenance.json"
PROVENANCE_SCHEMA_VERSION = 1
PROVENANCE_SOURCE_ECC = "ecc"

# Hard cap on the provenance sidecar; it is small JSON.
_MAX_PROVENANCE_BYTES = 64 * 1024

_NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")

__all__ = [
    "PROVENANCE_FILENAME",
    "PROVENANCE_SCHEMA_VERSION",
    "PROVENANCE_SOURCE_ECC",
    "provenance_path",
    "read_provenance",
    "write_provenance",
    "pinned_ecc_root",
    "pinned_ecc_skills_root",
    "pinned_ecc_revision",
    "is_pinned_ecc_path",
    "ecc_verified",
]


def provenance_path(skill_dir: str | os.PathLike[str]) -> Path:
    """Path of the provenance sidecar inside an installed skill directory."""
    return Path(skill_dir) / PROVENANCE_FILENAME


def read_provenance(skill_dir: str | os.PathLike[str]) -> dict | None:
    """Tolerantly read ``.keel-provenance.json``.

    Returns ``None`` when the file is absent, a symlink, oversized, malformed,
    or not a JSON object.  Never raises.
    """
    p = provenance_path(skill_dir)
    try:
        if p.is_symlink():
            return None
        if not p.is_file():
            return None
        raw = p.read_bytes()[: _MAX_PROVENANCE_BYTES + 1]
        if len(raw) > _MAX_PROVENANCE_BYTES:
            return None
        doc = json.loads(raw.decode("utf-8", errors="replace"))
    except (OSError, ValueError):
        return None
    return doc if isinstance(doc, dict) else None


def write_provenance(skill_dir: str | os.PathLike[str], data: dict) -> Path:
    """Atomically write the provenance sidecar (temp file + os.replace).

    ``trusted`` is always forced to ``False``; ``source`` for ECC records is
    forced to ``'ecc'``.  Callers cannot write a laundered trusted record.
    """
    skill_dir = Path(skill_dir)
    doc = dict(data)
    # hard line: provenance can never assert trust; never launder to trusted
    doc["trusted"] = False
    doc.setdefault("schema_version", PROVENANCE_SCHEMA_VERSION)
    target = provenance_path(skill_dir)
    skill_dir.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False)
    fd, tmp_name = tempfile.mkstemp(
        prefix=PROVENANCE_FILENAME + ".", suffix=".tmp", dir=str(skill_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_name, target)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return target


# ---------------------------------------------------------------- pinned ECC

def pinned_ecc_root() -> Path | None:
    """Resolved pinned ECC submodule root, or None if unavailable."""
    try:
        from . import ecc
    except Exception:
        return None
    try:
        root = ecc.ecc_root()
    except Exception:
        return None
    if root is None:
        return None
    try:
        return Path(root).resolve()
    except OSError:
        return None


def pinned_ecc_skills_root() -> Path | None:
    """Resolved ``<pinned-ecc>/skills`` allowlisted root, or None."""
    root = pinned_ecc_root()
    if root is None:
        return None
    try:
        return (root / "skills").resolve()
    except OSError:
        return None


def pinned_ecc_revision() -> str:
    """Pinned upstream revision recorded in provenance + verification."""
    try:
        from . import ecc
    except Exception:
        return ""
    return str(getattr(ecc, "UPSTREAM_REVISION", "") or "")


def _contained(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def is_pinned_ecc_path(path: str | os.PathLike[str]) -> bool:
    """True if ``path`` resolves inside the pinned ECC submodule skills root."""
    skills_root = pinned_ecc_skills_root()
    if skills_root is None:
        return False
    try:
        real = Path(path).resolve(strict=True)
    except (OSError, RuntimeError):
        return False
    return _contained(real, skills_root)


# ------------------------------------------------------------ verification

def ecc_verified(skill) -> bool:
    """FAIL-CLOSED check that an ``source='ecc'`` skill has verifiable origin.

    Verified means one of:
      * the SKILL.md resolves inside the pinned ECC submodule ``skills`` root
        (contained, no symlink escape, valid name), or
      * it is an installed ECC-origin copy carrying a valid
        ``.keel-provenance.json``: source='ecc', trusted=false, matching
        sha256 of SKILL.md, pinned ``source_revision``, non-empty
        ``origin_id``, ``imported_as`` matching the name, no symlink escape.

    ECC skills are always untrusted; ``trusted`` is never honoured.
    """
    try:
        if getattr(skill, "source", None) != PROVENANCE_SOURCE_ECC:
            return False
        if getattr(skill, "trusted", True):
            return False                       # ECC must be untrusted
        name = getattr(skill, "name", "")
        if not isinstance(name, str) or not _NAME_RE.fullmatch(name):
            return False
        md = getattr(skill, "path", None)
        if md is None:
            return False
        md_path = Path(md)
        if md_path.name != "SKILL.md":
            return False
        if md_path.is_symlink():
            return False
        skill_dir = md_path.parent
        if skill_dir.is_symlink():
            return False
        try:
            real_md = md_path.resolve(strict=True)
            real_dir = skill_dir.resolve(strict=True)
        except (OSError, RuntimeError):
            return False
        # digest must match what the loader measured on SKILL.md
        recorded_sha = getattr(skill, "sha256", None)
        actual = _sha256_file(real_md)
        if not recorded_sha or actual != recorded_sha:
            return False

        skills_root = pinned_ecc_skills_root()
        in_pinned = (
            skills_root is not None
            and _contained(real_dir, skills_root)
            and real_dir.name == name
        )
        if in_pinned:
            return True

        prov = read_provenance(skill_dir)
        if prov is None:
            return False
        if prov.get("source") != PROVENANCE_SOURCE_ECC:
            return False
        if prov.get("trusted") is not False:
            return False
        if prov.get("sha256") != recorded_sha:
            return False
        if not prov.get("origin_id"):
            return False
        if prov.get("imported_as") != name:
            return False
        revision = pinned_ecc_revision()
        src_rev = prov.get("source_revision")
        if not src_rev:
            return False
        if revision and src_rev != revision:
            return False
        if real_dir.name != name:
            return False
        # No symlink escape of the skill dir itself.
        if _is_symlink_anywhere(md_path) or _is_symlink_anywhere(skill_dir):
            return False
        return True
    except Exception:
        return False


def _sha256_file(path: Path) -> str | None:
    import hashlib

    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _is_symlink_anywhere(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        for parent in path.parents:
            if parent.is_symlink():
                return True
    except OSError:
        return True
    return False
