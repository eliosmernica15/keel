# PyInstaller spec for the Keel sidecar — produces dist/keel-sidecar/keel.exe
# Run from the repo root:
#   python -m PyInstaller desktop-app/sidecar.spec --noconfirm
# Output -> dist/keel-sidecar/keel.exe (picked up by
# electron-builder.extraResources -> resourcesPath/keel/keel.exe)

import glob
from pathlib import Path

SPEC_DIR = Path(SPEC).parent
ROOT = SPEC_DIR.resolve().parent

hiddenimports = sorted(
    "keel." + Path(p).relative_to(ROOT / "src" / "keel").with_suffix("").as_posix().replace("/", ".")
    for p in glob.glob(str(ROOT / "src" / "keel" / "**" / "*.py"), recursive=True)
    if Path(p).name != "__init__.py"
)
hiddenimports += ["keel.__main__", "keel.webapp", "keel.cli.main"]

# Initialise the pinned ECC submodule before building the sidecar:
#   git submodule update --init --recursive
ECC_ROOT = ROOT / "vendor" / "ecc"

# FAIL CLOSED. A partial / uninitialised submodule must never produce a
# half-bundled sidecar. Require the pinned LICENSE plus every ECC category
# directory Keel packages. (matches keel.ecc.ASSET_CATEGORIES; see
# keel/src/keel/ecc.py and keel.vendor.ecc @ pinned revision)
ECC_REQUIRED_LICENSE = ECC_ROOT / "LICENSE"
ECC_REQUIRED_DIRS = (
    "agents", "skills", "commands", "rules", "hooks", "contexts",
    "workflows", "integrations", "plugins", "manifests", "mcp-configs",
)
_ecc_missing = []
if not ECC_REQUIRED_LICENSE.is_file():
    _ecc_missing.append("LICENSE")
for _name in ECC_REQUIRED_DIRS:
    if not (ECC_ROOT / _name).is_dir():
        _ecc_missing.append(_name)
if _ecc_missing:
    raise SystemExit(
        "ECC submodule is incomplete; failing closed. "
        "Run: git submodule update --init --recursive. "
        "Missing under keel/vendor/ecc: " + ", ".join(sorted(_ecc_missing))
    )

# Keel's own resources and selected ECC data-only catalogs ship inside the
# sidecar. Upstream hooks/workflows are packaged as reference files only.
datas = [
    (str(ROOT / "resources" / "default-skills"), "keel/resources/default-skills"),
    (str(ROOT / "resources" / "schema"), "keel/resources/schema"),
    (str(ROOT / "resources" / "catalog"), "keel/resources/catalog"),
    (str(ECC_ROOT / "LICENSE"), "keel/resources/ecc"),
    *[
        (str(ECC_ROOT / name), f"keel/resources/ecc/{name}")
        for name in (
            "skills", "agents", "commands", "rules", "hooks", "contexts",
            "workflows", "integrations", "plugins", "manifests", "mcp-configs",
        )
        if (ECC_ROOT / name).is_dir()
    ],
    # The bridge serves the canonical desktop UI and PWA shell from
    # <bundle>/desktop. Without these datas the packaged sidecar answers 404
    # for '/' and the Electron window has nothing to load.
    (str(ROOT / "desktop" / "ui"), "desktop/ui"),
    (str(ROOT / "desktop" / "manifest.webmanifest"), "desktop"),
    (str(ROOT / "desktop" / "sw.js"), "desktop"),
]

a = Analysis(
    [str(SPEC_DIR / "launcher.py")],
    pathex=[str(ROOT / "src")],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "pylint", "mypy", "ruff", "_distutils_hack", "setuptools", "pip",
              # Optional runtime-only modules: bundled dynamically would add
              # ~70 MB of native libraries to the sidecar. Keel degrades
              # gracefully when they are absent (QR rendering only).
              "cv2", "numpy"],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="keel",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,  # REQUIRED: the bridge prints URL+token to stderr for Electron to parse
    icon=str(SPEC_DIR / "build" / "icon.ico"),
)
