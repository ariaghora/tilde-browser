#!/usr/bin/env bash
# Tilde — castLabs EVS VMP signing helper.
#
# Widevine playback on castLabs Electron (ECS) requires the packaged app to be
# VMP-signed so streaming services (Netflix, Disney+, ...) accept it. Run this
# AFTER the app bundle is finalized and BEFORE Apple codesign / notarization.
#
# Usage:
#   bash apps/desktop/scripts/evs-sign.sh /path/to/Tilde.app
#   bash apps/desktop/scripts/evs-sign.sh --verify-only /path/to/Tilde.app
#   bash apps/desktop/scripts/evs-sign.sh --dry-run /path/to/Tilde.app
#
# Environment variables:
#   CASTLABS_EVS_PYTHON   Python 3 executable with castlabs_evs installed (default: python3)
#   EVS_ACCOUNT_NAME      Optional castLabs EVS account name (if not saved via account signup)
#   EVS_PASSWD            Optional castLabs EVS account password
#
# Prerequisites:
#   python3 -m pip install --user castlabs-evs
#   python3 -m castlabs_evs.account signup     # one-time free EVS account
#
# Re-run VMP signing whenever the contents of the signed app bundle change.
set -euo pipefail

PYTHON_BIN="${CASTLABS_EVS_PYTHON:-python3}"
VERIFY_ONLY=0
DRY_RUN=0
SKIP_VERIFY=0
TARGET=""

usage() {
  echo "usage: $0 [--verify-only] [--dry-run] [--no-verify] <path-to-app-or-pkg>" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify-only)
      VERIFY_ONLY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-verify)
      SKIP_VERIFY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage
      exit 2
      ;;
    *)
      if [[ -n "${TARGET}" ]]; then
        echo "error: unexpected extra argument: $1" >&2
        usage
        exit 2
      fi
      TARGET="$1"
      shift
      ;;
  esac
done

if [[ -z "${TARGET}" ]]; then
  usage
  exit 2
fi

EVS_AUTH_ARGS=()
if [[ -n "${EVS_ACCOUNT_NAME:-}" ]]; then
  EVS_AUTH_ARGS+=(-A "${EVS_ACCOUNT_NAME}")
fi
if [[ -n "${EVS_PASSWD:-}" ]]; then
  EVS_AUTH_ARGS+=(-P "${EVS_PASSWD}")
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
    echo "[dry-run] ${PYTHON_BIN} -m castlabs_evs.vmp verify-pkg \"${TARGET}\""
  else
    echo "[dry-run] ${PYTHON_BIN} -m castlabs_evs.vmp sign-pkg ${EVS_AUTH_ARGS[*]:+<auth-args> }\"${TARGET}\""
    if [[ "${SKIP_VERIFY}" -eq 0 ]]; then
      echo "[dry-run] ${PYTHON_BIN} -m castlabs_evs.vmp verify-pkg \"${TARGET}\""
    fi
  fi
  exit 0
fi

if [[ ! -e "${TARGET}" ]]; then
  echo "error: target not found: ${TARGET}" >&2
  exit 1
fi

if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
  echo "error: python3 executable not found: ${PYTHON_BIN}" >&2
  exit 1
fi

if ! "${PYTHON_BIN}" -c "import castlabs_evs" >/dev/null 2>&1; then
  echo "error: castlabs-evs Python package is not installed for ${PYTHON_BIN}." >&2
  echo "       install:  ${PYTHON_BIN} -m pip install --user castlabs-evs" >&2
  echo "       account:  ${PYTHON_BIN} -m castlabs_evs.account signup" >&2
  exit 1
fi

if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
  echo "==> Verifying VMP signature: ${TARGET}"
  "${PYTHON_BIN}" -m castlabs_evs.vmp verify-pkg "${TARGET}"
  exit 0
fi

echo "==> VMP-signing (BEFORE Apple codesign): ${TARGET}"
if [[ "${#EVS_AUTH_ARGS[@]}" -gt 0 ]]; then
  "${PYTHON_BIN}" -m castlabs_evs.vmp sign-pkg "${EVS_AUTH_ARGS[@]}" "${TARGET}"
else
  "${PYTHON_BIN}" -m castlabs_evs.vmp sign-pkg "${TARGET}"
fi

if [[ "${SKIP_VERIFY}" -eq 0 ]]; then
  echo "==> Verifying VMP signature"
  "${PYTHON_BIN}" -m castlabs_evs.vmp verify-pkg "${TARGET}"
fi

echo "==> EVS VMP signing complete. Continue with Apple codesign + notarization."