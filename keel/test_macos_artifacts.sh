#!/bin/bash
# Test script for verifying macOS build artifacts on a clean VM
# Run this script on a clean macOS VM after downloading the artifacts

set -euo pipefail

VERSION="${1:-0.1.3}"
ARTIFACTS_DIR="${2:-./artifacts}"

echo "=== Keel macOS Artifacts Test Suite ==="
echo "Version: $VERSION"
echo "Artifacts directory: $ARTIFACTS_DIR"
echo ""

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

PASS=0
FAIL=0

test_pass() {
    echo -e "${GREEN}✓ PASS:${NC} $1"
    ((PASS++))
}

test_fail() {
    echo -e "${RED}✗ FAIL:${NC} $1"
    ((FAIL++))
}

test_warn() {
    echo -e "${YELLOW}⚠ WARN:${NC} $1"
}

# Check if artifacts exist
echo "=== Checking Artifacts ==="
for arch in arm64 x64; do
    for ext in pkg dmg zip; do
        file="$ARTIFACTS_DIR/Keel-$VERSION-macos-$arch.$ext"
        if [ -f "$file" ]; then
            test_pass "Found $file"
        else
            test_warn "Missing $file (expected for full matrix)"
        fi
    done
done

# Verify checksums if RELEASE-SHA256SUMS.txt exists
if [ -f "$ARTIFACTS_DIR/RELEASE-SHA256SUMS.txt" ]; then
    echo ""
    echo "=== Verifying Checksums ==="
    while IFS= read -r line; do
        if [[ -z "$line" ]]; then continue; fi
        expected=$(echo "$line" | awk '{print $1}')
        filename=$(echo "$line" | awk '{print $2}')
        filepath="$ARTIFACTS_DIR/$filename"
        if [ -f "$filepath" ]; then
            actual=$(shasum -a 256 "$filepath" | awk '{print $1}')
            if [ "$expected" = "$actual" ]; then
                test_pass "Checksum: $filename"
            else
                test_fail "Checksum mismatch: $filename (expected $expected, got $actual)"
            fi
        else
            test_warn "File not found for checksum: $filename"
        fi
    done < "$ARTIFACTS_DIR/RELEASE-SHA256SUMS.txt"
fi

# Test PKG installation
echo ""
echo "=== Testing PKG Installation ==="
for arch in arm64 x64; do
    pkg="$ARTIFACTS_DIR/Keel-$VERSION-macos-$arch.pkg"
    if [ -f "$pkg" ]; then
        echo "Testing $pkg..."

        # Expand and verify distribution
        pkgutil --expand "$pkg" "/tmp/keel-pkg-test-$arch" 2>/dev/null
        if [ -f "/tmp/keel-pkg-test-$arch/Distribution" ]; then
            test_pass "PKG $arch: Distribution file present"
            xmllint --noout "/tmp/keel-pkg-test-$arch/Distribution" 2>/dev/null && \
                test_pass "PKG $arch: Distribution XML valid" || \
                test_fail "PKG $arch: Distribution XML invalid"
        else
            test_fail "PKG $arch: Distribution file missing"
        fi
        rm -rf "/tmp/keel-pkg-test-$arch"

        # Check signature
        if pkgutil --check-signature "$pkg" 2>&1 | grep -q "Developer ID"; then
            test_pass "PKG $arch: Signed with Developer ID"
        else
            test_warn "PKG $arch: Not signed with Developer ID (ad-hoc or unsigned)"
        fi
    fi
done

# Test DMG
echo ""
echo "=== Testing DMG ==="
for arch in arm64 x64; do
    dmg="$ARTIFACTS_DIR/Keel-$VERSION-macos-$arch.dmg"
    if [ -f "$dmg" ]; then
        echo "Testing $dmg..."

        # Verify DMG can be attached
        MOUNT_POINT=$(mktemp -d /tmp/keel-dmg-test.XXXXXX)
        if hdiutil attach "$dmg" -mountpoint "$MOUNT_POINT" -nobrowse -quiet 2>/dev/null; then
            test_pass "DMG $arch: Attaches successfully"

            # Check for Keel.app
            if [ -d "$MOUNT_POINT/Keel.app" ]; then
                test_pass "DMG $arch: Contains Keel.app"

                # Check code signature
                if codesign --verify --strict "$MOUNT_POINT/Keel.app" 2>/dev/null; then
                    test_pass "DMG $arch: Keel.app code signature valid"
                else
                    test_warn "DMG $arch: Keel.app code signature invalid (expected for ad-hoc)"
                fi

                # Check bundle identifier
                BUNDLE_ID=$(defaults read "$MOUNT_POINT/Keel.app/Contents/Info.plist" CFBundleIdentifier 2>/dev/null || echo "")
                if [ "$BUNDLE_ID" = "app.keel.desktop" ]; then
                    test_pass "DMG $arch: Correct bundle identifier (app.keel.desktop)"
                else
                    test_fail "DMG $arch: Wrong bundle identifier: $BUNDLE_ID"
                fi
            else
                test_fail "DMG $arch: Missing Keel.app"
            fi

            hdiutil detach "$MOUNT_POINT" -quiet 2>/dev/null
        else
            test_fail "DMG $arch: Failed to attach"
        fi
        rmdir "$MOUNT_POINT" 2>/dev/null || true

        # Check DMG signature
        if codesign -v "$dmg" 2>&1 | grep -q "valid"; then
            test_pass "DMG $arch: DMG signature valid"
        else
            test_warn "DMG $arch: DMG not signed (expected for ad-hoc)"
        fi
    fi
done

# Test ZIP
echo ""
echo "=== Testing ZIP ==="
for arch in arm64 x64; do
    zip="$ARTIFACTS_DIR/Keel-$VERSION-macos-$arch.zip"
    if [ -f "$zip" ]; then
        echo "Testing $zip..."

        EXTRACT_DIR=$(mktemp -d /tmp/keel-zip-test.XXXXXX)
        if unzip -q "$zip" -d "$EXTRACT_DIR" 2>/dev/null; then
            test_pass "ZIP $arch: Extracts successfully"

            if [ -d "$EXTRACT_DIR/Keel.app" ]; then
                test_pass "ZIP $arch: Contains Keel.app"

                # Check code signature
                if codesign --verify --strict "$EXTRACT_DIR/Keel.app" 2>/dev/null; then
                    test_pass "ZIP $arch: Keel.app code signature valid"
                else
                    test_warn "ZIP $arch: Keel.app code signature invalid (expected for ad-hoc)"
                fi

                # Check bundle identifier
                BUNDLE_ID=$(defaults read "$EXTRACT_DIR/Keel.app/Contents/Info.plist" CFBundleIdentifier 2>/dev/null || echo "")
                if [ "$BUNDLE_ID" = "app.keel.desktop" ]; then
                    test_pass "ZIP $arch: Correct bundle identifier (app.keel.desktop)"
                else
                    test_fail "ZIP $arch: Wrong bundle identifier: $BUNDLE_ID"
                fi
            else
                test_fail "ZIP $arch: Missing Keel.app"
            fi
        else
            test_fail "ZIP $arch: Failed to extract"
        fi
        rm -rf "$EXTRACT_DIR"

        # Check ZIP signature
        if codesign -v "$zip" 2>&1 | grep -q "valid"; then
            test_pass "ZIP $arch: ZIP signature valid"
        else
            test_warn "ZIP $arch: ZIP not signed (expected for ad-hoc)"
        fi
    fi
done

# Test Gatekeeper behavior (ad-hoc signed)
echo ""
echo "=== Testing Gatekeeper Behavior ==="
# Create a test app to check quarantine
TEST_APP=$(mktemp -d /tmp/keel-gatekeeper-test.XXXXXX)/Keel.app
cp -R "$ARTIFACTS_DIR/../dist/Keel.app" "$TEST_APP" 2>/dev/null || {
    # Try to extract from DMG
    for arch in arm64 x64; do
        dmg="$ARTIFACTS_DIR/Keel-$VERSION-macos-$arch.dmg"
        if [ -f "$dmg" ]; then
            MOUNT_POINT=$(mktemp -d /tmp/keel-dmg-test.XXXXXX)
            hdiutil attach "$dmg" -mountpoint "$MOUNT_POINT" -nobrowse -quiet 2>/dev/null && {
                cp -R "$MOUNT_POINT/Keel.app" "$TEST_APP"
                hdiutil detach "$MOUNT_POINT" -quiet 2>/dev/null
                break
            }
        fi
    done
}

if [ -d "$TEST_APP" ]; then
    # Add quarantine attribute to simulate download
    xattr -w com.apple.quarantine "0081;test;test;$(uuidgen)" "$TEST_APP" 2>/dev/null

    # Check if quarantined
    if xattr -l "$TEST_APP" 2>/dev/null | grep -q "com.apple.quarantine"; then
        test_pass "Gatekeeper: Quarantine attribute applied"

        # Test spctl assessment
        if spctl -a -v "$TEST_APP" 2>&1 | grep -q "rejected"; then
            test_pass "Gatekeeper: Correctly rejects ad-hoc signed app"
        else
            test_warn "Gatekeeper: Did not reject (may be signed with Developer ID)"
        fi

        # Test right-click open simulation (remove quarantine)
        xattr -d com.apple.quarantine "$TEST_APP" 2>/dev/null
        if ! xattr -l "$TEST_APP" 2>/dev/null | grep -q "com.apple.quarantine"; then
            test_pass "Gatekeeper: xattr -d com.apple.quarantine works"
        else
            test_fail "Gatekeeper: Failed to remove quarantine attribute"
        fi
    fi

    rm -rf "$(dirname "$TEST_APP")"
else
    test_warn "Gatekeeper: Could not create test app"
fi

# Summary
echo ""
echo "=== Test Summary ==="
echo -e "Passed: ${GREEN}$PASS${NC}"
echo -e "Failed: ${RED}$FAIL${NC}"

if [ $FAIL -gt 0 ]; then
    echo -e "${RED}Some tests failed!${NC}"
    exit 1
else
    echo -e "${GREEN}All tests passed!${NC}"
    exit 0
fi