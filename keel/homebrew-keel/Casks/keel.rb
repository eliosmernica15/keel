cask "keel" do
  version "0.1.3"
  sha256 :no_check

  on_arm do
    url "https://github.com/eliosmernica15/keel/releases/download/v#{version}/Keel-#{version}-macos-arm64.dmg"
    sha256 "PLACEHOLDER_ARM64_SHA256"
  end
  on_intel do
    url "https://github.com/eliosmernica15/keel/releases/download/v#{version}/Keel-#{version}-macos-x64.dmg"
    sha256 "PLACEHOLDER_X64_SHA256"
  end

  name "Keel"
  desc "Local, private, multi-agent coding workspace"
  homepage "https://keel-desktop.vercel.app"

  livecheck do
    url "https://github.com/eliosmernica15/keel/releases/latest"
    strategy :github_latest
  end

  auto_updates true
  conflicts_with cask: "keel@beta"

  app "Keel.app"

  zap trash: [
    "~/.keel",
    "~/Library/Application Support/Keel",
    "~/Library/Preferences/app.keel.desktop.plist",
    "~/Library/Saved Application State/app.keel.desktop.savedState",
    "~/Library/Caches/app.keel.desktop",
    "~/Library/Logs/Keel",
  ]

  caveats <<~EOS
    Keel is ad-hoc signed. On first launch, macOS Gatekeeper will block the app.
    To open it, either:
      1. Right-click Keel.app in Applications and choose "Open"
      2. Run: xattr -d com.apple.quarantine /Applications/Keel.app

    This is expected behavior for ad-hoc signed applications without an Apple Developer ID.
  EOS
end