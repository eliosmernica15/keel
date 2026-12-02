from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import skills as skills_mod
from .skills import Skill, SkillError, _load_file, default_roots, discover
from .ecc_provenance import (
    PROVENANCE_FILENAME,
    PROVENANCE_SOURCE_ECC,
    ecc_verified,
    is_pinned_ecc_path,
    pinned_ecc_revision,
    pinned_ecc_root,
    pinned_ecc_skills_root,
    write_provenance,
)

STATE_PATH = Path(os.path.expanduser("~")) / ".keel" / "skills-state.json"

_NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")

_MISSING = object()


def _state() -> dict[str, bool]:
    if not STATE_PATH.is_file():
        return {}
    try:
        doc = json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError, UnicodeDecodeError):
        return {}
    return doc if isinstance(doc, dict) else {}


def _save_state(state: dict[str, bool]) -> None:
    """Atomic state save: write a temp file in the same dir, then os.replace."""
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(state, indent=2, sort_keys=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=STATE_PATH.name + ".", suffix=".tmp", dir=str(STATE_PATH.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_name, STATE_PATH)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _key(name: str, scope: str, digest: str) -> str:
    return f"{name}|{(scope or '').strip().lower()}|{(digest or '').strip().lower()}"


def _resolve_skill(name: str, project_root: Path | None) -> Skill | None:
    """Cheaply resolve a named skill without scanning every root entry.

    Same scope precedence + containment as ``skills.discover``; returns the
    winning valid skill or None.  Never raises.
    """
    if not _NAME_RE.fullmatch(name):
        return None
    try:
        roots = skills_mod.default_roots(project_root)
    except Exception:
        return None
    for root, scope in roots:
        try:
            if not root.is_dir():
                continue
            candidate = root / name / "SKILL.md"
            if not candidate.is_file():
                continue
            if scope == "ecc":
                try:
                    candidate.resolve().relative_to(root.resolve())
                except (OSError, ValueError):
                    continue
            try:
                skill = _load_file(candidate, scope)
            except SkillError:
                continue
            if skill.name != name:
                continue
            return skill
        except Exception:
            continue
    return None


def is_enabled(name: str, project_root: Path | None = None,
               digest: str | None = None, scope: str | None = None) -> bool:
    """FAIL CLOSED skill-enable check.

    State is keyed ``name|scope|digest``.  Legacy name-only keys are read ONLY
    for non-ECC sources.  Unknown / unresolvable / ECC-unverified skills are
    disabled.  ECC (``source='ecc'``) is disabled until explicitly enabled
    with a verified, digest-matching keyed entry.

    Backward compatible: ``is_enabled(name)`` and
    ``is_enabled(name, project_root)`` keep working.
    """
    try:
        return _is_enabled(name, project_root, digest, scope)
    except Exception:
        return False  # FAIL CLOSED


def _is_enabled(name: str, project_root: Path | None,
                digest: str | None, scope: str | None) -> bool:
    if not isinstance(name, str):
        return False
    key_name = name.strip().lower()
    if not key_name or not _NAME_RE.fullmatch(key_name):
        return False

    state = _state()

    # Resolve the winning skill (best effort); failure => unknown => disabled.
    skill = _resolve_skill(key_name, project_root)

    is_ecc = bool(skill is not None and skill.source == PROVENANCE_SOURCE_ECC)
    # Provenance-only ECC markers on a (re)loaded skill still count as ECC.
    if skill is not None and not is_ecc:
        prov = skill.provenance
        if isinstance(prov, dict) and prov.get("source") == PROVENANCE_SOURCE_ECC:
            is_ecc = True

    # ---- effective scope / digest for keying ----
    if scope is not None:
        eff_scope = scope
    elif skill is not None:
        eff_scope = skill.scope
    else:
        eff_scope = ""
    if digest is not None:
        eff_digest = digest
    elif skill is not None:
        eff_digest = skill.sha256
    else:
        eff_digest = ""
    eff_scope = (eff_scope or "").strip().lower()
    eff_digest = (eff_digest or "").strip().lower()

    # FAIL CLOSED: caller-supplied digest must match the resolved skill.
    if digest is not None and skill is not None and digest.strip().lower() != skill.sha256.lower():
        return False

    keyed = state.get(_key(key_name, eff_scope, eff_digest), _MISSING)
    keyed_enabled = None if keyed is _MISSING else bool(keyed)

    if is_ecc:
        # ECC: no legacy name-only keys; require verified origin + explicit
        # keyed enable.  Unverified ECC is always disabled.
        if skill is None:
            return False
        if not ecc_verified(skill):
            return False
        if keyed_enabled is None:
            return False
        return keyed_enabled

    # ---- non-ECC (native) ----
    if keyed_enabled is not None:
        return keyed_enabled
    # legacy name-only keys, read ONLY for non-ECC sources
    if key_name in state:
        legacy = state[key_name]
        return bool(legacy) if isinstance(legacy, bool) else bool(legacy)
    if skill is None:
        return False  # unknown / unresolvable => disabled
    if skill.injection_suspects:
        return False  # never auto-enable flagged skills
    return True       # native keeps current behavior (default enabled)


def set_enabled(name: str, enabled: bool) -> None:
    """Persist explicit enable/disable.  Writes a keyed ``name|scope|digest``
    entry; also writes a legacy name-only key for non-ECC sources.  ECC
    enablement is keyed-only (a name-only key is never written for ECC)."""
    _validate_skill_name(name)
    key_name = name.strip().lower()
    state = _state()
    flag = bool(enabled)

    skill = _resolve_skill(key_name, None)

    is_ecc = bool(skill is not None and skill.source == PROVENANCE_SOURCE_ECC)

    if is_ecc:
        scope = (skill.scope or "").strip().lower() if skill else ""
        digest = (skill.sha256 or "").strip().lower() if skill else ""
        state[_key(key_name, scope, digest)] = flag
    else:
        state[key_name] = flag                 # legacy name-only key
        if skill is not None:
            scope = (skill.scope or "").strip().lower()
            digest = (skill.sha256 or "").strip().lower()
        else:
            scope, digest = "", ""
        state[_key(key_name, scope, digest)] = flag
    _save_state(state)


def validate_skill(skill: Skill) -> list[str]:
    errors: list[str] = []
    if not skill.name:
        errors.append("missing name")
    if not skill.description:
        errors.append("missing description")
    if skill.injection_suspects:
        errors.append(f"injection suspects: {len(skill.injection_suspects)}")
    if not skill.trusted and skill.scope == "project":
        # project skills are untrusted by default; not an error, but report
        pass
    return errors


def discover_all(project_root: Path | None = None) -> list[Skill]:
    skills = discover(project_root)
    # attach enabled flag via state (Skill is frozen; return as-is, state queried separately)
    return skills


def select_skills(task: str, project_root: Path | None = None, limit: int = 5) -> list[Skill]:
    task_terms = set(w.lower() for w in task.replace("/", " ").split() if len(w) > 2)
    scored = []
    for skill in discover(project_root):
        if not is_enabled(skill.name, project_root):
            continue
        haystack = f"{skill.name} {skill.description}".lower()
        score = sum(1 for t in task_terms if t in haystack)
        if score > 0:
            scored.append((score, skill))
    scored.sort(key=lambda x: (-x[0], x[1].name))
    return [s for _, s in scored[:limit]]


def _target_root(scope: str, project_root: Path | None) -> Path:
    if scope == "user":
        root = Path(os.path.expanduser("~")) / ".keel" / "skills"
    elif scope == "project":
        if project_root is None:
            raise ValueError("project_root is required for project scope")
        try:
            root = Path(project_root).resolve() / ".keel" / "skills"
        except Exception:
            raise ValueError("invalid project_root")
    elif scope == "bundled":
        raise ValueError("cannot install into bundled scope")
    else:
        raise ValueError(f"unknown scope: {scope}")
    # Reject root symlink escape: the root itself must not be a symlink,
    # and its resolved location must contain the resolved root path.
    try:
        if root.exists() and root.is_symlink():
            raise ValueError(f"skill root is a symlink (escape rejected): {root}")
        root_resolved = root.resolve()
        if _has_symlinked_ancestor(root):
            raise ValueError(f"skill root has a symlinked ancestor (escape rejected): {root}")
        # containment: resolved root must be under its unresolved parent's resolve
        root_resolved.relative_to(root.parent.resolve())
    except ValueError:
        raise
    except Exception:
        raise ValueError("invalid target root")
    return root


def _has_symlinked_ancestor(path: Path) -> bool:
    try:
        current = path
        for ancestor in [current, *current.parents]:
            if ancestor.is_symlink():
                return True
    except OSError:
        return True
    return False


def _assert_contained(path: Path, root: Path, what: str) -> None:
    try:
        path.resolve().relative_to(root.resolve())
    except (ValueError, OSError):
        raise SkillError(f"path traversal in {what}: {path!r}")


def _validate_skill_name(name: str) -> None:
    """Validate a skill name to prevent path traversal (fullmatch)."""
    if not name or not isinstance(name, str):
        raise SkillError("skill name is required")
    if ".." in name or "/" in name or "\\" in name or os.path.sep in name:
        raise SkillError(f"invalid skill name (path traversal): {name!r}")
    if name in (os.curdir, os.pardir):
        raise SkillError(f"invalid skill name (path traversal): {name!r}")
    if os.path.isabs(name):
        raise SkillError(f"skill name must not be an absolute path: {name!r}")
    if not _NAME_RE.fullmatch(name):
        raise SkillError(f"invalid skill name: {name!r}")


# ---- safe-import policy ----------------------------------------------------

# Copy ONLY allowlisted non-executable text files.
ALLOWED_TEXT_EXTENSIONS = frozenset({".md", ".txt", ".json", ".yaml", ".yml"})
ALWAYS_ALLOWED_FILES = frozenset({"SKILL.md"})
# NEVER copy executables / hooks / installers / binary; allowlist already
# excludes them, and these names are rejected explicitly for defense in depth.
BLOCKED_EXTENSIONS = frozenset({
    ".py", ".sh", ".js", ".mjs", ".cjs", ".ts", ".rs", ".lua", ".swift",
    ".exe", ".dll", ".so", ".dylib", ".bin", ".bat", ".cmd", ".ps1", ".psm1",
    ".com", ".msi", ".jar", ".class", ".pyc", ".pyo", ".wasm", ".app", ".node",
})
BLOCKED_NAME_COMPONENTS = frozenset({
    "hooks", "hook", ".hooks", ".git", "node_modules", "__pycache__",
    "installer", "installers",
})
MAX_PER_FILE_BYTES = 512 * 1024          # per-file size cap
MAX_TOTAL_BYTES = 8 * 1024 * 1024        # total size cap across copied files


def install(source: str | Path, scope: str = "user",
            project_root: Path | None = None, name: str | None = None) -> Skill:
    """SAFE IMPORT: copy a skill directory (or a SKILL.md file) into scope.

    * source must be a directory containing SKILL.md, or a SKILL.md file;
    * copy ONLY allowlisted non-executable text files (SKILL.md, *.md, *.txt,
      *.json, *.yaml, *.yml, and referenced docs); NEVER copy executables
      (.py/.sh/.js/.mjs/.cjs/.ts/.rs/.lua/.swift), hooks, installers, or
      binary; nested non-executable resource dirs (references/templates/
      assets docs) are preserved;
    * reject ANY symlink source entry; reject hardlinks (st_nlink > 1);
    * per-file + total size caps;
    * staged atomic rename into the destination;
    * if the source is ECC (``source='ecc'``), the source allowlisted root is
      the pinned ECC submodule, and a sticky ``.keel-provenance.json`` is
      written (source='ecc', trusted=false, ...).  ECC is NOT auto-enabled.
    """
    src = Path(source)
    # reject symlink source root
    if src.is_symlink():
        raise SkillError(f"source is a symlink (rejected): {src}")
    try:
        src = src.resolve(strict=True)
    except Exception:
        raise SkillError(f"invalid source path: {source}")
    if src.is_symlink():
        raise SkillError(f"source is a symlink (rejected): {src}")

    if src.is_file():
        if src.name != "SKILL.md":
            raise SkillError(f"expected SKILL.md, got {src.name}")
        skill_md = src
        skill_dir_src = src.parent
    elif src.is_dir():
        if src.is_symlink():
            raise SkillError(f"source is a symlink (rejected): {src}")
        skill_md = src / "SKILL.md"
        if not skill_md.is_file():
            raise SkillError(f"no SKILL.md in {src}")
        skill_dir_src = src
    else:
        raise SkillError(f"source not found: {source}")

    # reject symlink / hardlinked SKILL.md; reject symlinked/hardlinked root
    if skill_md.is_symlink():
        raise SkillError(f"SKILL.md is a symlink (rejected): {skill_md}")
    _reject_hardlink(skill_md)
    if skill_dir_src.is_symlink():
        raise SkillError(f"source is a symlink (rejected): {skill_dir_src}")
    _reject_hardlink(skill_dir_src)

    real_src = skill_dir_src.resolve(strict=True)
    _reject_symlinked_tree(skill_dir_src)

    # ---- ECC source determination + allowlisted root ----
    is_ecc = _is_ecc_source(skill_md, skill_dir_src, real_src)
    if is_ecc:
        pinned = pinned_ecc_skills_root()
        if pinned is None or not _contained(real_src, pinned):
            raise SkillError(
                "ECC-source installs require the source to be inside the "
                "pinned ECC submodule (source allowlisted root)")

    # ---- read + parse SKILL.md (bounded) ----
    raw = _read_capped(skill_md, MAX_PER_FILE_BYTES)
    text = raw.decode("utf-8", errors="replace")
    fm, _ = skills_mod._parse_frontmatter(text)
    skill_name = name or str(fm.get("name", "")).strip().lower()
    if not skill_name:
        raise SkillError("skill name missing")
    _validate_skill_name(skill_name)

    # ---- destination + containment ----
    root = _target_root(scope, project_root)
    root.mkdir(parents=True, exist_ok=True)
    if root.is_symlink():
        raise SkillError(f"skill root is a symlink (escape rejected): {root}")
    dest = root / skill_name
    _assert_contained(dest, root, "destination")

    source_sha256 = _sha256_bytes(raw)

    # ---- safe import: collect allowlisted files ----
    collected = _collect_allowlisted(real_src)
    if "SKILL.md" not in {rel for rel, _ in collected}:
        raise SkillError("SKILL.md missing after filtering")

    # ---- stage + atomic rename ----
    staging = root / f".staging-{skill_name}-{uuid.uuid4().hex}"
    backup: Path | None = None
    try:
        # staged copy; symlinks=True (never dereference) + post-clean + caps.
        # (symlink/hardlink sources were already rejected above.)
        shutil.copytree(real_src, staging, symlinks=True,
                        ignore=_copy_ignore, dirs_exist_ok=True)
        _post_clean_staging(staging)

        if is_ecc:
            write_provenance(staging, {
                "source": PROVENANCE_SOURCE_ECC,
                "origin_id": f"ecc:{skill_name}",
                "source_revision": pinned_ecc_revision(),
                "sha256": source_sha256,
                "trusted": False,
                "imported_as": skill_name,
                "installed_at": _utc_now_iso(),
            })

        # validate the staged skill before swapping it in
        staged_skill = _load_file(staging / "SKILL.md", scope)
        errs = validate_skill(staged_skill)
        if errs:
            raise SkillError("; ".join(errs))

        # atomic swap: move old aside, rename staging in, then drop old
        if dest.exists() or dest.is_symlink():
            backup = root / f".backup-{skill_name}-{uuid.uuid4().hex}"
            os.rename(dest, backup)
        try:
            os.rename(staging, dest)
        except BaseException:
            if backup is not None and not dest.exists():
                os.rename(backup, dest)
                backup = None
            raise
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    finally:
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)

    skill = _load_file(dest / "SKILL.md", scope)
    errs = validate_skill(skill)
    if errs:
        shutil.rmtree(dest, ignore_errors=True)
        raise SkillError("; ".join(errs))
    # Native installs keep current behavior (enabled by default); record an
    # explicit enable ONLY if no explicit state exists yet.  ECC installs are
    # NEVER auto-enabled and never write a legacy name-only key.
    if skill.source != PROVENANCE_SOURCE_ECC:
        try:
            state = _state()
            k_name = _key(skill.name, skill.scope, skill.sha256)
            if skill.name not in state and k_name not in state:
                state[skill.name] = True
                _save_state(state)
        except Exception:
            pass
    return skill



def _reject_hardlink(path: Path) -> None:
    """Reject hardlinked source entries (st_nlink > 1)."""
    try:
        st = path.lstat()
    except OSError:
        return
    if st.st_nlink > 1:
        raise SkillError(f"hardlinked source entry rejected (st_nlink={st.st_nlink}): {path}")


def _reject_symlinked_tree(root: Path) -> None:
    """Reject ANY symlink source entry anywhere under root."""
    if root.is_symlink():
        raise SkillError(f"symlink source rejected: {root}")
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        for d in list(dirnames):
            p = base / d
            if p.is_symlink():
                raise SkillError(f"symlink source rejected: {p}")
        for f in filenames:
            p = base / f
            if p.is_symlink():
                raise SkillError(f"symlink source rejected: {p}")
            try:
                if p.lstat().st_nlink > 1:
                    raise SkillError(f"hardlinked source rejected: {p}")
            except OSError:
                pass


def _contained(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _is_ecc_source(skill_md: Path, skill_dir: Path, real_src: Path) -> bool:
    """A source is ECC if it is inside the pinned ECC submodule."""
    try:
        from .ecc import is_ecc_path
    except Exception:
        is_ecc_path = None
    if is_ecc_path is not None:
        try:
            if is_ecc_path(skill_md) or is_ecc_path(skill_dir):
                return True
        except Exception:
            pass
    if is_pinned_ecc_path(real_src):
        return True
    pinned = pinned_ecc_skills_root()
    if pinned is not None and _contained(real_src, pinned):
        return True
    pinned_root = pinned_ecc_root()
    if pinned_root is not None and _contained(real_src, pinned_root):
        return True
    return False


def _read_capped(path: Path, cap: int) -> bytes:
    """Read a file, rejecting it if it exceeds cap bytes; reject symlinks."""
    if path.is_symlink():
        raise SkillError(f"symlink source rejected: {path}")
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise SkillError(f"cannot stat {path}: {exc}") from None
    if size > cap:
        raise SkillError(f"per-file size cap exceeded ({size} > {cap}): {path}")
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise SkillError(f"cannot read {path}: {exc}") from None
    if len(data) > cap:
        raise SkillError(f"per-file size cap exceeded: {path}")
    return data


def _sha256_bytes(data: bytes) -> str:
    import hashlib

    return hashlib.sha256(data).hexdigest()


def _utc_now_iso() -> str:
    import datetime

    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_allowed_relpath(rel_posix: str, filename: str) -> bool:
    parts = [p.lower() for p in rel_posix.split("/")]
    # reject any blocked component (hooks, installers, vcs, caches, hidden)
    for part in parts[:-1]:
        if part in BLOCKED_NAME_COMPONENTS or part.startswith("."):
            return False
    low_name = filename.lower()
    if filename.startswith("."):
        return False
    if filename == PROVENANCE_FILENAME:
        return False  # written by us, never inherited from source
    suffix = ("." + low_name.rsplit(".", 1)[1]) if "." in low_name else ""
    stem = low_name.rsplit(".", 1)[0] if "." in low_name else low_name
    if suffix in BLOCKED_EXTENSIONS:
        return False
    if stem in BLOCKED_NAME_COMPONENTS or low_name in BLOCKED_NAME_COMPONENTS:
        return False
    if filename in ALWAYS_ALLOWED_FILES:
        return True
    if suffix in ALLOWED_TEXT_EXTENSIONS:
        return True
    return False


def _collect_allowlisted(root: Path) -> list[tuple[str, Path]]:
    """Walk root; return (rel_posix, abs_path) for allowlisted regular files.

    Symlinks already rejected.  Binary files are excluded (only allowlisted
    text extensions are copied).  Nested non-executable resource dirs are
    preserved.
    """
    out: list[tuple[str, Path]] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        # prune blocked / hidden / symlinked dirs
        dirnames[:] = sorted(
            d for d in dirnames
            if not (base / d).is_symlink()
            and d.lower() not in BLOCKED_NAME_COMPONENTS
            and not d.startswith(".")
        )
        rel_base = base.relative_to(root)
        for fname in sorted(filenames):
            fpath = base / fname
            if fpath.is_symlink():
                continue
            rel = (rel_base / fname).as_posix()
            if not _is_allowed_relpath(rel, fname):
                continue
            out.append((rel, fpath))
    return out




def _copy_ignore(directory, names):
    """shutil.copytree ignore: skip symlinks, blocked/hidden, provenance."""
    base = Path(directory)
    skip = set()
    for n in names:
        p = base / n
        if p.is_symlink():
            skip.add(n)
            continue
        if n in BLOCKED_NAME_COMPONENTS or n.startswith("."):
            skip.add(n)
            continue
        if n == PROVENANCE_FILENAME:
            skip.add(n)
            continue
        if p.is_dir():
            continue
        if not _is_allowed_relpath((base / n).name, n):
            # allowlisted-name check on the file itself
            if n not in ALWAYS_ALLOWED_FILES:
                skip.add(n)
    return skip


def _post_clean_staging(staging: Path) -> int:
    """Remove anything not allowlisted; enforce caps; reject symlink escape."""
    total = 0
    # collect then mutate
    for dirpath, dirnames, filenames in os.walk(staging, topdown=False, followlinks=False):
        base = Path(dirpath)
        for d in list(dirnames):
            p = base / d
            if p.is_symlink():
                raise SkillError(f"symlink in staged tree rejected: {p}")
        for fname in list(filenames):
            fpath = base / fname
            if fpath.is_symlink():
                raise SkillError(f"symlink in staged tree rejected: {fpath}")
            rel = fpath.relative_to(staging).as_posix()
            if fname == PROVENANCE_FILENAME:
                fpath.unlink(missing_ok=True)
                continue
            if not _is_allowed_relpath(rel, fname):
                fpath.unlink(missing_ok=True)
                continue
            _assert_contained(fpath, staging, "staged target")
            size = fpath.stat().st_size
            if size > MAX_PER_FILE_BYTES:
                raise SkillError(f"per-file size cap exceeded: {fpath}")
            total += size
            if total > MAX_TOTAL_BYTES:
                raise SkillError("total size cap exceeded")
    # remove now-empty blocked / hidden dirs
    for dirpath, dirnames, filenames in os.walk(staging, topdown=False, followlinks=False):
        base = Path(dirpath)
        for d in list(dirnames):
            p = base / d
            try:
                if p.is_dir() and not p.is_symlink() and not any(p.iterdir()):
                    p.rmdir()
            except OSError:
                pass
    return total

def remove(name: str, scope: str = "user", project_root: Path | None = None) -> bool:
    _validate_skill_name(name)
    root = _target_root(scope, project_root)
    target = (root / name).resolve()
    # Ensure target is contained within root
    try:
        target.relative_to(root.resolve())
    except ValueError:
        raise SkillError(f"path traversal detected: {name!r}")
    if not target.exists():
        return False
    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()
    return True


def update(name: str, source: str | Path, scope: str = "user",
          project_root: Path | None = None) -> Skill:
    return install(source, scope=scope, project_root=project_root, name=name)


def list_managed(project_root: Path | None = None) -> list[dict[str, Any]]:
    out = []
    seen: set[str] = set()
    for path, scope in default_roots(project_root):
        if not path.exists():
            continue
        for child in sorted(path.iterdir()):
            skill_md = child / "SKILL.md"
            if not skill_md.is_file():
                continue
            try:
                skill = _load_file(skill_md, scope)
            except SkillError as exc:
                if child.name in seen:
                    continue
                seen.add(child.name)
                out.append({"name": child.name, "scope": scope, "error": str(exc),
                            "enabled": is_enabled(child.name, project_root)})
                continue
            if skill.name in seen:
                continue
            seen.add(skill.name)
            out.append({
                "name": skill.name,
                "description": skill.description,
                "scope": scope,
                "source": skill.source,
                "path": str(skill.path),
                "sha256": skill.sha256,
                "trusted": skill.trusted,
                "injection_suspects": list(skill.injection_suspects),
                # pass project_root so project-scope skills resolve correctly
                "enabled": is_enabled(skill.name, project_root,
                                      digest=skill.sha256, scope=scope),
                "version": skill.frontmatter.get("version"),
            })
    return out
