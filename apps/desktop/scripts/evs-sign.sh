#!/usr/bin/env bash
# Tilde — castLabs EVS VMP signing helper.
#
# Widevine playback on castLabs Electron (ECS) requires the packaged app to be
# VMP-signed so streaming services (Netflix, Disney+, ...) accept it. Run this
# AFTER the app bundle is finalized and BEFORE Apple codesign / notarization.
#
# Usage:
#   bash apps/desktop/scripts/evs-sign.sh /path/to/Tilde.app
#   bash apps/desktop/scripts/evs-sign.sh /path/to/Tilde-0.1.0-arm64.pkg
#
# Prerequisites:
#   python3 -m pip install --user castlabs-evs
#   python3 -m castlabs_evs.account signup     # one-time free EVS account
#
# Re-run VMP signing whenever the contents of the signed app bundle change.
set -euo pipefail

TARGET="${1:-}"
if [[ -z "${TARGET}" ]]; then
  echo "usage: $0 <path-to-app-or-pkg>" >&2
  exit 2
fi

if [[ ! -e "${TARGET}" ]]; then
  echo "error: target not found: ${TARGET}" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required (python3 -m castlabs_evs.vmp sign-pkg)" >&2
  exit 1
fi

if ! python3 -c "import castlabs_evs" >/dev/null 2>&1; then
  echo "note: castlabs-evs is not installed." >&2
  echo "      install:  python3 -m pip install --user castlabs-evs" >&2
  echo "      account:  python3 -m castlabs_evs.account signup" >&2
  exit 1
fi

echo "==> VMP-signing: ${TARGET}"
python3 -m castlabs_evs.vmp sign-pkg "${TARGET}"

echo "==> Verifying VMP signature"
python3 -m castlabs_evs.vmp verify-pkg "${TARGET}" || true

echo "==> Done. Continue with Apple codesign + notarization."
