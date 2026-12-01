# macOS Build Guide for Keel Desktop

This guide covers building, signing, testing, and distributing Keel Desktop on macOS for both Apple Silicon (arm64) and Intel (x64) architectures.

## Prerequisites

- macOS 13+ (Ventura or later)
- Xcode Command Line Tools: `xcode-select --install`
- Node.js 22+ (install via `brew install node@22`)
- Python 3.11+ (install via `brew install python@3.11`)
- Git

## Quick Start

```bash
# Clone the repository
git clone https://github.com/eliosmernica15/keel.git
cd keel

# Install Python dependencies
cd keel
pip install --require-hashes -r requirements.lock.txt
pip install --no-deps --no-build-isolation -e .

# Install Node.js dependencies
cd ../desktop-app
npm ci --no-audit --no-fund

# Build fleet-next renderer
cd ../fleet-next
npm ci --no-audit --no-fund
npm run build:standalone
npm run verify:standalone

# Build macOS artifacts (from keel directory)
cd ../keel
python desktop-app/scripts/generate_assets.py
python -m keel.release build --platform macos --out release
```

## Build Artifacts

The build produces the following artifacts in `dist/`:

| Artifact | Architecture | Format | Primary |
|----------|-------------|--------|---------|
| `Keel-{version}-macos-arm64.pkg` | arm64 | Native installer | Yes |
| `Keel-{version}-macos-x64.pkg` | x64 | Native installer | No (alternative) |
| `Keel-{version}-macos-arm64.dmg` | arm64 | Disk image | No (alternative) |
| `Keel-{version}-macos-x64.dmg` | x64 | Disk image | No (alternative) |
| `Keel-{version}-macos-arm64.zip` | arm64 | Zip archive | No (alternative) |
| `Keel-{version}-macos-x64.zip` | x64 | Zip archive | No (alternative) |

## Ad-Hoc Signing and First-Run Experience

### What is Ad-Hoc Signing?

Ad-hoc signing is a lightweight code signing method that:
- Does not require an Apple Developer Program membership
- Creates a valid code signature that identifies the app
- Does not provide trust from Apple's perspective
- Causes Gatekeeper to block first launch on both architectures

### First-Run Instructions for Users

When users download an ad-hoc signed Keel build, they must:

**Option 1: Right-click Open (Recommended)**
1. Download the `.dmg`, `.pkg`, or `.zip` file
2. Open/install the app
3. Navigate to `/Applications/Keel.app`
4. Right-click (or Control-click) on `Keel.app`
5. Select "Open" from the context menu
6. Click "Open" in the dialog that appears

**Option 2: Remove Quarantine Attribute (Terminal)**
```bash
# For PKG/DMG installed apps
xattr -d com.apple.quarantine /Applications/Keel.app

# For ZIP extracted apps (before moving to Applications)
xattr -d com.apple.quarantine /path/to/Keel.app
```

**Option 3: System Settings (macOS 13+)**
1. Try to open Keel.app (will show blocked dialog)
2. Open System Settings → Privacy & Security
3. Scroll down to "Security" section
4. Click "Open Anyway" next to the Keel message

### Verifying Ad-Hoc Signature

```bash
# Check code signature
codesign -dv /Applications/Keel.app

# Verify signature validity
codesign --verify --strict /Applications/Keel.app

# Check for quarantine attribute
xattr -l /Applications/Keel.app
```

## Building for Distribution (with Apple Developer ID)

For production distribution without Gatekeeper warnings, you need:

1. Apple Developer Program membership ($99/year)
2. "Developer ID Application" certificate
3. Notarization credentials

### Environment Variables for CI/CD

Set these secrets in GitHub Actions:

```yaml
env:
  CSC_LINK: ${{ secrets.MACOS_SIGNING_CSC_LINK }}        # Base64-encoded .p12 certificate
  CSC_KEY_PASSWORD: ${{ secrets.MACOS_SIGNING_CSC_KEY_PASSWORD }}
  APPLE_ID: ${{ secrets.APPLE_ID }}
  APPLE_ID_PASSWORD: ${{ secrets.APPLE_ID_PASSWORD }}    # App-specific password
  APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
  # OR use API key for notarization:
  APPLE_API_KEY: ${{ secrets.APPLE_API_KEY }}
  APPLE_API_KEY_ID: ${{ secrets.APPLE_API_KEY_ID }}
  APPLE_API_ISSUER: ${{ secrets.APPLE_API_ISSUER }}
```

### Local Notarization

```bash
# After building, notarize the artifacts
xcrun notarytool submit "Keel-{version}-macos-arm64.dmg" \
  --apple-id "$APPLE_ID" \
  --password "$APPLE_ID_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" \
  --wait

# Staple the notarization ticket
xcrun stapler staple "Keel-{version}-macos-arm64.dmg"

# Verify
spctl -a -v "Keel-{version}-macos-arm64.dmg"
```

## Homebrew Custom Tap

### Setting Up the Tap Repository

```bash
# Create a new repository on GitHub named 'homebrew-keel'
# Clone it locally
git clone https://github.com/eliosmernica15/homebrew-keel.git
cd homebrew-keel

# Copy the Cask template
cp /path/to/keel/homebrew-keel/Casks/keel.rb Casks/keel.rb

# Update SHA256 checksums after release
# Edit Casks/keel.rb and replace PLACEHOLDER_ARM64_SHA256 and PLACEHOLDER_X64_SHA256

# Commit and push
git add Casks/keel.rb
git commit -m "Add Keel #{version}"
git push
```

### Installing from Custom Tap

```bash
# Add the tap
brew tap eliosmernica15/keel

# Install Keel
brew install --cask keel

# Upgrade later
brew upgrade --cask keel
```

### Updating the Cask After Release

After a new release is published:

1. Get the SHA256 checksums:
```bash
# For arm64
curl -sL "https://github.com/eliosmernica15/keel/releases/download/v{version}/Keel-{version}-macos-arm64.dmg" | shasum -a 256

# For x64
curl -sL "https://github.com/eliosmernica15/keel/releases/download/v{version}/Keel-{version}-macos-x64.dmg" | shasum -a 256
```

2. Update `Casks/keel.rb` with the new version and checksums
3. Commit and push

## Testing on Clean macOS VM

### Using UTM (Apple Silicon Macs)

1. Install UTM: `brew install --cask utm`
2. Download macOS installer: `softwareupdate --fetch-full-installer`
3. Create new VM in UTM:
   - System: macOS
   - Architecture: Same as host (arm64) or x86_64 (via Rosetta)
   - Memory: 8GB minimum
   - Storage: 64GB minimum
4. Install macOS in VM
5. Inside VM, test the build artifacts

### Using Parallels Desktop (Both Architectures)

1. Create new VM with macOS
2. For x64 testing on Apple Silicon: Enable Rosetta in VM settings
3. Test both arm64 and x64 artifacts

### Using GitHub Actions (Recommended for CI)

The workflow `.github/workflows/build-desktop.yml` already:
- Builds on `macos-latest` (currently macOS 14 on arm64)
- Runs verification steps
- Uploads artifacts

For x64 testing, you can add a separate job with `runs-on: macos-13` (Intel runner).

### Manual Testing Checklist

For each artifact (PKG, DMG, ZIP) on each architecture:

- [ ] Download/extract the artifact
- [ ] Install/move to Applications
- [ ] Verify Gatekeeper behavior (should block on ad-hoc signed)
- [ ] Test right-click Open workaround
- [ ] Test `xattr -d com.apple.quarantine` workaround
- [ ] Launch app and verify basic functionality
- [ ] Verify no crashes on startup
- [ ] Check that `~/.keel` data directory is created
- [ ] Test uninstall/cleanup

## Updating download.json

After successful build and verification, update `site/download.json`:

```bash
# From the release directory with artifacts
cd keel/release

# Generate download manifest
python -m keel.release fallback --out download.json

# Or manually update with verified artifacts
# The publish job in CI automatically generates and publishes download.json
```

## Troubleshooting

### Build Fails with "electron-builder not installed"

```bash
cd keel/desktop-app
rm -rf node_modules package-lock.json
npm ci --no-audit --no-fund
```

### DMG Background Not Found

Ensure `keel/desktop-app/build/dmg-background.png` exists (540x380 pixels).

### Code Signing Issues

```bash
# Reset keychain
security unlock-keychain -p "" ~/Library/Keychains/login.keychain-db

# List identities
security find-identity -v -p codesigning
```

### Notarization Fails

- Ensure the app is hardened: `codesign --verify --strict --deep /path/to/Keel.app`
- Check entitlements: `codesign -d --entitlements :- /path/to/Keel.app`
- Wait for Apple's notary service (can take several minutes)

## Architecture-Specific Notes

### arm64 (Apple Silicon)
- Native performance
- Default on M-series Macs
- Test on macOS 13+ (Ventura+)

### x64 (Intel)
- Runs via Rosetta 2 on Apple Silicon
- Test on actual Intel Mac if possible
- macOS 12+ (Monterey+) supported

## Release Checklist

- [ ] Version bumped in all version files
- [ ] Git tag created: `git tag v0.1.3 && git push origin v0.1.3`
- [ ] GitHub Actions workflow completes successfully
- [ ] All 6 macOS artifacts uploaded to GitHub Release
- [ ] SHA256 checksums verified
- [ ] download.json updated and verified
- [ ] Homebrew cask updated with new checksums
- [ ] Test installation on clean VM (both architectures)
- [ ] Document any known issues

## Resources

- [electron-builder macOS config](https://www.electron.build/configuration/mac)
- [Apple Code Signing Guide](https://developer.apple.com/documentation/security/code_signing_services)
- [Notarization Guide](https://developer.apple.com/documentation/xcode/notarizing_macos_software_before_distribution)
- [Homebrew Cask Cookbook](https://docs.brew.sh/Cask-Cookbook)