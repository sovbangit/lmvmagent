#!/usr/bin/env bash
# Installs clang if missing and ensures it is on PATH (persisted) - no manual steps.
#
#   bash scripts/setup-clang.sh          # install + persist for future shells
#   source scripts/setup-clang.sh        # ...and apply to THIS shell immediately
#
# Works on macOS (Homebrew / Xcode CLT) and Linux (apt/dnf/pacman/zypper).
set -euo pipefail

log() { printf '\033[36m%s\033[0m\n' "$*"; }
ok()  { printf '\033[32m%s\033[0m\n' "$*"; }

# Already available? Done.
if command -v clang >/dev/null 2>&1; then
  ok "clang already on PATH: $(command -v clang)"
  clang --version
  return 0 2>/dev/null || exit 0
fi

os="$(uname -s)"
extra_bin=""   # dir we may need to add to PATH (keg-only Homebrew llvm)

install_macos() {
  if command -v brew >/dev/null 2>&1; then
    log "Installing LLVM via Homebrew..."
    brew install llvm
    extra_bin="$(brew --prefix llvm)/bin"   # keg-only: must be PATHed explicitly
  else
    log "Homebrew not found - installing Xcode Command Line Tools (provides /usr/bin/clang)..."
    xcode-select --install || true
    # CLT installs into /usr/bin which is already on PATH; nothing to persist.
  fi
}

install_linux() {
  log "Installing clang via system package manager..."
  if   command -v apt-get >/dev/null 2>&1; then sudo apt-get update && sudo apt-get install -y clang
  elif command -v dnf     >/dev/null 2>&1; then sudo dnf install -y clang
  elif command -v yum     >/dev/null 2>&1; then sudo yum install -y clang
  elif command -v pacman  >/dev/null 2>&1; then sudo pacman -Sy --noconfirm clang
  elif command -v zypper  >/dev/null 2>&1; then sudo zypper install -y clang
  else echo "No supported package manager found." >&2; return 1
  fi
  # Distro packages install into /usr/bin (already on PATH).
}

case "$os" in
  Darwin) install_macos ;;
  Linux)  install_linux ;;
  *) echo "Unsupported OS: $os" >&2; return 1 2>/dev/null || exit 1 ;;
esac

# Persist extra bin dir (Homebrew keg-only case) to the right shell rc, once.
if [ -n "$extra_bin" ]; then
  case "$(basename "${SHELL:-bash}")" in
    zsh)  rc="$HOME/.zshrc" ;;
    *)    rc="$HOME/.bashrc"; [ -f "$HOME/.bash_profile" ] && rc="$HOME/.bash_profile" ;;
  esac
  line="export PATH=\"$extra_bin:\$PATH\""
  if ! grep -qsF "$line" "$rc" 2>/dev/null; then
    printf '\n# clang (LLVM) - added by setup-clang.sh\n%s\n' "$line" >> "$rc"
    ok "Added LLVM bin to $rc (applies to new shells)."
  fi
  # Apply to current shell too (effective only when this script is sourced).
  export PATH="$extra_bin:$PATH"
fi

if command -v clang >/dev/null 2>&1; then
  ok "clang ready: $(command -v clang)"
  clang --version
else
  ok "clang installed. Open a new terminal, or run:  source scripts/setup-clang.sh"
fi
