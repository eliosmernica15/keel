"""Read-only adapter for the pinned Everything Claude Code (ECC) asset library.

Keel remains the execution authority. This module only discovers and reads
upstream prompt/configuration assets; it never runs ECC hooks, workflows,
installers, plugins, or host-specific commands.
"""
from __future__ import annotations

import hashlib
import re
import sys
from pathlib import Path, PurePosixPath
from typing import Any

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
        raise ValueError(f"unsupported ECC asset category: {category!r}")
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
    return (category_root("skills") / name / "SKILL.md").is_file()


def _files(category: str) -> list[Path]:
    base = category_root(category)
    if not base.is_dir():
        return []
    try:
        base_real = base.resolve()
    except OSError:
        return []
    allowed = _EXTENSIONS[category]
    out: list[Path] = []
    for path in base.rglob("*"):
        if not path.is_file() or path.name.startswith("."):
            continue
        if category == "skills":
            if path.name != "SKILL.md":
                continue
        elif path.suffix.lower() not in allowed:
            continue
        try:
            path.resolve().relative_to(base_real)
        except (OSError, ValueError):
            # Do not follow a symlink that escapes the pinned upstream tree.
            continue
        if any(part in {".git", "node_modules", "__pycache__"} for part in path.parts):
            continue
        out.append(path)
    return sorted(out, key=lambda p: p.as_posix().lower())


def _frontmatter(raw: str) -> tuple[dict[str, Any], str]:
    try:
        from .skills import _parse_frontmatter
        fm, body = _parse_frontmatter(raw)
        return fm if isinstance(fm, dict) else {}, body
    except Exception:
        return {}, raw


def _asset_id(category: str, base: Path, path: Path) -> str:
    relative = path.relative_to(base).as_posix()
    if category == "skills":
        return path.parent.name
    return str(PurePosixPath(relative).with_suffix(""))


def _metadata(category: str, path: Path) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    fm, body = _frontmatter(raw)
    base = category_root(category)
    relative = path.relative_to(base).as_posix()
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
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    return {
        "id": _asset_id(category, base, path),
        "name": name.strip(),
        "description": description.strip()[:500],
        "category": category,
        "path": relative,
        "sha256": digest,
        "model": model,
        "tools": tools,
    }


def list_assets(category: str) -> list[dict[str, Any]]:
    """List metadata for one read-only ECC category."""
    if category not in ASSET_CATEGORIES:
        raise ValueError(f"unsupported ECC asset category: {category!r}")
    out: list[dict[str, Any]] = []
    for path in _files(category):
        try:
            out.append(_metadata(category, path))
        except OSError:
            continue
    return out


def read_asset(category: str, identifier: str) -> dict[str, Any]:
    """Read one ECC asset using a contained relative path or simple asset id."""
    if category not in ASSET_CATEGORIES:
        raise ValueError(f"unsupported ECC asset category: {category!r}")
    if not isinstance(identifier, str) or not identifier.strip():
        raise ValueError("asset identifier is required")
    raw_id = identifier.strip()
    if "\\" in raw_id:
        raise ValueError("backslashes are not allowed in asset identifiers")
    rel = PurePosixPath(raw_id)
    if rel.is_absolute() or any(part in {"", ".", ".."} for part in rel.parts):
        raise ValueError("invalid asset path")
    if ":" in rel.parts[0]:
        raise ValueError("invalid asset path")

    base = category_root(category)
    if category == "skills":
        if len(rel.parts) != 1 or not _SAFE_ID.fullmatch(rel.name):
            raise ValueError("skill identifier must be a simple skill name")
        target = base / rel.name / "SKILL.md"
    else:
        # Resolve public catalog IDs (which may omit a suffix or retain a
        # compound stem such as "orch-review.workflow") before trying paths.
        target = next(
            (
                path for path in _files(category)
                if raw_id == _asset_id(category, base, path)
                or raw_id == path.relative_to(base).as_posix()
            ),
            None,
        )
        if target is None:
            if len(rel.parts) == 1 and not rel.suffix:
                extension = ".json" if category in {"hooks", "mcp-configs", "manifests"} else ".md"
                rel = rel.with_suffix(extension)
            target = base.joinpath(*rel.parts)

    try:
        target.resolve().relative_to(base.resolve())
    except (OSError, ValueError):
        raise ValueError("asset path escapes the ECC library") from None
    if not target.is_file():
        raise FileNotFoundError(f"ECC {category} asset not found: {identifier}")
    data = target.read_bytes()
    if len(data) > MAX_ASSET_BYTES:
        raise ValueError("ECC asset exceeds the read limit")
    raw = data.decode("utf-8", errors="replace")
    fm, body = _frontmatter(raw)
    metadata = _metadata(category, target)
    metadata["content"] = body
    metadata["frontmatter"] = {
        key: value for key, value in fm.items()
        if key in {"name", "description", "model", "tools", "argument-hint", "version"}
        and isinstance(value, (str, int, float, bool, list, type(None)))
    }
    return metadata


def summary() -> dict[str, Any]:
    """Return an honest inventory; absent/uninitialised submodules are explicit."""
    root = ecc_root()
    counts = {category: len(_files(category)) for category in sorted(ASSET_CATEGORIES)}
    installed = root is not None
    return {
        "installed": installed,
        "repository": UPSTREAM_REPOSITORY,
        "revision": UPSTREAM_REVISION,
        "license": "MIT" if installed else None,
        "counts": counts,
        "execution": "read-only catalog; upstream hooks and workflows are not auto-executed",
    }
