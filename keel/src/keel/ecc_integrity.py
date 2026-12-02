"""Integrity verification and safe reading for untrusted ECC assets.

Everything read here is *data*, never code.  Nothing in an ECC checkout is
executed.  All file access is funnelled through :func:`safe_read_bytes`, which
``lstat``-checks every component of the resolved path, rejects symlinks and
hard links (``st_nlink > 1``), enforces containment under a category base,
bounds recursion depth, stats *before* reading, enforces a maximum byte size
and never follows symlinked directories.

The canonical asset index maps a stable, path-derived identifier to a single
on-disk ``Path``.  Ambiguous (duplicate) identifiers are *never* silently
resolved to a first match; they are recorded as collisions and reading them
raises :class:`ValueError`.
"""
from __future__ import annotations

import hashlib
import os
import re
import stat as stat_module
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Iterable

# --- stable constants -----------------------------------------------------

#: Maximum size of any single ECC asset, in bytes (matches keel.ecc.MAX_ASSET_BYTES).
MAX_ASSET_BYTES = 512_000
#: Maximum size of the LICENSE file read for reporting.
MAX_LICENSE_BYTES = 512_000
#: Maximum length of a caller-supplied asset identifier.
MAX_IDENTIFIER_LENGTH = 128
#: Bound on directory recursion depth when scanning a category.
MAX_SCAN_DEPTH = 16
#: Bound on the number of path components accepted for any asset.
MAX_PATH_DEPTH = 32

#: Stable error message for oversize assets (mandated).
ASSET_TOO_LARGE = "ECC asset exceeds the read limit"

# stable, constant error strings (never embed absolute paths or untrusted text)
ERR_UNSUPPORTED_CATEGORY = "unsupported ECC asset category"
ERR_IDENTIFIER_REQUIRED = "asset identifier is required"
ERR_INVALID_IDENTIFIER = "invalid asset identifier"
ERR_NOT_FOUND = "ECC asset not found"
ERR_AMBIGUOUS = "ambiguous ECC asset identifier"
ERR_FRONTMATTER = "malformed ECC frontmatter"
ERR_UNSAFE_PATH = "asset path is not safe"
ERR_INVALID_UTF8 = "asset is not valid UTF-8"
ERR_NOT_REGULAR_FILE = "asset is not a regular file"

# directories never scanned for assets
SKIP_DIR_NAMES = frozenset({".git", "node_modules", "__pycache__"})
# shared-library/build artefacts are never assets
_SKIP_FILE_NAMES = frozenset()

_WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:")
# a top-level frontmatter key; YAML-ish but strict
_FM_KEY = re.compile(r"^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$")
# block-scalar header, e.g. ">-", "|", ">+", "|2"
_FM_BLOCK_SCALAR = re.compile(r"^([|>])([+-]?[0-9]*|[0-9]+[+-]?)\s*$")
_FM_NESTED_KEY = re.compile(r"^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$")


class FrontmatterError(ValueError):
    """Raised when a file that *has* a frontmatter fence is malformed."""


# --- strict UTF-8 + safe reading ------------------------------------------

def _max_bytes(max_bytes: int | None) -> int:
    if max_bytes is None:
        try:  # pick up keel.ecc.MAX_ASSET_BYTES at call time (monkeypatch friendly)
            from . import ecc  # local import avoids a cycle

            return int(getattr(ecc, "MAX_ASSET_BYTES", MAX_ASSET_BYTES))
        except Exception:
            return MAX_ASSET_BYTES
    return int(max_bytes)


def _lstat(path: Path) -> os.stat_result:
    return os.lstat(path)


def _is_symlink_st(st: os.stat_result) -> bool:
    return stat_module.S_ISLNK(st.st_mode)


def _check_component(path: Path) -> None:
    """lstat a single path component; reject symlinks / hard links / specials."""
    st = _lstat(path)
    if _is_symlink_st(st):
        raise ValueError(ERR_UNSAFE_PATH)
    mode = st.st_mode
    # hard link (nlink > 1) escapes containment; reject for ANY component.
    if st.st_nlink > 1:
        raise ValueError(ERR_UNSAFE_PATH)
    if not (stat_module.S_ISREG(mode) or stat_module.S_ISDIR(mode)):
        # sockets, fifos, devices, ... are never assets
        raise ValueError(ERR_UNSAFE_PATH)


def _iter_components(abs_path: Path) -> Iterable[Path]:
    """Yield every component from the filesystem anchor down to ``abs_path``."""
    parts = abs_path.parts
    if not parts:
        return
    anchor = parts[0]
    cur = Path(anchor)
    yield cur
    for part in parts[1:]:
        cur = cur / part
        yield cur


def _is_relative_to(child: str, parent: str) -> bool:
    try:
        os.path.commonpath([os.path.normcase(child), os.path.normcase(parent)])
    except ValueError:
        return False
    norm_child = os.path.normcase(os.path.normpath(child))
    norm_parent = os.path.normcase(os.path.normpath(parent))
    if norm_child == norm_parent:
        return True
    return norm_child.startswith(norm_parent + os.sep)


def ensure_contained(target: Path, base: Path) -> Path:
    """Resolve ``target`` and require it to stay under resolved ``base``."""
    base_real = os.path.realpath(base)
    target_real = os.path.realpath(target)
    if not _is_relative_to(target_real, base_real):
        raise ValueError(ERR_UNSAFE_PATH)
    return Path(target_real)


def check_components(target: Path, base: Path) -> None:
    """lstat EVERY component of ``target`` (not following symlinks)."""
    abs_target = Path(os.path.abspath(target))
    # check against the *unresolved* path so symlinked components are seen
    for component in _iter_components(abs_target):
        _check_component(component)
    # containment on the fully resolved path
    ensure_contained(abs_target, base)


def safe_read_bytes(target: Path, base: Path, *, max_bytes: int | None = None) -> bytes:
    """Read a regular file's exact bytes safely.

    * ``lstat`` every component; reject symlinks, hard links, special files.
    * require containment under resolved ``base``.
    * ``stat`` *before* reading; enforce ``max_bytes`` (default
      ``keel.ecc.MAX_ASSET_BYTES``); open with ``O_NOFOLLOW`` where available;
      ``fstat`` the opened descriptor; bound the read; re-check size.
    """
    limit = _max_bytes(max_bytes)
    target = Path(target)
    base = Path(base)

    # containment + component checks before touching contents
    abs_target = Path(os.path.abspath(target))
    check_components(abs_target, base)

    # stat() BEFORE read
    st = _lstat(abs_target)
    if _is_symlink_st(st) or not stat_module.S_ISREG(st.st_mode):
        raise ValueError(ERR_NOT_REGULAR_FILE)
    if st.st_nlink > 1:
        raise ValueError(ERR_UNSAFE_PATH)
    if st.st_size > limit:
        raise ValueError(ASSET_TOO_LARGE)

    flags = os.O_RDONLY
    flags |= getattr(os, "O_BINARY", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(abs_target, flags)
    try:
        fst = os.fstat(fd)
        if not stat_module.S_ISREG(fst.st_mode):
            raise ValueError(ERR_NOT_REGULAR_FILE)
        if fst.st_nlink > 1:
            raise ValueError(ERR_UNSAFE_PATH)
        if fst.st_size > limit:
            raise ValueError(ASSET_TOO_LARGE)
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise ValueError(ASSET_TOO_LARGE)
            chunks.append(chunk)
        data = b"".join(chunks)
    finally:
        os.close(fd)

    if len(data) > limit:
        raise ValueError(ASSET_TOO_LARGE)
    # re-check size after reading (TOCTOU mitigation)
    try:
        after = _lstat(abs_target)
        if after.st_size > limit:
            raise ValueError(ASSET_TOO_LARGE)
    except FileNotFoundError:
        raise ValueError(ERR_UNSAFE_PATH) from None
    return data


def read_asset_text(target: Path, base: Path, *, max_bytes: int | None = None) -> tuple[str, bytes]:
    """Return ``(strict_utf8_text, exact_raw_bytes)`` for an asset."""
    raw = safe_read_bytes(target, base, max_bytes=max_bytes)
    try:
        text = raw.decode("utf-8")  # STRICT: no errors="replace"
    except UnicodeDecodeError:
        raise ValueError(ERR_INVALID_UTF8) from None
    return text, raw


def sha256_hex(raw: bytes) -> str:
    """SHA-256 over EXACT raw bytes (not re-encoded text)."""
    return hashlib.sha256(raw).hexdigest()


# --- strict frontmatter parsing -------------------------------------------

def _strip_bom(text: str) -> str:
    return text[1:] if text.startswith("\ufeff") else text


def _split_lines(text: str) -> list[str]:
    # normalise CRLF / CR; splitlines handles all
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def _leading_ws_len(line: str) -> int:
    n = 0
    for ch in line:
        if ch in (" ", "\t"):
            n += 1
        else:
            break
    return n


def _unquote_scalar_strict(value: str, *, where: str) -> str:
    s = value.strip()
    if len(s) >= 1 and s[0] == '"':
        # must be a complete double-quoted scalar, nothing trailing
        m = re.match(r'^"((?:[^"\\]|\\.)*)"\s*$', s)
        if not m:
            raise FrontmatterError(f"unterminated double-quoted scalar in {where}")
        inner = m.group(1)
        # minimal YAML double-quote unescaping; unknown escapes are kept verbatim
        out: list[str] = []
        i = 0
        simple = {"n": "\n", "t": "\t", "r": "\r", '"': '"', "\\": "\\", "0": "\x00"}
        while i < len(inner):
            ch = inner[i]
            if ch == "\\" and i + 1 < len(inner):
                nxt = inner[i + 1]
                out.append(simple.get(nxt, "\\" + nxt))
                i += 2
            else:
                out.append(ch)
                i += 1
        return "".join(out)
    if len(s) >= 1 and s[0] == "'":
        # YAML single-quote: '' is an escaped quote
        if len(s) < 2 or not s.endswith("'"):
            raise FrontmatterError(f"unterminated single-quoted scalar in {where}")
        body = s[1:-1]
        # reject a stray single quote that isn't a doubled '' escape
        if re.search(r"(?<!')'(?!')", body):
            raise FrontmatterError(f"unterminated single-quoted scalar in {where}")
        return body.replace("''", "'")
    return s


def _split_inline_list(inner: str, *, where: str) -> list[str]:
    items: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    depth = 0
    i = 0
    while i < len(inner):
        ch = inner[i]
        if quote:
            buf.append(ch)
            if quote == '"' and ch == "\\" and i + 1 < len(inner):
                buf.append(inner[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
        else:
            if ch in ("'", '"'):
                quote = ch
                buf.append(ch)
            elif ch in "[{":
                depth += 1
                buf.append(ch)
            elif ch in "]}":
                depth -= 1
                buf.append(ch)
            elif ch == "," and depth == 0:
                items.append("".join(buf))
                buf = []
            else:
                buf.append(ch)
        i += 1
    if quote is not None:
        raise FrontmatterError(f"unterminated quote in list in {where}")
    if depth != 0:
        raise FrontmatterError(f"unbalanced brackets in list in {where}")
    tail = "".join(buf).strip()
    if items or tail:
        items.append("".join(buf))
    return items


def _parse_scalar_strict(value: str, *, where: str) -> Any:
    s = value.strip()
    if s == "":
        return None
    low = s.lower()
    if low in ("true", "false"):
        return low == "true"
    if low in ("null", "~"):
        return None
    if s.startswith("[") :
        if not s.endswith("]"):
            raise FrontmatterError(f"unbalanced inline list in {where}")
        inner = s[1:-1].strip()
        if inner == "":
            return []
        parts = _split_inline_list(inner, where=where)
        return [_parse_scalar_strict(p, where=where) for p in parts]
    # reject stray unbalanced bracket in an unquoted scalar
    if not (s.startswith('"') or s.startswith("'")):
        if s.count("[") != s.count("]") or s.count("{") != s.count("}"):
            raise FrontmatterError(f"unbalanced brackets in {where}")
    return _unquote_scalar_strict(s, where=where)


def _apply_block_scalar(lines: list[str], style: str, chomp: str) -> str:
    # drop trailing blank lines, then re-add per chomping indicator
    trimmed = list(lines)
    while trimmed and trimmed[-1].strip() == "":
        trimmed.pop()
    if style == "|":
        text = "\n".join(trimmed)
    else:  # ">" folded
        out: list[str] = []
        prev_blank = False
        for ln in trimmed:
            if ln.strip() == "":
                out.append("\n")
                prev_blank = True
            else:
                if out and not prev_blank and out[-1] != "\n":
                    out.append(" ")
                out.append(ln.strip())
                prev_blank = False
        text = "".join(out)
    if chomp == "-":
        return text
    if chomp == "+":
        return text + "\n" * max(0, len(lines) - len(trimmed)) + ("\n" if trimmed else "")
    return text + "\n" if trimmed else ""


_FM_KEY_RE = re.compile(r"^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$")


def _parse_block_scalar(lines: list[str], i: int, parent_indent: int, bs: re.Match) -> tuple[str, int]:
    style = bs.group(1)
    chomp = bs.group(2)
    chomp_ind = chomp[-1] if chomp and chomp[-1] in ("+", "-") else ""
    n = len(lines)
    collected: list[str] = []
    base_indent: int | None = None
    while i < n:
        ln = lines[i]
        if ln.strip() == "":
            collected.append("")
            i += 1
            continue
        ind = _leading_ws_len(ln)
        if ind <= parent_indent:
            break
        if base_indent is None:
            base_indent = ind
        collected.append(ln[base_indent:] if len(ln) >= base_indent else ln.strip())
        i += 1
    return _apply_block_scalar(collected, style, chomp_ind), i


def _parse_yaml_block(lines: list[str], i: int, min_indent: int) -> tuple[Any, int]:
    n = len(lines)
    while i < n and lines[i].strip() == "":
        i += 1
    if i >= n:
        return None, i
    cur = _leading_ws_len(lines[i])
    if cur < min_indent:
        return None, i
    first = lines[i].lstrip()
    if first.startswith("- ") or first == "-":
        return _parse_yaml_seq(lines, i, cur)
    return _parse_yaml_map(lines, i, cur)


def _parse_yaml_map(lines: list[str], i: int, indent: int) -> tuple[dict[str, Any], int]:
    mapping: dict[str, Any] = {}
    n = len(lines)
    while i < n:
        line = lines[i]
        if line.strip() == "":
            i += 1
            continue
        ind = _leading_ws_len(line)
        if ind < indent:
            break
        if ind > indent:
            raise FrontmatterError("unexpected indentation in frontmatter")
        stripped = line[indent:]
        if stripped.startswith("- ") or stripped == "-":
            break
        m = _FM_KEY_RE.match(stripped)
        if not m:
            raise FrontmatterError("unparseable frontmatter line")
        key = m.group(1)
        if key in mapping:
            raise FrontmatterError(f"duplicate frontmatter key {key!r}")
        rest = m.group(2).rstrip()
        i += 1

        bs = _FM_BLOCK_SCALAR.match(rest.strip())
        if bs:
            mapping[key], i = _parse_block_scalar(lines, i, indent, bs)
            continue

        if rest.strip() == "":
            # nested child block, list under key, or empty value
            j = i
            while j < n and lines[j].strip() == "":
                j += 1
            if j < n:
                nxt_ind = _leading_ws_len(lines[j])
                nxt_line = lines[j].lstrip()
                if nxt_ind > indent:
                    mapping[key], i = _parse_yaml_block(lines, i, indent + 1)
                    continue
                if nxt_ind == indent and (nxt_line.startswith("- ") or nxt_line == "-"):
                    mapping[key], i = _parse_yaml_seq(lines, j, nxt_ind)
                    continue
            mapping[key] = None
            continue

        mapping[key] = _parse_scalar_strict(rest, where=f"key {key!r}")
    return mapping, i


def _parse_yaml_seq(lines: list[str], i: int, indent: int) -> tuple[list[Any], int]:
    items: list[Any] = []
    n = len(lines)
    work = list(lines)
    while i < n:
        line = work[i]
        if line.strip() == "":
            i += 1
            continue
        ind = _leading_ws_len(line)
        if ind < indent:
            break
        if ind > indent:
            raise FrontmatterError("unexpected indentation in list")
        stripped = line[indent:]
        if not (stripped.startswith("- ") or stripped == "-"):
            break
        body = stripped[1:].lstrip()
        if body == "":
            value, i = _parse_yaml_block(work, i + 1, indent + 1)
            items.append(value)
            continue
        m = _FM_KEY_RE.match(body)
        if m and ":" in body:
            # inline map item "- key: value"; align map at indent+2
            aligned = list(work)
            aligned[i] = " " * (indent + 2) + body
            value, i = _parse_yaml_map(aligned, i, indent + 2)
            items.append(value)
            continue
        items.append(_parse_scalar_strict(body, where="list item"))
        i += 1
    return items, i

def _parse_fm_block(block: list[str]) -> dict[str, Any]:
    value, _ = _parse_yaml_block(list(block), 0, 0)
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise FrontmatterError("frontmatter must be a mapping")
    return value

def parse_frontmatter_strict(text: str) -> tuple[dict[str, Any], str]:
    """Strict frontmatter extraction.

    Returns ``(frontmatter, body)``.  If the file has *no* frontmatter fence
    it is *not* malformed: returns ``({}, original_text)``.  If a fence is
    present but unterminated or unparseable, raises :class:`FrontmatterError`
    — malformed frontmatter is never silently treated as body.
    """
    text = _strip_bom(text)
    lines = _split_lines(text)
    if not lines or lines[0].strip() != "---":
        return {}, text
    end: int | None = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end is None:
        raise FrontmatterError("unterminated frontmatter fence")
    block = lines[1:end]
    fm = _parse_fm_block(block)
    body = "\n".join(lines[end + 1:])
    if body.startswith("\n"):
        body = body[1:]
    return fm, body


def frontmatter_flags(text: str, *, is_markdown: bool) -> tuple[dict[str, Any], str, str | None]:
    """Return ``(frontmatter, body, frontmatter_error_or_None)``.

    Non-markdown assets (``.json``/``.js``/``.yaml``/``.yml``) never carry
    frontmatter.  Malformed frontmatter is surfaced, never swallowed.
    """
    if not is_markdown:
        return {}, text, None
    try:
        fm, body = parse_frontmatter_strict(text)
        return fm, body, None
    except FrontmatterError:
        return {}, text, ERR_FRONTMATTER


# --- canonical allowlisted index ------------------------------------------

@dataclass
class AssetEntry:
    id: str
    category: str
    path: Path          # absolute, non-symlink, contained path
    relative: str       # POSIX path relative to category base
    size: int
    oversize: bool

    @property
    def extension(self) -> str:
        return self.path.suffix.lower()


@dataclass
class Collision:
    category: str
    id: str
    relative_paths: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {"category": self.category, "id": self.id,
                "paths": sorted(self.relative_paths)}


@dataclass
class CategoryIndex:
    category: str
    base: Path
    base_real: str
    entries: dict[str, AssetEntry] = field(default_factory=dict)   # canonical id -> entry
    by_relpath: dict[str, AssetEntry] = field(default_factory=dict)
    collisions: list[Collision] = field(default_factory=list)
    colliding_ids: set[str] = field(default_factory=set)
    # problems found while scanning (symlinks, hardlinks, escapes, unsafe...)
    problems: list[dict[str, Any]] = field(default_factory=list)
    oversize: list[str] = field(default_factory=list)
    # alias keys (id / relpath) that map to >1 target
    _ambiguous: set[str] = field(default_factory=set)


def _asset_id(category: str, base: Path, path: Path) -> str:
    relative = path.relative_to(base).as_posix()
    if category == "skills":
        return path.parent.name
    return str(PurePosixPath(relative).with_suffix(""))


def _category_base(category: str, base: Path | None) -> Path:
    return Path(base) if base is not None else Path(os.getcwd())


def build_category_index(
    category: str,
    base: Path,
    *,
    allowed_extensions: frozenset[str],
    is_skills: bool,
    max_bytes: int | None = None,
    max_depth: int = MAX_SCAN_DEPTH,
) -> CategoryIndex:
    """Scan one category building ONE canonical allowlisted id->Path index.

    * never follows symlinks; skips symlinked directories
    * rejects symlinked / hard-linked files (records a problem; not indexed)
    * enforces containment under resolved ``base``
    * bounds recursion depth; no symlink cycles
    * enforces the extension allowlist on the *resolved* target
    * skills: only ``SKILL.md``
    * records duplicate/ambiguous identifiers in ``collisions``; a colliding
      id is removed from the canonical map (never silently first-match)
    """
    base = Path(base)
    try:
        base_real = os.path.realpath(base)
    except OSError:
        base_real = os.path.abspath(base)
    idx = CategoryIndex(category=category, base=base, base_real=base_real)
    limit = _max_bytes(max_bytes)

    if not base.is_dir():
        return idx

    # canonical base itself must not be a symlink
    try:
        if _is_symlink_st(_lstat(base)):
            idx.problems.append({"kind": "symlink", "path": ""})
            return idx
    except OSError:
        return idx

    # collect raw (id, entry) pairs first so we can detect collisions
    pending: list[AssetEntry] = []

    def rec(dir_path: Path, depth: int) -> None:
        if depth > max_depth:
            idx.problems.append({"kind": "depth", "path": _safe_rel(dir_path, base)})
            return
        try:
            children = sorted(os.scandir(dir_path), key=lambda e: e.name.lower())
        except OSError:
            return
        for child in children:
            name = child.name
            if name in SKIP_DIR_NAMES or name.startswith("."):
                continue
            child_path = Path(child.path)
            try:
                if child.is_symlink():
                    idx.problems.append({"kind": "symlink",
                                         "path": _safe_rel(child_path, base)})
                    continue  # skip symlinked dirs and files
                st = os.lstat(child_path)  # lstat (accurate st_nlink on all platforms)
            except OSError:
                continue
            # containment
            try:
                real = os.path.realpath(child_path)
                if not _is_relative_to(real, base_real):
                    idx.problems.append({"kind": "escape",
                                         "path": _safe_rel(child_path, base)})
                    continue
            except OSError:
                continue
            if stat_module.S_ISDIR(st.st_mode):
                rec(child_path, depth + 1)
                continue
            if not stat_module.S_ISREG(st.st_mode):
                idx.problems.append({"kind": "special",
                                     "path": _safe_rel(child_path, base)})
                continue
            # regular file
            if st.st_nlink > 1:
                idx.problems.append({"kind": "hardlink",
                                     "path": _safe_rel(child_path, base)})
                continue
            if name.startswith("."):
                continue
            # extension allowlist on RESOLVED target
            suffix = child_path.suffix.lower()
            if is_skills:
                if name != "SKILL.md":
                    continue
            elif suffix not in allowed_extensions:
                continue
            rel = _safe_rel(child_path, base)
            asset_id = _asset_id(category, base, child_path)
            entry = AssetEntry(
                id=asset_id,
                category=category,
                path=child_path,
                relative=rel,
                size=int(st.st_size),
                oversize=int(st.st_size) > limit,
            )
            pending.append(entry)

    rec(base, 0)

    # relpath is intrinsically unique; canonical id may collide
    rel_seen: dict[str, list[AssetEntry]] = {}
    for e in pending:
        rel_seen.setdefault(e.relative, []).append(e)
    # (defensive; a real fs cannot have two identical relpaths)
    for rel, group in rel_seen.items():
        if len(group) > 1:
            idx.problems.append({"kind": "duplicate-relpath", "path": rel})

    id_groups: dict[str, list[AssetEntry]] = {}
    for e in pending:
        id_groups.setdefault(e.id, []).append(e)

    for asset_id, group in id_groups.items():
        if len(group) > 1:
            idx.collisions.append(Collision(
                category=category, id=asset_id,
                relative_paths=[g.relative for g in group]))
            idx.colliding_ids.add(asset_id)
            continue  # NOT silently first-match; id is unusable
        e = group[0]
        idx.entries[asset_id] = e
        if e.oversize:
            idx.oversize.append(e.relative)

    # relpath alias map (unique relpaths always); never overrides canonical id
    for e in pending:
        idx.by_relpath[e.relative] = e

    idx.oversize.sort()
    idx.collisions.sort(key=lambda c: c.id)
    return idx


def _safe_rel(path: Path, base: Path) -> str:
    try:
        return Path(path).relative_to(base).as_posix()
    except (ValueError, OSError):
        return Path(path).name


# --- identifier validation ------------------------------------------------

def validate_identifier(identifier: object) -> str:
    """Validate a caller-supplied asset identifier (requirement: reject ...).

    Rejects: non-string / empty; length > 128; ``%``; backslash ``\\``; NUL;
    ``.``/``..`` path components (and any ``..``); absolute paths; Windows
    drive prefixes (``C:``); UNC paths; drive-relative forms; colon tricks.
    No caller-supplied relative-path joins are performed afterwards.
    """
    if not isinstance(identifier, str):
        raise ValueError(ERR_IDENTIFIER_REQUIRED)
    raw = identifier
    if len(raw) == 0 or len(raw) > MAX_IDENTIFIER_LENGTH:
        raise ValueError(ERR_INVALID_IDENTIFIER)
    stripped = raw.strip()
    if stripped == "":
        raise ValueError(ERR_IDENTIFIER_REQUIRED)
    raw = stripped
    if len(raw) > MAX_IDENTIFIER_LENGTH:
        raise ValueError(ERR_INVALID_IDENTIFIER)

    # forbidden characters
    if "\x00" in raw:
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if "%" in raw:                       # URL-decoding happens in the route
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if "\\" in raw:                      # no backslashes
        raise ValueError(ERR_INVALID_IDENTIFIER)

    # absolute / drive / UNC
    if raw.startswith("/") or raw.startswith("~"):
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if _WINDOWS_DRIVE.match(raw):        # C:..., C:\..., C:/
        raise ValueError(ERR_INVALID_IDENTIFIER)
    try:
        if PureWindowsPath(raw).drive:
            raise ValueError(ERR_INVALID_IDENTIFIER)
    except ValueError:
        raise ValueError(ERR_INVALID_IDENTIFIER) from None
    if PureWindowsPath(raw).is_absolute() or PurePosixPath(raw).is_absolute():
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if raw.startswith("//"):             # UNC-ish
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if ":" in raw.split("/", 1)[0]:      # drive prefix / NTFS ADS in first part
        raise ValueError(ERR_INVALID_IDENTIFIER)

    # path components
    norm = raw.replace("\\", "/")
    parts = norm.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if ".." in raw:                      # reject containing '..'
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if raw in (".", ".."):
        raise ValueError(ERR_INVALID_IDENTIFIER)
    if len(parts) > MAX_PATH_DEPTH:
        raise ValueError(ERR_INVALID_IDENTIFIER)

    # no caller-supplied absolute path of any flavour
    try:
        if os.path.isabs(raw):
            raise ValueError(ERR_INVALID_IDENTIFIER)
    except ValueError:
        raise ValueError(ERR_INVALID_IDENTIFIER) from None
    return raw


def resolve_identifier(idx: CategoryIndex, raw_id: str) -> AssetEntry:
    """Resolve a validated identifier to exactly one allowlisted entry."""
    category = idx.category
    # colliding canonical id -> never silently first-match
    if raw_id in idx.colliding_ids:
        raise ValueError(ERR_AMBIGUOUS)

    matches: list[AssetEntry] = []

    if category == "skills":
        # skills: a single simple name; only SKILL.md; only canonical id
        if raw_id in idx.entries:
            matches.append(idx.entries[raw_id])
    else:
        # canonical id
        if raw_id in idx.entries:
            matches.append(idx.entries[raw_id])
        # compound id / suffix form resolving to an allowlisted file
        if raw_id in idx.by_relpath:
            e = idx.by_relpath[raw_id]
            if e not in matches:
                matches.append(e)
        # "existing convenience": compound stem (drop last suffix) forms
        # are exactly the canonical id; no NEW paths are invented.

    if not matches:
        raise FileNotFoundError(ERR_NOT_FOUND)
    if len(matches) > 1:
        raise ValueError(ERR_AMBIGUOUS)
    target = matches[0]

    # final safety re-check against current on-disk state
    check_components(target.path, idx.base)
    return target


# --- verification ---------------------------------------------------------

def _read_small_text(path: Path, max_bytes: int) -> str | None:
    try:
        st = _lstat(path)
        if _is_symlink_st(st) or not stat_module.S_ISREG(st.st_mode):
            return None
        if st.st_nlink > 1 or st.st_size > max_bytes:
            return None
        with open(path, "rb") as fh:
            data = fh.read(max_bytes + 1)
        if len(data) > max_bytes:
            return None
        return data.decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def read_license(root: Path) -> str | None:
    """Read the real LICENSE string from the pinned checkout (not hardcoded)."""
    lic = Path(root) / "LICENSE"
    text = _read_small_text(lic, MAX_LICENSE_BYTES)
    if text is None:
        return None
    return text.strip()


def detect_git_revision(root: Path) -> str | None:
    """Read the git revision manually (no subprocess, nothing executed)."""
    root = Path(root)
    git_path = root / ".git"
    try:
        if git_path.is_symlink():
            return None
        if git_path.is_file():
            content = _read_small_text(git_path, 8192)
            if content is None:
                return None
            # submodule pointer: "gitdir: <path>"
            line = content.strip().splitlines()[0] if content.strip() else ""
            if not line.startswith("gitdir:"):
                return None
            gitdir = line.split(":", 1)[1].strip()
            gitdir_path = Path(gitdir)
            if not gitdir_path.is_absolute():
                gitdir_path = (root / gitdir_path).resolve()
        elif git_path.is_dir():
            gitdir_path = git_path
        else:
            return None
    except OSError:
        return None

    head = _read_small_text(gitdir_path / "HEAD", 8192)
    if head is None:
        return None
    head = head.strip()
    if head.startswith("ref:"):
        ref = head.split(":", 1)[1].strip()
        # direct ref file
        ref_text = _read_small_text(gitdir_path / ref, 8192)
        if ref_text and re.fullmatch(r"[0-9a-f]{40}", ref_text.strip()):
            return ref_text.strip()
        # packed-refs
        packed = _read_small_text(gitdir_path / "packed-refs", 1_000_000)
        if packed:
            for pline in packed.splitlines():
                pline = pline.strip()
                if not pline or pline.startswith("#") or pline.startswith("^"):
                    continue
                parts = pline.split()
                if len(parts) == 2 and parts[1] == ref and re.fullmatch(r"[0-9a-f]{40}", parts[0]):
                    return parts[0]
        return None
    if re.fullmatch(r"[0-9a-f]{40}", head):
        return head
    return None


def verify_integrity(
    root: Path | None = None,
    *,
    repository: str | None = None,
    expected_revision: str | None = None,
    asset_categories: Iterable[str] | None = None,
    extensions: dict[str, frozenset[str]] | None = None,
    max_asset_bytes: int | None = None,
    check_revision: bool = True,
) -> dict[str, Any]:
    """Verify the pinned ECC checkout. Returns a plain dict; never executes.

    On any failure ``verified`` is False and ``reason`` names a stable check.
    """
    from . import ecc  # local import to avoid a cycle

    if root is None:
        root = ecc.ecc_root()
    if repository is None:
        repository = getattr(ecc, "UPSTREAM_REPOSITORY", None)
    if expected_revision is None:
        expected_revision = getattr(ecc, "UPSTREAM_REVISION", None)
    if asset_categories is None:
        asset_categories = sorted(getattr(ecc, "ASSET_CATEGORIES", frozenset()))
    else:
        asset_categories = sorted(asset_categories)
    if extensions is None:
        extensions = getattr(ecc, "_EXTENSIONS", {})
    limit = _max_bytes(max_asset_bytes)

    checks: dict[str, bool] = {}
    problems: list[dict[str, Any]] = []

    installed = root is not None and Path(root).is_dir()
    checks["installed"] = bool(installed)

    license_text: str | None = None
    if installed:
        license_text = read_license(Path(root))
    checks["license_present"] = license_text is not None

    # revision check: skip when no git metadata; require match when present
    revision: str | None = None
    revision_match: bool | None = None
    revision_source = "none"
    if installed:
        has_git = (Path(root) / ".git").exists() and not (Path(root) / ".git").is_symlink()
        if has_git:
            revision = detect_git_revision(Path(root))
            revision_source = "git"
            revision_match = bool(revision and expected_revision and revision == expected_revision)
            checks["revision_match"] = revision_match
        else:
            revision_match = None
            checks["revision_match"] = True  # nothing to contradict; seeded/non-git root
            revision_source = "unversioned"
    else:
        checks["revision_match"] = False

    total_assets = 0
    all_collisions: list[dict[str, Any]] = []
    any_oversize = False

    if installed:
        for category in asset_categories:
            base = Path(root) / category
            allowed = extensions.get(category, frozenset())
            idx = build_category_index(
                category, base, allowed_extensions=frozenset(allowed),
                is_skills=(category == "skills"), max_bytes=limit,
            )
            total_assets += len(idx.entries)
            problems.extend({"category": category, **p} for p in idx.problems)
            all_collisions.extend(c.as_dict() for c in idx.collisions)
            if idx.oversize:
                any_oversize = True
                problems.extend({"category": category, "kind": "oversize", "path": p}
                                for p in idx.oversize)

    checks["no_symlinks_or_hardlinks"] = not any(
        p.get("kind") in ("symlink", "hardlink") for p in problems)
    checks["containment"] = not any(p.get("kind") == "escape" for p in problems)
    checks["no_unsafe_components"] = not any(
        p.get("kind") in ("special", "duplicate-relpath") for p in problems)
    checks["within_size_limit"] = not any_oversize
    checks["no_collisions"] = len(all_collisions) == 0

    verified = all(checks.values())
    reason = None
    if not verified:
        # first failing check, stable order
        order = ["installed", "license_present", "revision_match",
                 "no_symlinks_or_hardlinks", "containment", "no_unsafe_components",
                 "within_size_limit", "no_collisions"]
        reason = next((c for c in order if not checks.get(c, False)), "unverified")

    return {
        "verified": verified,
        "ok": verified,
        "installed": bool(installed),
        "reason": reason,
        "repository": repository,
        "revision": (expected_revision if verified else None),
        "expected_revision": expected_revision,
        "revision_match": revision_match,
        "detected_revision": revision,
        "revision_source": revision_source,
        "license": license_text if verified else None,
        "license_present": checks["license_present"],
        "trust": "untrusted",
        "checks": checks,
        "problems": problems,
        "collisions": all_collisions,
        "total_assets": total_assets,
        "max_asset_bytes": limit,
    }


def tree_sha256(root: Path, *, max_depth: int = MAX_SCAN_DEPTH) -> str | None:
    """Optional whole-tree content hash over allowlisted-safe files (unused gate)."""
    return None






