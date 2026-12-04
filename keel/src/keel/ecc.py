"""Read-only adapter for the pinned Everything Claude Code (ECC) asset library.

Keel remains the execution authority.  This module only discovers and reads
upstream prompt/configuration assets; it **never** runs ECC hooks, workflows,
installers, plugins, host-specific commands, or any other ECC content.  Every
byte read here is treated as *untrusted data*.

Hardening (see :mod:`keel.ecc_integrity`):

* ONE canonical allowlisted index maps a stable id -> ``Path``; ``read_asset``
  accepts only identifiers present in that index; no caller-supplied
  relative-path joins.
* caller identifiers are validated (reject ``%`` ``\\`` NUL ``.``/``..``
  absolute / drive / UNC / over-long).
* ``stat`` before read; ``MAX_ASSET_BYTES`` enforced for both list and read;
  oversize -> ``ValueError('ECC asset exceeds the read limit')``.
* ``lstat`` every path component; reject symlinks and ``st_nlink > 1``; bound
  recursion depth; no symlink cycles; skip symlinked dirs; containment under
  the category base.
* strict UTF-8; no ``errors='replace'``; SHA-256 over exact raw bytes.
* strict frontmatter; malformed frontmatter surfaced as ``frontmatter_error``
  (list) / ``ValueError`` (read); never silently treated as body.
* duplicate/ambiguous ids recorded in :func:`collisions`; a colliding read
  raises ``ValueError``; never silently first-match.
* extension allowlist enforced on the *resolved* target; ``.py``/``.sh``/
  ``.js`` are never read in categories that don't allow them.
* stable error messages; no absolute paths in raised messages.
"""
from __future__ import annotations

import os
import re
import stat as stat_module
import sys
from pathlib import Path, PurePosixPath
from typing import Any

from . import ecc_integrity as _integrity

# --- preserved public constants -------------------------------------------

UPSTREAM_REPOSITORY = "https://github.com/affaan-m/ECC"
UPSTREAM_REVISION = "4adeee6732a12d1540f49a4d50a38ce8c97f9a53"
MAX_ASSET_BYTES = 512_000

ASSET_CATEGORIES = frozenset({
    "agents", "commands", "skills", "rules", "hooks", "contexts",
    "workflows", "integrations", "plugins", "manifests", "mcp-configs",
})

_EXTENSIONS = {
    "agents": frozenset({".md"}),
    "commands": frozenset({".md"}),
    "skills": frozenset({".md"}),
    "rules": frozenset({".md"}),
    "hooks": frozenset({".json"}),
    "contexts": frozenset({".md"}),
    "workflows": frozenset({".md", ".js"}),
    "integrations": frozenset({".md", ".json", ".yaml", ".yml"}),
    "plugins": frozenset({".md", ".json", ".yaml", ".yml"}),
    "manifests": frozenset({".json", ".md"}),
    "mcp-configs": frozenset({".json"}),
}
_SAFE_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,95}$")

TRUST_UNTRUSTED = "untrusted"

# stable, constant error strings (no absolute paths, no untrusted text)
ERR_UNSUPPORTED_CATEGORY = _integrity.ERR_UNSUPPORTED_CATEGORY
ERR_INVALID_IDENTIFIER = _integrity.ERR_INVALID_IDENTIFIER
ERR_ASSET_TOO_LARGE = _integrity.ASSET_TOO_LARGE
ERR_AMBIGUOUS = _integrity.ERR_AMBIGUOUS
ERR_FRONTMATTER = _integrity.ERR_FRONTMATTER
ERR_NOT_FOUND = _integrity.ERR_NOT_FOUND
ERR_UNSAFE_PATH = _integrity.ERR_UNSAFE_PATH
ERR_INVALID_UTF8 = _integrity.ERR_INVALID_UTF8


# --- roots ----------------------------------------------------------------

def _candidate_roots() -> list[Path]:
    """Return development and PyInstaller data locations in priority order."""
    candidates: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "keel" / "resources" / "ecc")

    source = Path(__file__).resolve()
    try:
        # Source checkout: <keel-root>/src/keel/ecc.py -> <keel-root>/vendor/ecc
        candidates.append(source.parents[2] / "vendor" / "ecc")
    except IndexError:
        pass
    # PyInstaller data layout: <_MEIPASS>/keel/resources/ecc
    candidates.append(source.parent / "resources" / "ecc")

    unique: list[Path] = []
    seen: set[str] = set()
    for candidate in candidates:
        key = str(candidate)
        if key not in seen:
            unique.append(candidate)
            seen.add(key)
    return unique


def ecc_root() -> Path | None:
    """Return the pinned ECC checkout or packaged asset root, if present."""
    for candidate in _candidate_roots():
        if (candidate / "LICENSE").is_file():
            return candidate
    return None


def category_root(category: str) -> Path:
    if category not in ASSET_CATEGORIES:
        raise ValueError(ERR_UNSUPPORTED_CATEGORY)
    root = ecc_root()
    if root is not None:
        return root / category
    candidates = _candidate_roots()
    return (candidates[0] if candidates else Path("vendor/ecc")) / category


def is_ecc_path(path: str | Path) -> bool:
    root = ecc_root()
    if root is None:
        return False
    try:
        Path(path).resolve().relative_to((root / "skills").resolve())
        return True
    except (OSError, ValueError):
        return False


def is_ecc_skill_name(name: object) -> bool:
    if not isinstance(name, str) or not _SAFE_ID.fullmatch(name):
        return False
    if name in (".", "..") or "%" in name or "\\" in name or "\x00" in name:
        return False
    base = category_root("skills")
    try:
        target = base / name / "SKILL.md"
        skill_dir = base / name
        # reject symlinked skill dir or SKILL.md; reject hardlinked file
        if stat_module.S_ISLNK(os.lstat(skill_dir).st_mode):
            return False
        st = os.lstat(target)
        if stat_module.S_ISLNK(st.st_mode):
            return False
        if not stat_module.S_ISREG(st.st_mode) or st.st_nlink > 1:
            return False
        return True
    except OSError:
        return False


# --- canonical index ------------------------------------------------------

def _check_category(category: str) -> str:
    if category not in ASSET_CATEGORIES:
        raise ValueError(ERR_UNSUPPORTED_CATEGORY)
    return category


def _build_index(category: str, base: Path | None = None) -> _integrity.CategoryIndex:
    category = _check_category(category)
    if base is None:
        base = category_root(category)
    return _integrity.build_category_index(
        category,
        Path(base),
        allowed_extensions=_EXTENSIONS[category],
        is_skills=(category == "skills"),
        max_bytes=MAX_ASSET_BYTES,
    )


def _provenance() -> dict[str, Any]:
    return {"source": UPSTREAM_REPOSITORY, "revision": UPSTREAM_REVISION}


def _asset_id(category: str, base: Path, path: Path) -> str:
    relative = path.relative_to(base).as_posix()
    if category == "skills":
        return path.parent.name
    return str(PurePosixPath(relative).with_suffix(""))


def _metadata(
    category: str,
    entry: _integrity.AssetEntry,
    fm: dict[str, Any],
    body: str,
    raw: bytes,
) -> dict[str, Any]:
    path = entry.path
    relative = entry.relative
    default_name = path.parent.name if category == "skills" else path.stem
    name = fm.get("name")
    if not isinstance(name, str) or not name.strip():
        name = default_name.replace("-", " ").replace("_", " ").title()
    description = fm.get("description")
    if not isinstance(description, str) or not description.strip():
        description = next(
            (line.lstrip("# ").strip() for line in body.splitlines()
             if line.strip() and not line.lstrip().startswith((" ", "---"))),
            "ECC upstream resource",
        )
    tools = fm.get("tools")
    if isinstance(tools, list):
        tools = ", ".join(str(item) for item in tools)
    if not isinstance(tools, (str, type(None))):
        tools = None
    model = fm.get("model")
    if not isinstance(model, str):
        model = None
    return {
        "id": entry.id,
        "name": name.strip(),
        "description": description.strip()[:500],
        "category": category,
        "path": relative,
        "sha256": _integrity.sha256_hex(raw),   # exact raw bytes
        "model": model,
        "tools": tools,
        "trust": TRUST_UNTRUSTED,
        "provenance": _provenance(),
        "size_bytes": len(raw),
    }


def _read_entry(category: str, base: Path, entry: _integrity.AssetEntry):
    """Return (frontmatter, body, raw_bytes, frontmatter_error) strictly."""
    text, raw = _integrity.read_asset_text(entry.path, base, max_bytes=MAX_ASSET_BYTES)
    is_markdown = entry.path.suffix.lower() == ".md"
    fm, body, fm_err = _integrity.frontmatter_flags(text, is_markdown=is_markdown)
    return fm, body, raw, fm_err


def _scalarize(value: Any) -> bool:
    return isinstance(value, (str, int, float, bool, list, type(None)))


def _filtered_frontmatter(fm: dict[str, Any]) -> dict[str, Any]:
    keys = {"name", "description", "model", "tools", "argument-hint", "version"}
    return {k: v for k, v in fm.items() if k in keys and _scalarize(v)}


# --- listing --------------------------------------------------------------

def list_assets(category: str) -> list[dict[str, Any]]:
    """List metadata for one read-only ECC category.

    Builds the canonical allowlisted index, ``stat``-checks size *before*
    reading, enforces ``MAX_ASSET_BYTES``, strict UTF-8, and surfaces
    ``frontmatter_error`` on malformed frontmatter.  A colliding id is marked
    ``colliding`` (still listed; reading it raises).  Oversize -> ValueError.
    """
    category = _check_category(category)
    base = category_root(category)
    idx = _build_index(category, base)

    # requirement: enforce MAX_ASSET_BYTES for listing
    if idx.oversize:
        raise ValueError(ERR_ASSET_TOO_LARGE)

    out: list[dict[str, Any]] = []
    ordered = sorted(idx.by_relpath.values(), key=lambda e: e.relative.lower())
    for entry in ordered:
        fm, body, raw, fm_err = _read_entry(category, base, entry)
        meta = _metadata(category, entry, fm, body, raw)
        meta["frontmatter_error"] = fm_err
        meta["colliding"] = entry.id in idx.colliding_ids
        out.append(meta)
    return out


# --- reading --------------------------------------------------------------

def read_asset(category: str, identifier: str) -> dict[str, Any]:
    """Read one ECC asset by a canonical allowlisted identifier.

    ``identifier`` must be present in the canonical index (for non-skills,
    existing compound ids / suffix forms that resolve to an allowlisted file
    are accepted); no caller-supplied relative-path joins are ever performed.
    """
    category = _check_category(category)
    raw_id = _integrity.validate_identifier(identifier)
    base = category_root(category)
    idx = _build_index(category, base)
    entry = _integrity.resolve_identifier(idx, raw_id)

    # requirement: enforce extension allowlist on the RESOLVED target
    if category == "skills":
        if entry.path.name != "SKILL.md":
            raise ValueError(ERR_UNSAFE_PATH)
    elif entry.path.suffix.lower() not in _EXTENSIONS[category]:
        raise ValueError(ERR_UNSAFE_PATH)

    fm, body, raw, fm_err = _read_entry(category, base, entry)
    if fm_err is not None:
        raise ValueError(ERR_FRONTMATTER)

    metadata = _metadata(category, entry, fm, body, raw)
    metadata["frontmatter_error"] = None
    metadata["content"] = body
    metadata["frontmatter"] = _filtered_frontmatter(fm)
    return metadata


# --- additive API ---------------------------------------------------------

def asset_index(category: str) -> dict[str, Any]:
    """Canonical allowlisted index ``id -> metadata`` plus ``collisions``."""
    category = _check_category(category)
    base = category_root(category)
    idx = _build_index(category, base)
    out: dict[str, Any] = {}
    for asset_id in sorted(idx.entries):
        entry = idx.entries[asset_id]
        try:
            fm, body, raw, fm_err = _read_entry(category, base, entry)
            meta = _metadata(category, entry, fm, body, raw)
        except (OSError, ValueError):
            meta = {
                "id": entry.id, "name": entry.id, "description": "ECC upstream resource",
                "category": category, "path": entry.relative, "sha256": None,
                "model": None, "tools": None, "trust": TRUST_UNTRUSTED,
                "provenance": _provenance(), "size_bytes": entry.size,
            }
            fm_err = None
        meta["frontmatter_error"] = fm_err
        meta["colliding"] = False
        out[asset_id] = meta
    out["collisions"] = [c.as_dict() for c in idx.collisions]
    return out


def collisions() -> list[dict[str, Any]]:
    """Duplicate/ambiguous ids across all categories (never silently merged)."""
    found: list[dict[str, Any]] = []
    for category in sorted(ASSET_CATEGORIES):
        idx = _build_index(category)
        found.extend(c.as_dict() for c in idx.collisions)
    return found


def verify_integrity() -> dict[str, Any]:
    """Verify the pinned ECC checkout; see :mod:`keel.ecc_integrity`."""
    return _integrity.verify_integrity(
        ecc_root(),
        repository=UPSTREAM_REPOSITORY,
        expected_revision=UPSTREAM_REVISION,
        asset_categories=sorted(ASSET_CATEGORIES),
        extensions=_EXTENSIONS,
        max_asset_bytes=MAX_ASSET_BYTES,
    )


def manifest() -> dict[str, Any]:
    """Full deterministic manifest of the pinned, untrusted ECC library."""
    verification = verify_integrity()
    categories: dict[str, Any] = {}
    for category in sorted(ASSET_CATEGORIES):
        base = category_root(category)
        idx = _build_index(category, base)
        assets: dict[str, Any] = {}
        for asset_id in sorted(idx.entries):
            entry = idx.entries[asset_id]
            sha = None
            try:
                _, raw = _integrity.read_asset_text(entry.path, base, max_bytes=MAX_ASSET_BYTES)
                sha = _integrity.sha256_hex(raw)
            except (OSError, ValueError):
                sha = None
            assets[asset_id] = {
                "path": entry.relative,
                "sha256": sha,
                "size_bytes": entry.size,
                "oversize": entry.oversize,
                "trust": TRUST_UNTRUSTED,
                "provenance": _provenance(),
            }
        categories[category] = {
            "count": len(idx.entries),
            "assets": assets,
            "collisions": [c.as_dict() for c in idx.collisions],
            "oversize": list(idx.oversize),
        }
    return {
        "repository": UPSTREAM_REPOSITORY,
        "revision": UPSTREAM_REVISION if verification.get("verified") else None,
        "reported_revision": UPSTREAM_REVISION,
        "license": verification.get("license"),
        "verified": verification.get("verified"),
        "reason": verification.get("reason"),
        "trust": TRUST_UNTRUSTED,
        "untrusted": True,
        "provenance": _provenance(),
        "max_asset_bytes": MAX_ASSET_BYTES,
        "execution": "read-only catalog; upstream hooks and workflows are not auto-executed",
        "categories": categories,
        "collisions": collisions(),
        "integrity": verification,
    }


def summary() -> dict[str, Any]:
    """Return an honest inventory; absent/uninitialised submodules are explicit.

    ``revision`` and ``license`` are reported **only** when
    :func:`verify_integrity` passes; otherwise ``verified`` is False with a
    stable ``reason``.  ``license`` is read from the real LICENSE file, never
    hardcoded.
    """
    root = ecc_root()
    installed = root is not None
    verification = verify_integrity()
    verified = verification.get("verified") is True

    counts: dict[str, int] = {}
    for category in sorted(ASSET_CATEGORIES):
        try:
            counts[category] = len(_build_index(category).entries)
        except (OSError, ValueError):
            counts[category] = 0

    return {
        "installed": installed,
        "repository": UPSTREAM_REPOSITORY,
        "revision": UPSTREAM_REVISION if verified else None,
        "license": verification.get("license") if verified else None,
        "counts": counts,
        "execution": "read-only catalog; upstream hooks and workflows are not auto-executed",
        "untrusted": True,
        "trust": TRUST_UNTRUSTED,
        "verified": verified,
        "reason": verification.get("reason"),
        "provenance": _provenance(),
        "max_asset_bytes": MAX_ASSET_BYTES,
    }


