#!/usr/bin/env bash
# Tilde — compile native macOS AuthenticationServices Web Browser Passkey N-API addon.
#
# Usage:
#   bash apps/desktop/scripts/build-passkey-addon.sh [options]
#
# Options:
#   --arch <arm64|x64|universal>   Target architecture (default: host arch)
#   --out <path>                   Output addon path (default: apps/desktop/dist/native/tilde-passkey-macos.node)
#   --force                        Recompile even if output is already newer than source and matches arch
#   -h, --help                     Show this help message
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SRC_FILE="${DESKTOP_DIR}/native/tilde-passkey-macos.mm"
OUT_BIN="${DESKTOP_DIR}/dist/native/tilde-passkey-macos.node"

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
  echo "error: build-passkey-addon.sh must run on macOS (Darwin)" >&2
  exit 1
fi

if [[ ! -f "${SRC_FILE}" ]]; then
  echo "error: passkey addon Objective-C++ source not found: ${SRC_FILE}" >&2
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

if [[ "${FORCE}" -eq 0 && -f "${OUT_BIN}" && "${OUT_BIN}" -nt "${SRC_FILE}" ]]; then
  if matches_requested_arch "${OUT_BIN}" "${ARCH}"; then
    exit 0
  fi
fi

if ! command -v xcrun >/dev/null 2>&1 || ! xcrun --find clang++ >/dev/null 2>&1; then
  echo "error: C++/ObjC++ compiler (xcrun clang++) is not available." >&2
  echo "       Install Xcode Command Line Tools with: xcode-select --install" >&2
  exit 1
fi

resolve_node_include_dir() {
  local candidate=""
  if [[ -n "${TILDE_NODE_INCLUDE_DIR:-}" && -f "${TILDE_NODE_INCLUDE_DIR}/node_api.h" ]]; then
    echo "${TILDE_NODE_INCLUDE_DIR}"
    return 0
  fi

  local node_bin=""
  node_bin="$(command -v node 2>/dev/null || true)"
  if [[ -n "${node_bin}" ]]; then
    candidate="$(dirname "$(dirname "${node_bin}")")/include/node"
    if [[ -f "${candidate}/node_api.h" ]]; then
      echo "${candidate}"
      return 0
    fi
    # Follow symlinked node binaries (e.g. Homebrew Cellar / nvm / fnm / volta)
    local resolved_node=""
    resolved_node="$("${node_bin}" -e 'const fs=require("fs");console.log(fs.realpathSync(process.execPath))' 2>/dev/null || true)"
    if [[ -n "${resolved_node}" ]]; then
      candidate="$(dirname "$(dirname "${resolved_node}")")/include/node"
      if [[ -f "${candidate}/node_api.h" ]]; then
        echo "${candidate}"
        return 0
      fi
    fi
  fi

  for candidate in "/opt/homebrew/include/node" "/usr/local/include/node"; do
    if [[ -f "${candidate}/node_api.h" ]]; then
      echo "${candidate}"
      return 0
    fi
  done

  return 1
}

NODE_INCLUDE_DIR="$(resolve_node_include_dir || true)"
if [[ -z "${NODE_INCLUDE_DIR}" ]]; then
  echo "error: could not locate Node N-API headers (node_api.h)." >&2
  echo "       Checked \$TILDE_NODE_INCLUDE_DIR, active node prefix, /opt/homebrew/include/node, and /usr/local/include/node." >&2
  exit 1
fi

SDK_PATH="$(xcrun --show-sdk-path 2>/dev/null || true)"
SDK_ARGS=()
if [[ -n "${SDK_PATH}" ]]; then
  SDK_ARGS=(-isysroot "${SDK_PATH}")
fi

OUT_DIR="$(dirname "${OUT_BIN}")"
mkdir -p "${OUT_DIR}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tilde-passkey-addon-build.XXXXXX")"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

compile_slice() {
  local slice_arch="$1"
  local slice_out="$2"
  xcrun clang++ \
    -std=c++17 \
    -fobjc-arc \
    -ObjC++ \
    -O2 \
    -Wall \
    -Wextra \
    -bundle \
    -undefined dynamic_lookup \
    -mmacosx-version-min=13.5 \
    -arch "${slice_arch}" \
    -DNAPI_VERSION=8 \
    -I"${NODE_INCLUDE_DIR}" \
    ${SDK_ARGS[@]+"${SDK_ARGS[@]}"} \
    -framework AuthenticationServices \
    -framework AppKit \
    -framework Security \
    -framework Foundation \
    "${SRC_FILE}" \
    -o "${slice_out}"
}

if [[ "${ARCH}" == "universal" ]]; then
  compile_slice "arm64" "${TMP_DIR}/tilde-passkey-macos-arm64.node"
  compile_slice "x86_64" "${TMP_DIR}/tilde-passkey-macos-x86_64.node"
  lipo -create \
    "${TMP_DIR}/tilde-passkey-macos-arm64.node" \
    "${TMP_DIR}/tilde-passkey-macos-x86_64.node" \
    -output "${TMP_DIR}/tilde-passkey-macos.node"
elif [[ "${ARCH}" == "arm64" ]]; then
  compile_slice "arm64" "${TMP_DIR}/tilde-passkey-macos.node"
else
  compile_slice "x86_64" "${TMP_DIR}/tilde-passkey-macos.node"
fi

chmod 0755 "${TMP_DIR}/tilde-passkey-macos.node"
mv -f "${TMP_DIR}/tilde-passkey-macos.node" "${OUT_BIN}"
