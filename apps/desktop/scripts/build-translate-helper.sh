#!/usr/bin/env bash
# Tilde — compile native macOS Translation.framework + NaturalLanguage helper (`tilde-translate-helper`).
#
# Usage:
#   bash apps/desktop/scripts/build-translate-helper.sh [options]
#
# Options:
#   --arch <arm64|x64|universal>   Target architecture (default: host arch)
#   --out <path>                   Output binary path (default: apps/desktop/dist/native/tilde-translate-helper)
#   --force                        Recompile even if output is already newer than source and matches arch
#   -h, --help                     Show this help message
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SRC_FILE="${DESKTOP_DIR}/native/tilde-translate-helper.swift"
OUT_BIN="${DESKTOP_DIR}/dist/native/tilde-translate-helper"

DEFAULT_ARCH="$(uname -m)"
if [[ "${DEFAULT_ARCH}" == "x86_64" ]]; then
  DEFAULT_ARCH="x64"
fi

ARCH="${DEFAULT_ARCH}"
FORCE=0

usage() {
  sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --arch requires a value (arm64, x64, or universal)" >&2
        exit 2
      fi
      ARCH="$2"
      shift 2
      ;;
    --arch=*)
      ARCH="${1#--arch=}"
      shift
      ;;
    --out|--output)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: $1 requires a file path" >&2
        exit 2
      fi
      OUT_BIN="$2"
      shift 2
      ;;
    --out=*)
      OUT_BIN="${1#--out=}"
      shift
      ;;
    --output=*)
      OUT_BIN="${1#--output=}"
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "${ARCH}" in
  arm64|x64|universal) ;;
  *)
    echo "error: unsupported --arch '${ARCH}' (expected arm64, x64, or universal)" >&2
    exit 2
    ;;
esac

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: build-translate-helper.sh must run on macOS (Darwin)" >&2
  exit 1
fi

if [[ ! -f "${SRC_FILE}" ]]; then
  echo "error: translation helper Swift source not found: ${SRC_FILE}" >&2
  exit 1
fi

matches_requested_arch() {
  local bin_path="$1"
  local target_arch="$2"
  local existing_archs
  existing_archs="$(lipo -archs "${bin_path}" 2>/dev/null || true)"
  case "${target_arch}" in
    arm64)
      [[ "${existing_archs}" == "arm64" ]]
      ;;
    x64)
      [[ "${existing_archs}" == "x86_64" ]]
      ;;
    universal)
      case " ${existing_archs} " in
        *" arm64 "*)
          case " ${existing_archs} " in
            *" x86_64 "*) return 0 ;;
            *) return 1 ;;
          esac
          ;;
        *) return 1 ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

if [[ "${FORCE}" -eq 0 && -x "${OUT_BIN}" && "${OUT_BIN}" -nt "${SRC_FILE}" ]]; then
  if matches_requested_arch "${OUT_BIN}" "${ARCH}"; then
    exit 0
  fi
fi

if ! command -v xcrun >/dev/null 2>&1 || ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "error: Swift compiler (xcrun swiftc) is not available." >&2
  echo "       Install Xcode Command Line Tools with: xcode-select --install" >&2
  exit 1
fi

SDK_PATH="$(xcrun --show-sdk-path 2>/dev/null || true)"
SDK_ARGS=()
if [[ -n "${SDK_PATH}" ]]; then
  SDK_ARGS=(-sdk "${SDK_PATH}")
fi

SDK_VERSION="$(xcrun --show-sdk-version 2>/dev/null || true)"
SDK_MAJOR="${SDK_VERSION%%.*}"
SDK_DEFINES=()
if [[ "${SDK_MAJOR}" =~ ^[0-9]+$ ]] && (( SDK_MAJOR >= 26 )); then
  SDK_DEFINES=(-D TILDE_HAS_MACOS26_SDK)
fi

OUT_DIR="$(dirname "${OUT_BIN}")"
mkdir -p "${OUT_DIR}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tilde-translate-helper-build.XXXXXX")"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

compile_slice() {
  local slice_arch="$1"
  local slice_out="$2"
  xcrun swiftc \
    -O \
    -target "${slice_arch}-apple-macos13.0" \
    ${SDK_ARGS[@]+"${SDK_ARGS[@]}"} \
    ${SDK_DEFINES[@]+"${SDK_DEFINES[@]}"} \
    -framework NaturalLanguage \
    -framework Translation \
    -framework SwiftUI \
    -framework AppKit \
    -framework Foundation \
    "${SRC_FILE}" \
    -o "${slice_out}"
}

if [[ "${ARCH}" == "universal" ]]; then
  compile_slice "arm64" "${TMP_DIR}/tilde-translate-helper-arm64"
  compile_slice "x86_64" "${TMP_DIR}/tilde-translate-helper-x86_64"
  lipo -create \
    "${TMP_DIR}/tilde-translate-helper-arm64" \
    "${TMP_DIR}/tilde-translate-helper-x86_64" \
    -output "${TMP_DIR}/tilde-translate-helper"
elif [[ "${ARCH}" == "arm64" ]]; then
  compile_slice "arm64" "${TMP_DIR}/tilde-translate-helper"
else
  compile_slice "x86_64" "${TMP_DIR}/tilde-translate-helper"
fi

chmod 0755 "${TMP_DIR}/tilde-translate-helper"
mv -f "${TMP_DIR}/tilde-translate-helper" "${OUT_BIN}"
