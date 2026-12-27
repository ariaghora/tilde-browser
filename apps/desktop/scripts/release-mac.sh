#!/usr/bin/env bash
# Tilde — sequenced macOS release pipeline:
#   1. Build & assemble Tilde.app (castLabs ECS Electron)
#   2. castLabs EVS VMP signing (MUST run BEFORE Apple codesign)
#   3. Apple Hardened Runtime codesign (inside-out dylibs/helpers/frameworks -> Tilde.app)
#   4. Package compressed Tilde-<version>-<arch>.dmg & codesign DMG
#   5. Apple notarization (xcrun notarytool submit --wait) + stapler staple
#   6. Widevine / DRM & signature verification (verify-drm.sh)
#
# Usage:
#   bash apps/desktop/scripts/release-mac.sh [options]
#
# Modes:
#   (default)                  Full signed + VMP + notarized release build
#   --unsigned                 Local/CI build: package Tilde.app + DMG (ad-hoc signed),
#                              skip EVS VMP, Developer ID codesign, and notarization
#   --dry-run                  Validate inputs & print every planned pipeline step without
#                              modifying bundles or contacting EVS / Apple servers
#
# Options:
#   --arch <arm64|x64|universal>   Target architecture (default: host arch)
#   --out-dir <dir>                Output directory (default: apps/desktop/release)
#   --bundle-id <id>               CFBundleIdentifier (default: $TILDE_BUNDLE_ID or com.tilde.browser)
#   --version <semver>             Release version (default: apps/desktop/package.json version)
#   --build-number <str>           CFBundleVersion (default: $TILDE_BUILD_NUMBER or version)
#   --credentials <file>           Apple signing & notarization credentials file (0600/0400)
#                                  (default: $TILDE_APPLE_CREDENTIALS or
#                                  ${XDG_CONFIG_HOME:-$HOME/.config}/tilde/apple-credentials,
#                                  falling back to ${XDG_CONFIG_HOME:-$HOME/.config}/apple-credentials)
#   --keychain <path>              Explicit macOS signing keychain path (default: $APPLE_KEYCHAIN_PATH)
#   --keychain-profile <name>      Use an `xcrun notarytool store-credentials` keychain profile
#   --skip-build                   Pass --skip-build to package-mac.sh
#   --skip-evs                     Skip EVS VMP signing (warning: streaming DRM requires VMP!)
#   --skip-notarize                Sign locally with Developer ID but skip Apple notarization
#   --no-dmg                       Skip DMG creation (notarizes zipped Tilde.app directly)
#   --skip-verify                  Skip post-build verify-drm.sh check
#   --no-sandbox                   Pass --no-sandbox to verify-drm.sh (for CI/sandboxed runners)
#   --arm64-app <path>             Pre-fetched arm64 castLabs Electron.app
#   --x64-app <path>               Pre-fetched x64 castLabs Electron.app
#   -h, --help                     Show this help message
#
# Credentials file / environment variables (for full signed release mode):
#   APPLE_SIGNING_IDENTITY     Developer ID Application identity name or SHA-1
#                              (e.g. "Developer ID Application: Your Name (TEAMID)")
#   APPLE_KEYCHAIN_PATH        Optional path to a dedicated signing keychain (e.g. CI temporary keychain)
#   APPLE_TEAM_ID              10-character Apple Developer Team ID (optional with API key/profile)
#   Notarization (choose ONE of the following):
#     1) APPLE_NOTARY_PROFILE / NOTARY_KEYCHAIN_PROFILE
#        (keychain profile created via `xcrun notarytool store-credentials`)
#     2) APP_STORE_CONNECT_API_KEY_ID + APP_STORE_CONNECT_API_ISSUER_ID
#        (or APPLE_API_KEY_ID + APPLE_API_ISSUER)
#        Optional key path: APP_STORE_CONNECT_API_KEY_PATH / APPLE_API_KEY_PATH
#        (defaults to $HOME/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8; 0600/0400 required)
#     3) APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD (alias: APPLE_PASSWORD)
#   castLabs EVS:
#     castlabs-evs Python package installed + logged in (`python3 -m castlabs_evs.account signup`),
#     or via `uv run --with castlabs-evs python`,
#     or EVS_CONFIG_FILE / EVS_ACCOUNT_NAME + EVS_PASSWD set in environment.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BUILD_DIR="${DESKTOP_DIR}/build"

ENTITLEMENTS_MAIN="${BUILD_DIR}/entitlements.mac.plist"
ENTITLEMENTS_INHERIT="${BUILD_DIR}/entitlements.mac.inherit.plist"

PRODUCT_NAME="Tilde"
DEFAULT_ARCH="$(uname -m)"
if [[ "${DEFAULT_ARCH}" == "x86_64" ]]; then
  DEFAULT_ARCH="x64"
fi

ARCH="${DEFAULT_ARCH}"
OUT_DIR="${DESKTOP_DIR}/release"
BUNDLE_ID="${TILDE_BUNDLE_ID:-com.tilde.browser}"
VERSION=""
BUILD_NUMBER="${TILDE_BUILD_NUMBER:-}"
UNSIGNED=0
DRY_RUN=0
SKIP_BUILD=0
SKIP_EVS=0
SKIP_NOTARIZE=0
NO_DMG=0
SKIP_VERIFY=0
NO_SANDBOX=0
CREDENTIALS_FILE="${TILDE_APPLE_CREDENTIALS:-}"
CREDENTIALS_EXPLICIT=0
if [[ -n "${CREDENTIALS_FILE}" ]]; then
  CREDENTIALS_EXPLICIT=1
fi
KEYCHAIN_PATH="${APPLE_KEYCHAIN_PATH:-}"
KEYCHAIN_PROFILE_ARG=""
ARM64_APP_OVERRIDE="${CASTLABS_ELECTRON_ARM64_APP:-}"
X64_APP_OVERRIDE="${CASTLABS_ELECTRON_X64_APP:-}"

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --unsigned)
      UNSIGNED=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --arch)
      ARCH="${2:-}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    --bundle-id)
      BUNDLE_ID="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --build-number)
      BUILD_NUMBER="${2:-}"
      shift 2
      ;;
    --credentials)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --credentials requires a file path" >&2
        exit 2
      fi
      CREDENTIALS_FILE="$2"
      CREDENTIALS_EXPLICIT=1
      shift 2
      ;;
    --credentials=*)
      CREDENTIALS_FILE="${1#--credentials=}"
      CREDENTIALS_EXPLICIT=1
      shift
      ;;
    --keychain)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --keychain requires a keychain file path" >&2
        exit 2
      fi
      KEYCHAIN_PATH="$2"
      shift 2
      ;;
    --keychain=*)
      KEYCHAIN_PATH="${1#--keychain=}"
      shift
      ;;
    --keychain-profile)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --keychain-profile requires a profile name" >&2
        exit 2
      fi
      KEYCHAIN_PROFILE_ARG="$2"
      shift 2
      ;;
    --keychain-profile=*)
      KEYCHAIN_PROFILE_ARG="${1#--keychain-profile=}"
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --skip-evs)
      SKIP_EVS=1
      shift
      ;;
    --skip-notarize)
      SKIP_NOTARIZE=1
      shift
      ;;
    --no-dmg)
      NO_DMG=1
      shift
      ;;
    --skip-verify)
      SKIP_VERIFY=1
      shift
      ;;
    --no-sandbox)
      NO_SANDBOX=1
      shift
      ;;
    --arm64-app)
      ARM64_APP_OVERRIDE="${2:-}"
      shift 2
      ;;
    --x64-app)
      X64_APP_OVERRIDE="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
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
  echo "error: release-mac.sh must run on macOS (Darwin)" >&2
  exit 1
fi

for required_file in "${ENTITLEMENTS_MAIN}" "${ENTITLEMENTS_INHERIT}" "${SCRIPT_DIR}/package-mac.sh" "${SCRIPT_DIR}/evs-sign.sh" "${SCRIPT_DIR}/verify-drm.sh"; do
  if [[ ! -f "${required_file}" ]]; then
    echo "error: required release file missing: ${required_file}" >&2
    exit 1
  fi
done

plutil -lint "${ENTITLEMENTS_MAIN}" >/dev/null
plutil -lint "${ENTITLEMENTS_INHERIT}" >/dev/null

if [[ -z "${VERSION}" ]]; then
  VERSION="$(node -p "require('${DESKTOP_DIR}/package.json').version")"
fi
if [[ -z "${BUILD_NUMBER}" ]]; then
  BUILD_NUMBER="${VERSION}"
fi

if [[ "${DRY_RUN}" -eq 0 ]]; then
  mkdir -p "${OUT_DIR}"
  OUT_DIR="$(cd "${OUT_DIR}" && pwd)"
fi

APP_PATH="${OUT_DIR}/${PRODUCT_NAME}.app"
DMG_PATH="${OUT_DIR}/${PRODUCT_NAME}-${VERSION}-${ARCH}.dmg"
EVS_RUNNER_DISPLAY=""

expand_tilde() {
  local p="$1"
  case "${p}" in
    "~") printf '%s\n' "${HOME}" ;;
    "~/"*) printf '%s/%s\n' "${HOME}" "${p#~/}" ;;
    *) printf '%s\n' "${p}" ;;
  esac
}

assert_mode_0600() {
  local target_path="$1"
  local label="$2"
  local mode=""
  if mode="$(stat -L -f '%Lp' "${target_path}" 2>/dev/null)"; then
    :
  elif mode="$(stat -L -c '%a' "${target_path}" 2>/dev/null)"; then
    :
  else
    echo "error: failed to inspect permissions on ${label}" >&2
    exit 1
  fi
  case "${mode}" in
    600|0600|400|0400) ;;
    *)
      echo "error: ${label} has insecure permissions (${mode}); expected 0600 or 0400 (not group/world readable)" >&2
      exit 1
      ;;
  esac
}

trim_cred_value() {
  local v="$1"
  v="${v%$'\r'}"
  case "${v}" in
    \"*\") v="${v#\"}"; v="${v%\"}" ;;
    \'*\') v="${v#\'}"; v="${v%\'}" ;;
  esac
  printf '%s' "${v}"
}

# Load Apple signing & notarization credentials (env vars take precedence over file values;
# never print or log secret values, key IDs, issuer IDs, personal names, or file contents).
SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-${CODESIGN_IDENTITY:-}}"
TEAM_ID="${APPLE_TEAM_ID:-}"
NOTARY_PROFILE="${KEYCHAIN_PROFILE_ARG:-${APPLE_NOTARY_PROFILE:-${NOTARY_KEYCHAIN_PROFILE:-}}}"
API_KEY_ID="${APPLE_API_KEY_ID:-${APP_STORE_CONNECT_API_KEY_ID:-}}"
API_ISSUER="${APPLE_API_ISSUER:-${APP_STORE_CONNECT_API_ISSUER_ID:-}}"
API_KEY_PATH="${APPLE_API_KEY_PATH:-${APP_STORE_CONNECT_API_KEY_PATH:-}}"
NOTARY_APPLE_ID="${APPLE_ID:-}"
NOTARY_APP_PASSWORD="${APPLE_APP_PASSWORD:-${APPLE_PASSWORD:-}}"
CREDENTIALS_LOADED_FROM=""

if [[ "${UNSIGNED}" -eq 0 ]]; then
  if [[ -z "${CREDENTIALS_FILE}" ]]; then
    XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}"
    if [[ -f "${XDG_CONFIG_DIR}/tilde/apple-credentials" ]]; then
      CREDENTIALS_FILE="${XDG_CONFIG_DIR}/tilde/apple-credentials"
    elif [[ -f "${XDG_CONFIG_DIR}/apple-credentials" ]]; then
      CREDENTIALS_FILE="${XDG_CONFIG_DIR}/apple-credentials"
    else
      CREDENTIALS_FILE="${XDG_CONFIG_DIR}/tilde/apple-credentials"
    fi
  fi
  CREDENTIALS_FILE="$(expand_tilde "${CREDENTIALS_FILE}")"

  if [[ -f "${CREDENTIALS_FILE}" ]]; then
    assert_mode_0600 "${CREDENTIALS_FILE}" "credentials file (${CREDENTIALS_FILE})"
    FILE_SIGNING_IDENTITY=""
    FILE_TEAM_ID=""
    FILE_NOTARY_PROFILE=""
    FILE_API_KEY_ID=""
    FILE_API_ISSUER=""
    FILE_API_KEY_PATH=""
    FILE_APPLE_ID=""
    FILE_APP_PASSWORD=""
    FILE_APPLE_PASSWORD=""
    while IFS= read -r raw_line || [[ -n "${raw_line}" ]]; do
      line="${raw_line%$'\r'}"
      case "${line}" in
        ""|\#*) continue ;;
      esac
      line="${line#export }"
      case "${line}" in
        *=*)
          name="${line%%=*}"
          value="$(trim_cred_value "${line#*=}")"
          case "${name}" in
            APPLE_SIGNING_IDENTITY|CODESIGN_IDENTITY) FILE_SIGNING_IDENTITY="${value}" ;;
            APPLE_TEAM_ID) FILE_TEAM_ID="${value}" ;;
            APPLE_NOTARY_PROFILE|NOTARY_KEYCHAIN_PROFILE) FILE_NOTARY_PROFILE="${value}" ;;
            APPLE_API_KEY_ID|APP_STORE_CONNECT_API_KEY_ID) FILE_API_KEY_ID="${value}" ;;
            APPLE_API_ISSUER|APP_STORE_CONNECT_API_ISSUER_ID) FILE_API_ISSUER="${value}" ;;
            APPLE_API_KEY_PATH|APP_STORE_CONNECT_API_KEY_PATH) FILE_API_KEY_PATH="${value}" ;;
            APPLE_ID) FILE_APPLE_ID="${value}" ;;
            APPLE_APP_PASSWORD) FILE_APP_PASSWORD="${value}" ;;
            APPLE_PASSWORD) FILE_APPLE_PASSWORD="${value}" ;;
            *) ;;
          esac
          ;;
      esac
    done < "${CREDENTIALS_FILE}"
    [[ -z "${FILE_APP_PASSWORD}" && -n "${FILE_APPLE_PASSWORD}" ]] && FILE_APP_PASSWORD="${FILE_APPLE_PASSWORD}"

    [[ -z "${SIGNING_IDENTITY}" && -n "${FILE_SIGNING_IDENTITY}" ]] && SIGNING_IDENTITY="${FILE_SIGNING_IDENTITY}"
    [[ -z "${TEAM_ID}" && -n "${FILE_TEAM_ID}" ]] && TEAM_ID="${FILE_TEAM_ID}"
    [[ -z "${NOTARY_PROFILE}" && -n "${FILE_NOTARY_PROFILE}" ]] && NOTARY_PROFILE="${FILE_NOTARY_PROFILE}"
    [[ -z "${API_KEY_ID}" && -n "${FILE_API_KEY_ID}" ]] && API_KEY_ID="${FILE_API_KEY_ID}"
    [[ -z "${API_ISSUER}" && -n "${FILE_API_ISSUER}" ]] && API_ISSUER="${FILE_API_ISSUER}"
    [[ -z "${API_KEY_PATH}" && -n "${FILE_API_KEY_PATH}" ]] && API_KEY_PATH="${FILE_API_KEY_PATH}"
    [[ -z "${NOTARY_APPLE_ID}" && -n "${FILE_APPLE_ID}" ]] && NOTARY_APPLE_ID="${FILE_APPLE_ID}"
    [[ -z "${NOTARY_APP_PASSWORD}" && -n "${FILE_APP_PASSWORD}" ]] && NOTARY_APP_PASSWORD="${FILE_APP_PASSWORD}"
    CREDENTIALS_LOADED_FROM="${CREDENTIALS_FILE}"
  elif [[ "${CREDENTIALS_EXPLICIT}" -eq 1 ]]; then
    echo "error: credentials file not found: ${CREDENTIALS_FILE}" >&2
    exit 1
  fi
fi

if [[ -n "${NOTARY_PROFILE}" ]]; then
  case "${NOTARY_PROFILE}" in
    -*)
      echo "error: keychain profile name cannot start with '-'" >&2
      exit 2
      ;;
  esac
fi

has_evs_cli() {
  if [[ -n "${CASTLABS_EVS_PYTHON:-}" ]]; then
    if command -v "${CASTLABS_EVS_PYTHON}" >/dev/null 2>&1 && "${CASTLABS_EVS_PYTHON}" -c "import castlabs_evs" >/dev/null 2>&1; then
      EVS_RUNNER_DISPLAY="${CASTLABS_EVS_PYTHON}"
      return 0
    fi
    return 1
  fi
  if command -v python3 >/dev/null 2>&1 && python3 -c "import castlabs_evs" >/dev/null 2>&1; then
    EVS_RUNNER_DISPLAY="python3"
    return 0
  fi
  if command -v uv >/dev/null 2>&1; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      EVS_RUNNER_DISPLAY="uv run --with castlabs-evs python"
      return 0
    fi
    if uv run --with castlabs-evs python -c "import castlabs_evs" >/dev/null 2>&1; then
      EVS_RUNNER_DISPLAY="uv run --with castlabs-evs python"
      return 0
    fi
  fi
  return 1
}

CODESIGN_KEYCHAIN_ARGS=()
CODESIGN_KEYCHAIN_DISPLAY=""
if [[ -n "${KEYCHAIN_PATH}" ]]; then
  KEYCHAIN_PATH="$(expand_tilde "${KEYCHAIN_PATH}")"
  CODESIGN_KEYCHAIN_ARGS=(--keychain "${KEYCHAIN_PATH}")
  CODESIGN_KEYCHAIN_DISPLAY="--keychain \"<APPLE_KEYCHAIN_PATH>\" "
fi

autodetect_developer_id_identity() {
  local matches
  if [[ -n "${KEYCHAIN_PATH}" ]]; then
    matches="$(security find-identity -v -p codesigning "${KEYCHAIN_PATH}" 2>/dev/null | sed -n 's/.*"Developer ID Application: \([^"]*\)".*/Developer ID Application: \1/p' || true)"
  else
    matches="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"Developer ID Application: \([^"]*\)".*/Developer ID Application: \1/p' || true)"
  fi
  local count
  count="$(printf '%s\n' "${matches}" | sed '/^$/d' | wc -l | tr -d ' ')"
  if [[ "${count}" -eq 1 ]]; then
    printf '%s\n' "${matches}" | sed '/^$/d'
  fi
}

identity_exists_in_keychain() {
  local candidate="$1"
  local identities
  if [[ -n "${KEYCHAIN_PATH}" ]]; then
    identities="$(security find-identity -v -p codesigning "${KEYCHAIN_PATH}" 2>/dev/null || true)"
  else
    identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  fi
  if printf '%s\n' "${identities}" | grep -qF "\"${candidate}\""; then
    return 0
  fi
  if [[ "${candidate}" =~ ^[0-9A-Fa-f]{40}$ ]] && printf '%s\n' "${identities}" | grep -qiF " ${candidate} "; then
    return 0
  fi
  return 1
}

run_cmd() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# Build notarytool auth argument array (never prints secrets in dry-run output).
NOTARY_AUTH_MODE="missing"
NOTARY_ARGS=()
NOTARY_DISPLAY_ARGS=()
if [[ -n "${NOTARY_PROFILE}" ]]; then
  NOTARY_AUTH_MODE="keychain-profile"
  NOTARY_ARGS=(--keychain-profile "${NOTARY_PROFILE}")
  NOTARY_DISPLAY_ARGS=(--keychain-profile "<NOTARY_KEYCHAIN_PROFILE>")
elif [[ -n "${API_KEY_ID}" && -n "${API_ISSUER}" ]]; then
  if [[ -n "${API_KEY_PATH}" ]]; then
    API_KEY_PATH="$(expand_tilde "${API_KEY_PATH}")"
  else
    API_KEY_PATH="${HOME}/.appstoreconnect/private_keys/AuthKey_${API_KEY_ID}.p8"
  fi
  NOTARY_AUTH_MODE="api-key"
  NOTARY_ARGS=(--key "${API_KEY_PATH}" --key-id "${API_KEY_ID}" --issuer "${API_ISSUER}")
  NOTARY_DISPLAY_ARGS=(--key "<APPLE_API_KEY_PATH>" --key-id "<APPLE_API_KEY_ID>" --issuer "<APPLE_API_ISSUER>")
elif [[ -n "${NOTARY_APPLE_ID}" && -n "${TEAM_ID}" && -n "${NOTARY_APP_PASSWORD}" ]]; then
  NOTARY_AUTH_MODE="apple-id"
  NOTARY_ARGS=(--apple-id "${NOTARY_APPLE_ID}" --team-id "${TEAM_ID}" --password "${NOTARY_APP_PASSWORD}")
  NOTARY_DISPLAY_ARGS=(--apple-id "<APPLE_ID>" --team-id "<APPLE_TEAM_ID>" --password "<APPLE_APP_PASSWORD>")
fi

SIGNING_IDENTITY_DISPLAY="<APPLE_SIGNING_IDENTITY>"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  MODE_LABEL="dry-run"
elif [[ "${UNSIGNED}" -eq 1 ]]; then
  MODE_LABEL="unsigned"
elif [[ "${SKIP_NOTARIZE}" -eq 1 ]]; then
  MODE_LABEL="signed-local"
else
  MODE_LABEL="signed-release"
fi

echo "==================================================================="
echo "Tilde macOS Release Pipeline"
echo "  Mode:         ${MODE_LABEL}"
echo "  Version:      ${VERSION} (build ${BUILD_NUMBER})"
echo "  Arch:         ${ARCH}"
echo "  Bundle ID:    ${BUNDLE_ID}"
echo "  App Output:   ${APP_PATH}"
if [[ "${NO_DMG}" -eq 0 ]]; then
  echo "  DMG Output:   ${DMG_PATH}"
fi
echo "==================================================================="

# Pre-flight credential & tool validation (strict in full release mode, advisory in --dry-run).
if [[ "${UNSIGNED}" -eq 0 ]]; then
  PREFLIGHT_ERRORS=0

  if [[ -n "${CREDENTIALS_LOADED_FROM}" ]]; then
    echo "==> Loaded Apple credentials from ${CREDENTIALS_LOADED_FROM}"
  fi

  if [[ "${SKIP_EVS}" -eq 0 ]]; then
    if ! has_evs_cli; then
      if [[ "${DRY_RUN}" -eq 1 ]]; then
        echo "[dry-run][warn] castlabs_evs Python package not installed for ${CASTLABS_EVS_PYTHON:-python3/uv} (required for real VMP signing)."
      else
        echo "error: castlabs_evs is required for VMP signing." >&2
        echo "       install: python3 -m pip install --user castlabs-evs" >&2
        echo "       or uv:   uv run --with castlabs-evs python -m castlabs_evs.account signup" >&2
        PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
      fi
    elif [[ "${DRY_RUN}" -eq 0 ]]; then
      echo "==> Using castLabs EVS runner: ${EVS_RUNNER_DISPLAY}"
    fi
  fi

  if [[ -z "${SIGNING_IDENTITY}" ]]; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      echo "[dry-run][warn] APPLE_SIGNING_IDENTITY is not set (placeholder will be shown in dry-run plan)."
    else
      DETECTED_IDENTITY="$(autodetect_developer_id_identity)"
      if [[ -n "${DETECTED_IDENTITY}" ]]; then
        SIGNING_IDENTITY="${DETECTED_IDENTITY}"
        echo "==> Auto-detected Developer ID signing identity from Keychain"
      else
        echo "error: APPLE_SIGNING_IDENTITY is required for signed releases." >&2
        echo "       Pass --credentials <file>, set APPLE_SIGNING_IDENTITY, or ensure exactly one Developer ID Application certificate exists in Keychain." >&2
        PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
      fi
    fi
  fi

  if [[ -n "${SIGNING_IDENTITY}" ]]; then
    if [[ -n "${TEAM_ID}" && "${SIGNING_IDENTITY}" == "Developer ID Application: "* ]]; then
      case "${SIGNING_IDENTITY}" in
        *"(${TEAM_ID})") ;;
        *)
          echo "error: APPLE_SIGNING_IDENTITY must match 'Developer ID Application: <Name> (<APPLE_TEAM_ID>)' for Apple notarization." >&2
          PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
          ;;
      esac
    fi
    if [[ "${DRY_RUN}" -eq 0 ]]; then
      if ! identity_exists_in_keychain "${SIGNING_IDENTITY}"; then
        echo "error: the keychain holds no valid signing identity matching APPLE_SIGNING_IDENTITY." >&2
        PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
      else
        echo "==> Validated Developer ID signing identity in Keychain"
      fi
    fi
  fi

  if [[ "${SKIP_NOTARIZE}" -eq 0 ]]; then
    if [[ "${NOTARY_AUTH_MODE}" == "api-key" ]]; then
      if [[ -f "${API_KEY_PATH}" ]]; then
        assert_mode_0600 "${API_KEY_PATH}" "App Store Connect API private key (.p8)"
      elif [[ "${DRY_RUN}" -eq 1 ]]; then
        echo "[dry-run][warn] App Store Connect API private key (.p8) not found at configured path."
      else
        echo "error: App Store Connect API private key (.p8) does not exist at the configured path." >&2
        PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
      fi
    elif [[ "${NOTARY_AUTH_MODE}" == "missing" ]]; then
      if [[ "${DRY_RUN}" -eq 1 ]]; then
        echo "[dry-run][warn] Apple notarization credentials not set (NOTARY_KEYCHAIN_PROFILE, App Store Connect API key, or APPLE_ID/APPLE_TEAM_ID/APPLE_APP_PASSWORD)."
        NOTARY_DISPLAY_ARGS=(--apple-id "<APPLE_ID>" --team-id "<APPLE_TEAM_ID>" --password "<APPLE_APP_PASSWORD>")
      else
        echo "error: Apple notarization credentials are missing." >&2
        echo "       Pass --credentials <file>, set NOTARY_KEYCHAIN_PROFILE / APP_STORE_CONNECT_API_KEY_ID+ISSUER_ID / APPLE_ID+TEAM_ID+APP_PASSWORD, or pass --skip-notarize." >&2
        PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
      fi
    fi
  fi

  if [[ "${PREFLIGHT_ERRORS}" -gt 0 ]]; then
    echo "error: pre-flight check failed with ${PREFLIGHT_ERRORS} missing prerequisite(s)." >&2
    echo "       Use --unsigned for a local unsigned build, or --dry-run to inspect the release plan." >&2
    exit 1
  fi
fi

# ---------------------------------------------------------------------------
# Stage 1: Build & assemble Tilde.app
# ---------------------------------------------------------------------------
echo ""
echo ">>> Stage 1/6: Assemble ${PRODUCT_NAME}.app"
PACKAGE_ARGS=(
  --arch "${ARCH}"
  --out-dir "${OUT_DIR}"
  --bundle-id "${BUNDLE_ID}"
  --version "${VERSION}"
  --build-number "${BUILD_NUMBER}"
  --no-dmg
)
if [[ "${SKIP_BUILD}" -eq 1 ]]; then
  PACKAGE_ARGS+=(--skip-build)
fi
if [[ "${UNSIGNED}" -eq 0 ]]; then
  # Leave binaries cleanly unsigned so EVS VMP runs before Apple codesign.
  PACKAGE_ARGS+=(--no-adhoc)
fi
if [[ -n "${ARM64_APP_OVERRIDE}" ]]; then
  PACKAGE_ARGS+=(--arm64-app "${ARM64_APP_OVERRIDE}")
fi
if [[ -n "${X64_APP_OVERRIDE}" ]]; then
  PACKAGE_ARGS+=(--x64-app "${X64_APP_OVERRIDE}")
fi

run_cmd bash "${SCRIPT_DIR}/package-mac.sh" "${PACKAGE_ARGS[@]}"

# ---------------------------------------------------------------------------
# Stage 2: castLabs EVS VMP Signing (STRICTLY BEFORE Apple codesign)
# ---------------------------------------------------------------------------
echo ""
echo ">>> Stage 2/6: castLabs EVS VMP Signing (before Apple codesign)"
if [[ "${UNSIGNED}" -eq 1 ]]; then
  echo "    skipped (--unsigned mode)"
elif [[ "${SKIP_EVS}" -eq 1 ]]; then
  echo "    WARNING: skipped (--skip-evs); Widevine streaming services require EVS VMP signing!"
else
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    bash "${SCRIPT_DIR}/evs-sign.sh" --dry-run "${APP_PATH}"
  else
    bash "${SCRIPT_DIR}/evs-sign.sh" "${APP_PATH}"
  fi
fi

# ---------------------------------------------------------------------------
# Stage 3: Apple Hardened Runtime Codesigning (inside-out -> Tilde.app)
# ---------------------------------------------------------------------------
echo ""
echo ">>> Stage 3/6: Apple Hardened Runtime Codesigning"

sign_apple_bundle() {
  local app="$1"
  local identity="$2"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] xattr -cr \"${app}\""
    echo "[dry-run] # 1. Sign nested .dylib libraries inside Contents/Frameworks with --options runtime --timestamp"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib\""
    echo "[dry-run] # 2. Sign nested helper executables (chrome_crashpad_handler, app_shim_loader, ShipIt)"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt\""
    echo "[dry-run] # 3. Sign embedded frameworks"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Mantle.framework\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/ReactiveObjC.framework\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Squirrel.framework\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework\""
    echo "[dry-run] # 4. Sign Helper .app bundles with Chromium/Widevine hardened runtime entitlements"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --entitlements \"${ENTITLEMENTS_INHERIT}\" --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/${PRODUCT_NAME} Helper\"*.app"
    echo "[dry-run] # 5. Sign main ${PRODUCT_NAME}.app with hardened runtime entitlements"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --entitlements \"${ENTITLEMENTS_MAIN}\" --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}\""
    echo "[dry-run] # 6. Strict deep signature verification"
    echo "[dry-run] codesign --verify --deep --strict --verbose=2 \"${app}\""
    return 0
  fi

  # Strip extended attributes (quarantine / Finder metadata) without touching VMP .sig files.
  xattr -cr "${app}"

  # 1. Sign all nested dynamic libraries inside Contents/Frameworks
  while IFS= read -r -d '' dylib; do
    codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --options runtime --sign "${identity}" "${dylib}"
  done < <(find "${app}/Contents/Frameworks" -type f -name '*.dylib' -print0)

  # 2. Sign nested helper binaries (crashpad, app_shim_loader, Squirrel ShipIt)
  for helper_bin in \
    "${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler" \
    "${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader" \
    "${app}/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"; do
    if [[ -f "${helper_bin}" ]]; then
      codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --options runtime --sign "${identity}" "${helper_bin}"
    fi
  done

  # 3. Sign frameworks
  for fw in \
    "${app}/Contents/Frameworks/Mantle.framework" \
    "${app}/Contents/Frameworks/ReactiveObjC.framework" \
    "${app}/Contents/Frameworks/Squirrel.framework" \
    "${app}/Contents/Frameworks/Electron Framework.framework"; do
    if [[ -d "${fw}" ]]; then
      codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --options runtime --sign "${identity}" "${fw}"
    fi
  done

  # 4. Sign Tilde Helper*.app bundles with Chromium/Widevine JIT & library validation entitlements
  for helper_app in "${app}/Contents/Frameworks/${PRODUCT_NAME} Helper"*.app; do
    if [[ -d "${helper_app}" ]]; then
      codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --options runtime \
        --entitlements "${ENTITLEMENTS_INHERIT}" \
        --sign "${identity}" \
        "${helper_app}"
    fi
  done

  # 5. Sign main app bundle with hardened runtime entitlements
  codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --options runtime \
    --entitlements "${ENTITLEMENTS_MAIN}" \
    --sign "${identity}" \
    "${app}"

  # 6. Verify entire bundle tree strictly
  echo "==> Verifying Apple code signature (--verify --deep --strict)"
  codesign --verify --deep --strict --verbose=2 "${app}"
}

if [[ "${UNSIGNED}" -eq 1 ]]; then
  echo "    skipped Developer ID codesign (--unsigned mode; ad-hoc signed during packaging)"
else
  sign_apple_bundle "${APP_PATH}" "${SIGNING_IDENTITY}"
fi

# ---------------------------------------------------------------------------
# Stage 4: Create & codesign compressed DMG
# ---------------------------------------------------------------------------
echo ""
if [[ "${NO_DMG}" -eq 1 ]]; then
  echo ">>> Stage 4/6: Package DMG (skipped via --no-dmg)"
else
  echo ">>> Stage 4/6: Package DMG (${DMG_PATH})"
  run_cmd bash "${SCRIPT_DIR}/package-mac.sh" \
    --dmg-only \
    --arch "${ARCH}" \
    --out-dir "${OUT_DIR}" \
    --version "${VERSION}" \
    --app "${APP_PATH}"

  if [[ "${UNSIGNED}" -eq 0 ]]; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      printf '[dry-run] codesign %s--force --timestamp --sign %q %q\n' "${CODESIGN_KEYCHAIN_DISPLAY}" "${SIGNING_IDENTITY_DISPLAY}" "${DMG_PATH}"
      printf '[dry-run] codesign --verify --verbose=2 %q\n' "${DMG_PATH}"
    else
      codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --sign "${SIGNING_IDENTITY}" "${DMG_PATH}"
      codesign --verify --verbose=2 "${DMG_PATH}"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Stage 5: Apple Notarization & Stapling
# ---------------------------------------------------------------------------
notarize_artifact() {
  local file="$1"
  local result=""
  local parsed=""
  local submission=""
  local status=""

  echo "==> Submitting $(basename "${file}") to Apple notarization service (mode: ${NOTARY_AUTH_MODE})"
  if ! result="$(xcrun notarytool submit "${file}" ${NOTARY_ARGS[@]+"${NOTARY_ARGS[@]}"} --wait --output-format json)"; then
    echo "error: xcrun notarytool submit failed for $(basename "${file}")" >&2
    if [[ -n "${result}" ]]; then
      echo "${result}" >&2
    fi
    exit 1
  fi

  parsed="$(node -e '
    const raw = require("node:fs").readFileSync(0, "utf8");
    const data = JSON.parse(raw);
    process.stdout.write(`${data.id || ""}\t${data.status || ""}`);
  ' <<< "${result}" 2>/dev/null || true)"
  submission="${parsed%%$'\t'*}"
  status="${parsed#*$'\t'}"

  if [[ "${status}" != "Accepted" ]]; then
    echo "error: Apple notary service returned '${status:-unknown}' for $(basename "${file}") (submission ${submission:-unknown}). Fetching notary log:" >&2
    if [[ -n "${submission}" ]]; then
      xcrun notarytool log "${submission}" ${NOTARY_ARGS[@]+"${NOTARY_ARGS[@]}"} >&2 || true
    fi
    exit 1
  fi

  echo "==> Apple notarization accepted $(basename "${file}") (submission ${submission})"
}

echo ""
echo ">>> Stage 5/6: Apple Notarization & Stapling"
if [[ "${UNSIGNED}" -eq 1 ]]; then
  echo "    skipped (--unsigned mode)"
elif [[ "${SKIP_NOTARIZE}" -eq 1 ]]; then
  echo "    skipped (--skip-notarize)"
elif [[ "${DRY_RUN}" -eq 1 ]]; then
  if [[ "${NO_DMG}" -eq 1 ]]; then
    printf '[dry-run] ditto -c -k --keepParent %q %q\n' "${APP_PATH}" "<temp-notarize.zip>"
    printf '[dry-run] xcrun notarytool submit %q' "<temp-notarize.zip>"
    printf ' %q' ${NOTARY_DISPLAY_ARGS[@]+"${NOTARY_DISPLAY_ARGS[@]}"}
    printf ' --wait --output-format json\n'
  else
    printf '[dry-run] xcrun notarytool submit %q' "${DMG_PATH}"
    printf ' %q' ${NOTARY_DISPLAY_ARGS[@]+"${NOTARY_DISPLAY_ARGS[@]}"}
    printf ' --wait --output-format json\n'
    printf '[dry-run] xcrun stapler staple %q\n' "${DMG_PATH}"
    printf '[dry-run] xcrun stapler validate %q\n' "${DMG_PATH}"
  fi
  printf '[dry-run] xcrun stapler staple %q\n' "${APP_PATH}"
  printf '[dry-run] xcrun stapler validate %q\n' "${APP_PATH}"
  printf '[dry-run] spctl --assess --type execute --verbose=4 %q\n' "${APP_PATH}"
  if [[ "${NO_DMG}" -eq 0 ]]; then
    printf '[dry-run] spctl --assess --type open --context context:primary-signature --verbose=4 %q\n' "${DMG_PATH}"
  fi
else
  if [[ "${NO_DMG}" -eq 1 ]]; then
    NOTARY_APP_ZIP="$(mktemp "${TMPDIR:-/tmp}/tilde-notarize-app.XXXXXX.zip")"
    rm -f "${NOTARY_APP_ZIP}"
    ditto -c -k --keepParent "${APP_PATH}" "${NOTARY_APP_ZIP}"
    notarize_artifact "${NOTARY_APP_ZIP}"
    rm -f "${NOTARY_APP_ZIP}"
    xcrun stapler staple "${APP_PATH}"
    xcrun stapler validate "${APP_PATH}"
    echo "==> Assessing Gatekeeper acceptance (spctl)"
    spctl --assess --type execute --verbose=4 "${APP_PATH}"
  else
    notarize_artifact "${DMG_PATH}"

    echo "==> Stapling notarization ticket to DMG and .app bundle"
    xcrun stapler staple "${DMG_PATH}"
    xcrun stapler validate "${DMG_PATH}"

    if ! xcrun stapler staple "${APP_PATH}"; then
      echo "==> App bundle ticket not yet published from DMG submission; notarizing zipped ${PRODUCT_NAME}.app directly"
      NOTARY_APP_ZIP="$(mktemp "${TMPDIR:-/tmp}/tilde-notarize-app.XXXXXX.zip")"
      rm -f "${NOTARY_APP_ZIP}"
      ditto -c -k --keepParent "${APP_PATH}" "${NOTARY_APP_ZIP}"
      notarize_artifact "${NOTARY_APP_ZIP}"
      rm -f "${NOTARY_APP_ZIP}"
      xcrun stapler staple "${APP_PATH}"
    fi
    xcrun stapler validate "${APP_PATH}"

    echo "==> Assessing Gatekeeper acceptance (spctl)"
    spctl --assess --type execute --verbose=4 "${APP_PATH}"
    spctl --assess --type open --context context:primary-signature --verbose=4 "${DMG_PATH}"
  fi
fi

# ---------------------------------------------------------------------------
# Stage 6: Widevine / DRM & signature verification
# ---------------------------------------------------------------------------
echo ""
echo ">>> Stage 6/6: Widevine / DRM Verification"
if [[ "${SKIP_VERIFY}" -eq 1 ]]; then
  echo "    skipped (--skip-verify)"
else
  VERIFY_ARGS=(--app "${APP_PATH}")
  if [[ "${NO_SANDBOX}" -eq 1 ]]; then
    VERIFY_ARGS+=(--no-sandbox)
  fi
  if [[ "${UNSIGNED}" -eq 0 ]]; then
    VERIFY_ARGS+=(--require-signed)
    if [[ "${SKIP_EVS}" -eq 0 ]]; then
      VERIFY_ARGS+=(--require-vmp)
    fi
    if [[ "${SKIP_NOTARIZE}" -eq 0 ]]; then
      VERIFY_ARGS+=(--require-notarized)
    fi
  fi
  run_cmd bash "${SCRIPT_DIR}/verify-drm.sh" "${VERIFY_ARGS[@]}"
fi

echo ""
echo "==================================================================="
if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "Dry-run complete. No bundles were modified or submitted."
else
  echo "Release pipeline complete!"
  echo "  App: ${APP_PATH}"
  if [[ "${NO_DMG}" -eq 0 ]]; then
    echo "  DMG: ${DMG_PATH}"
  fi
fi
echo "==================================================================="
