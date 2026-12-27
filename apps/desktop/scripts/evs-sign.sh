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
#   CASTLABS_EVS_PYTHON   Explicit Python 3 executable with castlabs_evs installed
#                         (overrides automatic python3 -> uv fallback)
#   EVS_ACCOUNT_NAME      Optional castLabs EVS account name (if not saved via account signup)
#   EVS_PASSWD            Optional castLabs EVS account password
#   EVS_CONFIG_FILE       Optional path to castLabs EVS config.json (default: ~/.config/evs/config.json)
#   EVS_NO_ASK            When set, disables interactive EVS auth prompts (recommended in CI)
#
# Prerequisites:
#   python3 -m pip install --user castlabs-evs
#   python3 -m castlabs_evs.account signup     # one-time free EVS account
#   # Or via uv:
#   uv run --with castlabs-evs python -m castlabs_evs.account signup
#
# Re-run VMP signing whenever the contents of the signed app bundle change.
set -euo pipefail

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

# castlabs_evs.vmp sign-pkg / verify-pkg expect the parent directory containing
# the .app bundle (plus -H <name-hint>), not the .app directory itself.
NORMALIZED_TARGET="${TARGET%/}"
EVS_TARGET_ARGS=()
if [[ "${NORMALIZED_TARGET}" == *.app ]]; then
  APP_NAME_HINT="$(basename "${NORMALIZED_TARGET}" .app)"
  APP_PARENT_DIR="$(dirname "${NORMALIZED_TARGET}")"
  EVS_TARGET_ARGS=(-H "${APP_NAME_HINT}" "${APP_PARENT_DIR}")
else
  EVS_TARGET_ARGS=("${NORMALIZED_TARGET}")
fi

EVS_CMD=()
EVS_CMD_DISPLAY=""

resolve_evs_cmd_dry_run() {
  if [[ -n "${CASTLABS_EVS_PYTHON:-}" ]]; then
    EVS_CMD=("${CASTLABS_EVS_PYTHON}")
    EVS_CMD_DISPLAY="${CASTLABS_EVS_PYTHON}"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1 && python3 -c "import castlabs_evs" >/dev/null 2>&1; then
    EVS_CMD=(python3)
    EVS_CMD_DISPLAY="python3"
    return 0
  fi
  if command -v uv >/dev/null 2>&1; then
    EVS_CMD=(uv run --with castlabs-evs python)
    EVS_CMD_DISPLAY="uv run --with castlabs-evs python"
    return 0
  fi
  EVS_CMD=(python3)
  EVS_CMD_DISPLAY="python3"
}

resolve_evs_cmd() {
  if [[ -n "${CASTLABS_EVS_PYTHON:-}" ]]; then
    if ! command -v "${CASTLABS_EVS_PYTHON}" >/dev/null 2>&1; then
      echo "error: CASTLABS_EVS_PYTHON executable not found: ${CASTLABS_EVS_PYTHON}" >&2
      exit 1
    fi
    if ! "${CASTLABS_EVS_PYTHON}" -c "import castlabs_evs" >/dev/null 2>&1; then
      echo "error: castlabs-evs Python package is not installed for ${CASTLABS_EVS_PYTHON}." >&2
      echo "       install:  ${CASTLABS_EVS_PYTHON} -m pip install --user castlabs-evs" >&2
      echo "       account:  ${CASTLABS_EVS_PYTHON} -m castlabs_evs.account signup" >&2
      exit 1
    fi
    EVS_CMD=("${CASTLABS_EVS_PYTHON}")
    EVS_CMD_DISPLAY="${CASTLABS_EVS_PYTHON}"
    return 0
  fi

  if command -v python3 >/dev/null 2>&1 && python3 -c "import castlabs_evs" >/dev/null 2>&1; then
    EVS_CMD=(python3)
    EVS_CMD_DISPLAY="python3"
    return 0
  fi

  if command -v uv >/dev/null 2>&1 && uv run --with castlabs-evs python -c "import castlabs_evs" >/dev/null 2>&1; then
    EVS_CMD=(uv run --with castlabs-evs python)
    EVS_CMD_DISPLAY="uv run --with castlabs-evs python"
    return 0
  fi

  echo "error: castlabs-evs Python package is not available via python3 or uv." >&2
  echo "       install:  python3 -m pip install --user castlabs-evs" >&2
  echo "       or uv:    uv run --with castlabs-evs python -m castlabs_evs.account signup" >&2
  exit 1
}

if [[ "${DRY_RUN}" -eq 1 ]]; then
  resolve_evs_cmd_dry_run
  if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
    echo "[dry-run] ${EVS_CMD_DISPLAY} -m castlabs_evs.vmp verify-pkg ${EVS_TARGET_ARGS[*]}"
  else
    echo "[dry-run] ${EVS_CMD_DISPLAY} -m castlabs_evs.vmp sign-pkg ${EVS_AUTH_ARGS[*]:+<auth-args> }${EVS_TARGET_ARGS[*]}"
    if [[ "${SKIP_VERIFY}" -eq 0 ]]; then
      echo "[dry-run] ${EVS_CMD_DISPLAY} -m castlabs_evs.vmp verify-pkg ${EVS_TARGET_ARGS[*]}"
    fi
  fi
  exit 0
fi

if [[ ! -e "${TARGET}" ]]; then
  echo "error: target not found: ${TARGET}" >&2
  exit 1
fi

resolve_evs_cmd

if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
  echo "==> Verifying VMP signature (${EVS_CMD_DISPLAY}): ${TARGET}"
  "${EVS_CMD[@]}" -m castlabs_evs.vmp verify-pkg "${EVS_TARGET_ARGS[@]}"
  exit 0
fi

echo "==> VMP-signing (BEFORE Apple codesign, via ${EVS_CMD_DISPLAY}): ${TARGET}"
if [[ "${#EVS_AUTH_ARGS[@]}" -gt 0 ]]; then
  "${EVS_CMD[@]}" -m castlabs_evs.vmp sign-pkg "${EVS_AUTH_ARGS[@]}" "${EVS_TARGET_ARGS[@]}"
else
  "${EVS_CMD[@]}" -m castlabs_evs.vmp sign-pkg "${EVS_TARGET_ARGS[@]}"
fi

if [[ "${SKIP_VERIFY}" -eq 0 ]]; then
  echo "==> Verifying VMP signature"
  "${EVS_CMD[@]}" -m castlabs_evs.vmp verify-pkg "${EVS_TARGET_ARGS[@]}"
fi

echo "==> EVS VMP signing complete. Continue with Apple codesign + notarization."