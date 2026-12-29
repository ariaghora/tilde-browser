#!/usr/bin/env bash
# Tilde — sequenced macOS release pipeline:
#   1. Build & assemble Tilde.app (castLabs ECS Electron)
#   2. castLabs EVS VMP signing (MUST run BEFORE Apple codesign)
#   3. Apple Hardened Runtime codesign (inside-out dylibs/helpers/frameworks -> Tilde.app)
#   4. Package compressed Tilde-<version>-<arch>.dmg & codesign DMG
#   5. Apple notarization (xcrun notarytool submit --wait) + stapler staple
#   6. Package Squirrel.Mac update archive (.zip) & static JSON feed (releases-<arch>.json)
#   7. Widevine / DRM & signature verification (verify-drm.sh)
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
#   --provisioning-profile <path>  Optional macOS Developer ID .provisionprofile enabling Touch ID
#                                  WebAuthn passkeys (default: $TILDE_PROVISIONING_PROFILE, or
#                                  auto-discovered at ${XDG_CONFIG_HOME:-$HOME/.config}/tilde/embedded.provisionprofile)
#   --skip-build                   Pass --skip-build to package-mac.sh
#   --skip-evs                     Skip EVS VMP signing (warning: streaming DRM requires VMP!)
#   --skip-notarize                Sign locally with Developer ID but skip Apple notarization
#   --no-dmg                       Skip DMG creation (notarizes zipped Tilde.app directly;
#                                  also skips Squirrel.Mac update assets unless --update-assets is passed)
#   --update-repo <owner/repo>     GitHub repo for Squirrel.Mac update feed URLs
#                                  (default: $TILDE_GITHUB_REPO or ariaghora/tilde-browser)
#   --release-notes <text>         Release notes string for Squirrel.Mac JSON feed
#                                  (default: "Tilde v<version>")
#   --release-notes-file <path>    Read Squirrel.Mac JSON feed release notes from a file
#   --no-update-assets             Skip Squirrel.Mac .zip and releases-<arch>.json generation
#   --update-assets                Force Squirrel.Mac .zip and releases-<arch>.json generation
#                                  (even when --no-dmg is set)
#   --update-assets-only           Only generate Squirrel.Mac .zip and releases-<arch>.json from an
#                                  existing Tilde.app (optionally set via --app <path>)
#   --app <path>                   Existing Tilde.app bundle path (for --update-assets-only)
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
UPDATE_REPO="${TILDE_GITHUB_REPO:-ariaghora/tilde-browser}"
RELEASE_NOTES=""
RELEASE_NOTES_EXPLICIT=0
RELEASE_NOTES_FILE=""
UPDATE_ASSETS_MODE="auto"
EXPLICIT_UPDATE_ASSETS=0
EXPLICIT_NO_UPDATE_ASSETS=0
UPDATE_ASSETS_ONLY=0
APP_OVERRIDE=""
CREDENTIALS_FILE="${TILDE_APPLE_CREDENTIALS:-}"
CREDENTIALS_EXPLICIT=0
if [[ -n "${CREDENTIALS_FILE}" ]]; then
  CREDENTIALS_EXPLICIT=1
fi
KEYCHAIN_PATH="${APPLE_KEYCHAIN_PATH:-}"
KEYCHAIN_PROFILE_ARG=""
PROVISIONING_PROFILE="${TILDE_PROVISIONING_PROFILE:-}"
PROVISIONING_PROFILE_CLI=0
PROVISIONING_PROFILE_EXPLICIT=0
if [[ -n "${PROVISIONING_PROFILE}" ]]; then
  PROVISIONING_PROFILE_EXPLICIT=1
fi
PROVISIONING_PROFILE_SOURCE=""
WEBAUTHN_TOUCH_ID_ENABLED=0
PROFILE_TEAM_ID=""
PROFILE_APP_ID=""
WEBAUTHN_KEYCHAIN_GROUP=""
WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED=0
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
    --provisioning-profile)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
        echo "error: --provisioning-profile requires a .provisionprofile file path" >&2
        exit 2
      fi
      PROVISIONING_PROFILE="$2"
      PROVISIONING_PROFILE_CLI=1
      PROVISIONING_PROFILE_EXPLICIT=1
      shift 2
      ;;
    --provisioning-profile=*)
      PROVISIONING_PROFILE="${1#--provisioning-profile=}"
      if [[ -z "${PROVISIONING_PROFILE}" ]]; then
        echo "error: --provisioning-profile requires a .provisionprofile file path" >&2
        exit 2
      fi
      PROVISIONING_PROFILE_CLI=1
      PROVISIONING_PROFILE_EXPLICIT=1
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
    --update-repo)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --update-repo requires an owner/repo value" >&2
        exit 2
      fi
      UPDATE_REPO="$2"
      shift 2
      ;;
    --update-repo=*)
      UPDATE_REPO="${1#--update-repo=}"
      if [[ -z "${UPDATE_REPO}" ]]; then
        echo "error: --update-repo requires an owner/repo value" >&2
        exit 2
      fi
      shift
      ;;
    --release-notes)
      if [[ $# -lt 2 ]]; then
        echo "error: --release-notes requires a text value" >&2
        exit 2
      fi
      RELEASE_NOTES="$2"
      RELEASE_NOTES_EXPLICIT=1
      shift 2
      ;;
    --release-notes=*)
      RELEASE_NOTES="${1#--release-notes=}"
      RELEASE_NOTES_EXPLICIT=1
      shift
      ;;
    --release-notes-file)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --release-notes-file requires a file path" >&2
        exit 2
      fi
      RELEASE_NOTES_FILE="$2"
      shift 2
      ;;
    --release-notes-file=*)
      RELEASE_NOTES_FILE="${1#--release-notes-file=}"
      if [[ -z "${RELEASE_NOTES_FILE}" ]]; then
        echo "error: --release-notes-file requires a file path" >&2
        exit 2
      fi
      shift
      ;;
    --update-assets)
      UPDATE_ASSETS_MODE="on"
      EXPLICIT_UPDATE_ASSETS=1
      shift
      ;;
    --no-update-assets)
      UPDATE_ASSETS_MODE="off"
      EXPLICIT_NO_UPDATE_ASSETS=1
      shift
      ;;
    --update-assets-only)
      UPDATE_ASSETS_ONLY=1
      shift
      ;;
    --app)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --app requires a path to Tilde.app" >&2
        exit 2
      fi
      APP_OVERRIDE="$2"
      shift 2
      ;;
    --app=*)
      APP_OVERRIDE="${1#--app=}"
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

if [[ "${EXPLICIT_UPDATE_ASSETS}" -eq 1 && "${EXPLICIT_NO_UPDATE_ASSETS}" -eq 1 ]]; then
  echo "error: --update-assets cannot be combined with --no-update-assets" >&2
  exit 2
fi
if [[ "${UPDATE_ASSETS_ONLY}" -eq 1 && "${EXPLICIT_NO_UPDATE_ASSETS}" -eq 1 ]]; then
  echo "error: --update-assets-only cannot be combined with --no-update-assets" >&2
  exit 2
fi
if [[ "${RELEASE_NOTES_EXPLICIT}" -eq 1 && -n "${RELEASE_NOTES_FILE}" ]]; then
  echo "error: --release-notes cannot be combined with --release-notes-file" >&2
  exit 2
fi
if [[ "${PROVISIONING_PROFILE_CLI}" -eq 1 && "${UNSIGNED}" -eq 1 ]]; then
  echo "error: --provisioning-profile cannot be combined with --unsigned" >&2
  exit 2
fi
if [[ ! "${UPDATE_REPO}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "error: invalid --update-repo '${UPDATE_REPO}' (expected owner/repo)" >&2
  exit 2
fi

if [[ "${UPDATE_ASSETS_ONLY}" -eq 1 ]]; then
  BUILD_UPDATE_ASSETS=1
  NO_DMG=1
elif [[ "${UPDATE_ASSETS_MODE}" == "on" ]]; then
  BUILD_UPDATE_ASSETS=1
elif [[ "${UPDATE_ASSETS_MODE}" == "off" ]]; then
  BUILD_UPDATE_ASSETS=0
elif [[ "${NO_DMG}" -eq 1 ]]; then
  BUILD_UPDATE_ASSETS=0
else
  BUILD_UPDATE_ASSETS=1
fi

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

expand_tilde() {
  local p="$1"
  case "${p}" in
    "~") printf '%s\n' "${HOME}" ;;
    "~/"*) printf '%s/%s\n' "${HOME}" "${p#~/}" ;;
    *) printf '%s\n' "${p}" ;;
  esac
}

if [[ -n "${APP_OVERRIDE}" ]]; then
  APP_PATH="$(expand_tilde "${APP_OVERRIDE}")"
else
  APP_PATH="${OUT_DIR}/${PRODUCT_NAME}.app"
fi
DMG_PATH="${OUT_DIR}/${PRODUCT_NAME}-${VERSION}-${ARCH}.dmg"
ZIP_NAME="${PRODUCT_NAME}-${VERSION}-${ARCH}.zip"
ZIP_PATH="${OUT_DIR}/${ZIP_NAME}"
UPDATE_ZIP_URL="https://github.com/${UPDATE_REPO}/releases/download/v${VERSION}/${ZIP_NAME}"
UPDATE_FEED_FILES=()
case "${ARCH}" in
  arm64)
    UPDATE_FEED_FILES=("${OUT_DIR}/releases-arm64.json")
    ;;
  x64)
    UPDATE_FEED_FILES=("${OUT_DIR}/releases-x64.json")
    ;;
  universal)
    UPDATE_FEED_FILES=(
      "${OUT_DIR}/releases-universal.json"
      "${OUT_DIR}/releases-arm64.json"
      "${OUT_DIR}/releases-x64.json"
    )
    ;;
esac
if [[ -n "${RELEASE_NOTES_FILE}" ]]; then
  RELEASE_NOTES_FILE="$(expand_tilde "${RELEASE_NOTES_FILE}")"
  if [[ ! -f "${RELEASE_NOTES_FILE}" ]]; then
    echo "error: release notes file not found: ${RELEASE_NOTES_FILE}" >&2
    exit 1
  fi
elif [[ "${RELEASE_NOTES_EXPLICIT}" -eq 0 ]]; then
  RELEASE_NOTES="Tilde v${VERSION}"
fi
EVS_RUNNER_DISPLAY=""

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

if [[ "${UNSIGNED}" -eq 0 && "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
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

validate_provisioning_profile() {
  local profile_path="$1"
  local expected_bundle_id="$2"
  local expected_team_id="$3"

  if [[ ! -f "${profile_path}" ]]; then
    echo "error: provisioning profile not found: ${profile_path}" >&2
    exit 1
  fi

  local decoded_plist=""
  if ! decoded_plist="$(security cms -D -i "${profile_path}" 2>/dev/null)"; then
    echo "error: failed to decode provisioning profile via 'security cms -D -i': ${profile_path}" >&2
    exit 1
  fi

  local parsed=""
  if ! parsed="$(
    PROFILE_BUNDLE_ID="${expected_bundle_id}" \
    PROFILE_EXPECTED_TEAM_ID="${expected_team_id}" \
    node -e '
      const fs = require("node:fs");
      const xml = fs.readFileSync(0, "utf8");
      const expectedBundleId = (process.env.PROFILE_BUNDLE_ID || "").trim();
      const expectedTeamId = (process.env.PROFILE_EXPECTED_TEAM_ID || "").trim();

      const unescape = (s) =>
        s
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, "\"")
          .replace(/&apos;/g, "\x27");

      const extractDictBody = (source, keyName) => {
        const startRe = new RegExp(`<key>\\s*${keyName}\\s*</key>\\s*<dict>`, "i");
        const startMatch = startRe.exec(source);
        if (!startMatch) return null;
        const startIdx = startMatch.index + startMatch[0].length;
        let depth = 1;
        const tagRe = /<\/?dict\b[^>]*>/gi;
        tagRe.lastIndex = startIdx;
        let m;
        while ((m = tagRe.exec(source)) !== null) {
          if (m[0].startsWith("</")) {
            depth -= 1;
            if (depth === 0) {
              return source.slice(startIdx, m.index);
            }
          } else if (!m[0].endsWith("/>")) {
            depth += 1;
          }
        }
        return null;
      };

      const entitlementsDict = extractDictBody(xml, "Entitlements");
      const entXml = entitlementsDict !== null ? entitlementsDict : xml;

      const appIdMatch =
        /<key>\s*(?:com\.apple\.)?application-identifier\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(entXml);
      const appId = appIdMatch ? unescape(appIdMatch[1]).trim() : "";
      if (!appId || !appId.includes(".")) {
        console.error("error: provisioning profile is missing Entitlements.com.apple.application-identifier");
        process.exit(1);
      }

      const teamArrMatch = /<key>\s*TeamIdentifier\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(xml);
      let teamId = "";
      if (teamArrMatch) {
        const firstTeam = /<string>([^<]+)<\/string>/i.exec(teamArrMatch[1]);
        if (firstTeam) teamId = unescape(firstTeam[1]).trim();
      }
      if (!teamId) {
        teamId = appId.slice(0, appId.indexOf("."));
      }

      const profileBundleSuffix = appId.slice(appId.indexOf(".") + 1);
      if (profileBundleSuffix !== "*" && profileBundleSuffix !== expectedBundleId) {
        console.error(
          `error: provisioning profile application-identifier (${appId}) does not match bundle ID (${expectedBundleId})`,
        );
        process.exit(1);
      }

      if (expectedTeamId && teamId !== expectedTeamId) {
        console.error(
          `error: provisioning profile Team ID (${teamId}) does not match APPLE_TEAM_ID (${expectedTeamId})`,
        );
        process.exit(1);
      }

      const resolvedAppId = `${teamId}.${expectedBundleId}`;
      const webauthnGroup = `${teamId}.${expectedBundleId}.webauthn`;

      const kagMatch = /<key>\s*keychain-access-groups\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(entXml);
      const profileGroups = [];
      if (kagMatch) {
        const strRe = /<string>([^<]*)<\/string>/gi;
        let m;
        while ((m = strRe.exec(kagMatch[1])) !== null) {
          const g = unescape(m[1]).trim();
          if (g) profileGroups.push(g);
        }
      }

      const authorized = profileGroups.some((pattern) => {
        if (pattern === webauthnGroup) return true;
        if (pattern.endsWith(".*")) {
          const prefix = pattern.slice(0, -1);
          return webauthnGroup.startsWith(prefix) && webauthnGroup.length > prefix.length;
        }
        return false;
      });

      if (!authorized) {
        console.error(
          `error: provisioning profile keychain-access-groups (${profileGroups.join(", ") || "none"}) does not authorize ${webauthnGroup}`,
        );
        process.exit(1);
      }

      const hasWebBrowserPasskey = Boolean(
        entitlementsDict !== null &&
          /<key>\s*com\.apple\.developer\.web-browser\.public-key-credential\s*<\/key>\s*<true\s*\/>/i.test(
            entitlementsDict,
          ),
      );

      process.stdout.write(`${teamId}\t${resolvedAppId}\t${webauthnGroup}\t${hasWebBrowserPasskey ? "1" : "0"}`);
    ' <<< "${decoded_plist}"
  )"; then
    exit 1
  fi

  IFS=$'\t' read -r PROFILE_TEAM_ID PROFILE_APP_ID WEBAUTHN_KEYCHAIN_GROUP WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED <<< "${parsed}"
  WEBAUTHN_TOUCH_ID_ENABLED=1
}

generate_merged_webauthn_entitlements() {
  local base_plist="$1"
  local out_plist="$2"
  local app_id="$3"
  local keychain_group="$4"
  local web_browser_passkey_enabled="${5:-0}"

  node -e '
    const fs = require("node:fs");
    const [basePath, outPath, appId, keychainGroup, webBrowserPasskeyEnabled] = process.argv.slice(1);
    const escapeXml = (s) =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/\x27/g, "&apos;");

    const baseXml = fs.readFileSync(basePath, "utf8");
    const closeIdx = baseXml.lastIndexOf("</dict>");
    if (closeIdx === -1) {
      console.error(`error: invalid base entitlements plist (missing </dict>): ${basePath}`);
      process.exit(1);
    }
    if (
      baseXml.includes("<key>keychain-access-groups</key>") ||
      baseXml.includes("<key>com.apple.application-identifier</key>") ||
      baseXml.includes("<key>com.apple.developer.web-browser.public-key-credential</key>")
    ) {
      console.error(`error: base entitlements plist must not pre-declare keychain-access-groups, com.apple.application-identifier, or com.apple.developer.web-browser.public-key-credential: ${basePath}`);
      process.exit(1);
    }
    const injectedLines = [
      "  <!-- Provisioning-profile-backed Touch ID WebAuthn entitlements (injected conditionally by release-mac.sh). -->",
      "  <key>com.apple.application-identifier</key>",
      `  <string>${escapeXml(appId)}</string>`,
      "  <key>keychain-access-groups</key>",
      "  <array>",
      `    <string>${escapeXml(keychainGroup)}</string>`,
      "  </array>",
    ];
    if (webBrowserPasskeyEnabled === "1") {
      injectedLines.push(
        "  <!-- Managed Web Browser Passkey entitlement (auto-detected from embedded.provisionprofile). -->",
        "  <key>com.apple.developer.web-browser.public-key-credential</key>",
        "  <true/>",
      );
    }
    const injected = injectedLines.join("\n") + "\n";
    const merged = baseXml.slice(0, closeIdx) + injected + baseXml.slice(closeIdx);
    fs.writeFileSync(outPath, merged, "utf8");
  ' "${base_plist}" "${out_plist}" "${app_id}" "${keychain_group}" "${web_browser_passkey_enabled}"

  plutil -lint "${out_plist}" >/dev/null
}

if [[ "${UNSIGNED}" -eq 0 && "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
  if [[ -z "${PROVISIONING_PROFILE}" ]]; then
    XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}"
    if [[ -f "${XDG_CONFIG_DIR}/tilde/embedded.provisionprofile" ]]; then
      PROVISIONING_PROFILE="${XDG_CONFIG_DIR}/tilde/embedded.provisionprofile"
      PROVISIONING_PROFILE_SOURCE="auto-discovered"
    fi
  else
    PROVISIONING_PROFILE_SOURCE="explicit"
  fi

  if [[ -n "${PROVISIONING_PROFILE}" ]]; then
    PROVISIONING_PROFILE="$(expand_tilde "${PROVISIONING_PROFILE}")"
    validate_provisioning_profile "${PROVISIONING_PROFILE}" "${BUNDLE_ID}" "${TEAM_ID}"
  fi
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
elif [[ "${UPDATE_ASSETS_ONLY}" -eq 1 ]]; then
  MODE_LABEL="update-assets-only"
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
if [[ "${UNSIGNED}" -eq 1 ]]; then
  echo "  Touch ID Passkeys: disabled (--unsigned mode; requires signed build + --provisioning-profile)"
elif [[ "${WEBAUTHN_TOUCH_ID_ENABLED}" -eq 1 ]]; then
  echo "  Touch ID Passkeys: enabled (${WEBAUTHN_KEYCHAIN_GROUP}; profile ${PROVISIONING_PROFILE_SOURCE}: ${PROVISIONING_PROFILE})"
  if [[ "${WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED}" -eq 1 ]]; then
    echo "  Web Browser Passkey entitlement (iCloud Keychain Touch ID): ENABLED from provisioning profile"
  else
    echo "  Web Browser Passkey entitlement (iCloud Keychain Touch ID): omitted (not in provisioning profile; local Touch ID + Hybrid QR mode active)"
  fi
elif [[ "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
  echo "  Touch ID Passkeys: disabled (no provisioning profile; pass --provisioning-profile <path> to enable)"
fi
if [[ "${NO_DMG}" -eq 0 ]]; then
  echo "  DMG Output:   ${DMG_PATH}"
fi
if [[ "${BUILD_UPDATE_ASSETS}" -eq 1 ]]; then
  echo "  Update ZIP:   ${ZIP_PATH}"
  echo "  Update Repo:  ${UPDATE_REPO}"
  for feed_path in "${UPDATE_FEED_FILES[@]}"; do
    echo "  Update Feed:  ${feed_path}"
  done
fi
echo "==================================================================="

# Pre-flight credential & tool validation (strict in full release mode, advisory in --dry-run).
if [[ "${UNSIGNED}" -eq 0 && "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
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

if [[ "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
# ---------------------------------------------------------------------------
# Stage 1: Build & assemble Tilde.app
# ---------------------------------------------------------------------------
echo ""
echo ">>> Stage 1/7: Assemble ${PRODUCT_NAME}.app"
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
echo ">>> Stage 2/7: castLabs EVS VMP Signing (before Apple codesign)"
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
echo ">>> Stage 3/7: Apple Hardened Runtime Codesigning"

sign_apple_bundle() {
  local app="$1"
  local identity="$2"
  local main_entitlements="${ENTITLEMENTS_MAIN}"
  local temp_entitlements=""
  trap 'if [[ -n "${temp_entitlements:-}" ]]; then rm -f "${temp_entitlements}"; fi' RETURN

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    if [[ "${WEBAUTHN_TOUCH_ID_ENABLED}" -eq 1 ]]; then
      echo "[dry-run] # 0. Embed Developer ID provisioning profile & generate merged Touch ID WebAuthn entitlements"
      echo "[dry-run] cp -f \"${PROVISIONING_PROFILE}\" \"${app}/Contents/embedded.provisionprofile\""
      if [[ "${WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED}" -eq 1 ]]; then
        echo "[dry-run] # Merge ${ENTITLEMENTS_MAIN} + com.apple.application-identifier=${PROFILE_APP_ID} + keychain-access-groups=[${WEBAUTHN_KEYCHAIN_GROUP}] + com.apple.developer.web-browser.public-key-credential=true -> <temp-merged-entitlements.plist>"
      else
        echo "[dry-run] # Merge ${ENTITLEMENTS_MAIN} + com.apple.application-identifier=${PROFILE_APP_ID} + keychain-access-groups=[${WEBAUTHN_KEYCHAIN_GROUP}] -> <temp-merged-entitlements.plist>"
        echo "[dry-run] # Note: com.apple.developer.web-browser.public-key-credential omitted (not in provisioning profile; local Touch ID + Hybrid QR mode active)"
      fi
      main_entitlements="<temp-merged-entitlements.plist>"
    else
      echo "[dry-run] # Note: Touch ID WebAuthn passkeys disabled (no --provisioning-profile supplied; using base ${ENTITLEMENTS_MAIN} without keychain-access-groups)"
    fi
    echo "[dry-run] xattr -cr \"${app}\""
    echo "[dry-run] # 1. Sign nested .dylib libraries inside Contents/Frameworks with --options runtime --timestamp"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib\""
    echo "[dry-run] # 2. Sign nested helper executables & native addons (chrome_crashpad_handler, app_shim_loader, ShipIt, tilde-ble-scanner, tilde-passkey-macos.node, tilde-translate-helper)"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Resources/app/dist/native/tilde-ble-scanner\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Resources/app/dist/native/tilde-passkey-macos.node\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Resources/app/dist/native/tilde-translate-helper\""
    echo "[dry-run] # 3. Sign embedded frameworks"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Mantle.framework\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/ReactiveObjC.framework\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Squirrel.framework\""
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/Electron Framework.framework\""
    echo "[dry-run] # 4. Sign Helper .app bundles with Chromium/Widevine hardened runtime entitlements"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --entitlements \"${ENTITLEMENTS_INHERIT}\" --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}/Contents/Frameworks/${PRODUCT_NAME} Helper\"*.app"
    echo "[dry-run] # 5. Sign main ${PRODUCT_NAME}.app with hardened runtime entitlements"
    echo "[dry-run] codesign ${CODESIGN_KEYCHAIN_DISPLAY}--force --timestamp --options runtime --entitlements \"${main_entitlements}\" --sign \"${SIGNING_IDENTITY_DISPLAY}\" \"${app}\""
    echo "[dry-run] # 6. Strict deep signature verification"
    echo "[dry-run] codesign --verify --deep --strict --verbose=2 \"${app}\""
    return 0
  fi

  if [[ "${WEBAUTHN_TOUCH_ID_ENABLED}" -eq 1 ]]; then
    echo "==> Embedding provisioning profile for Touch ID WebAuthn (${WEBAUTHN_KEYCHAIN_GROUP})"
    if [[ "${WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED}" -eq 1 ]]; then
      echo "==> Web Browser Passkey entitlement (iCloud Keychain Touch ID): ENABLED from provisioning profile"
    else
      echo "==> Web Browser Passkey entitlement (iCloud Keychain Touch ID): omitted (not in provisioning profile; local Touch ID + Hybrid QR mode active)"
    fi
    cp -f "${PROVISIONING_PROFILE}" "${app}/Contents/embedded.provisionprofile"
    temp_entitlements="$(mktemp "${TMPDIR:-/tmp}/tilde-entitlements-webauthn.XXXXXX.plist")"
    generate_merged_webauthn_entitlements \
      "${ENTITLEMENTS_MAIN}" \
      "${temp_entitlements}" \
      "${PROFILE_APP_ID}" \
      "${WEBAUTHN_KEYCHAIN_GROUP}" \
      "${WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED}"
    main_entitlements="${temp_entitlements}"
  else
    rm -f "${app}/Contents/embedded.provisionprofile"
    echo "==> Touch ID WebAuthn passkeys disabled in this build (pass --provisioning-profile <path> to enable)"
  fi

  # Strip extended attributes (quarantine / Finder metadata) without touching VMP .sig files.
  xattr -cr "${app}"

  # 1. Sign all nested dynamic libraries inside Contents/Frameworks
  while IFS= read -r -d '' dylib; do
    codesign ${CODESIGN_KEYCHAIN_ARGS[@]+"${CODESIGN_KEYCHAIN_ARGS[@]}"} --force --timestamp --options runtime --sign "${identity}" "${dylib}"
  done < <(find "${app}/Contents/Frameworks" -type f -name '*.dylib' -print0)

  # 2. Sign nested helper binaries & native addons (crashpad, app_shim_loader, Squirrel ShipIt, native BLE scanner, native passkey addon, native translation helper)
  for helper_bin in \
    "${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler" \
    "${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader" \
    "${app}/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt" \
    "${app}/Contents/Resources/app/dist/native/tilde-ble-scanner" \
    "${app}/Contents/Resources/app/dist/native/tilde-passkey-macos.node" \
    "${app}/Contents/Resources/app/dist/native/tilde-translate-helper"; do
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
    --entitlements "${main_entitlements}" \
    --sign "${identity}" \
    "${app}"

  # 6. Verify entire bundle tree strictly
  echo "==> Verifying Apple code signature (--verify --deep --strict)"
  codesign --verify --deep --strict --verbose=2 "${app}"

  if [[ "${WEBAUTHN_TOUCH_ID_ENABLED}" -eq 1 ]]; then
    echo "==> Touch ID WebAuthn passkeys enabled in signed bundle (${WEBAUTHN_KEYCHAIN_GROUP})"
  fi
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
  echo ">>> Stage 4/7: Package DMG (skipped via --no-dmg)"
else
  echo ">>> Stage 4/7: Package DMG (${DMG_PATH})"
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
echo ">>> Stage 5/7: Apple Notarization & Stapling"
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
fi

# ---------------------------------------------------------------------------
# Stage 6: Squirrel.Mac Update Archive (.zip) & Static JSON Feed
# (MUST run AFTER Stage 5 notarization & stapling so the .zip wraps the
#  final EVS VMP-signed, Apple Developer ID codesigned, stapled Tilde.app)
# ---------------------------------------------------------------------------
build_squirrel_update_assets() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '[dry-run] ditto -c -k --keepParent %q %q\n' "${APP_PATH}" "${ZIP_PATH}"
    local feed_path
    for feed_path in "${UPDATE_FEED_FILES[@]}"; do
      printf '[dry-run] write & validate Squirrel.Mac JSON feed %q (url=%s)\n' "${feed_path}" "${UPDATE_ZIP_URL}"
    done
    return 0
  fi

  if [[ ! -d "${APP_PATH}" ]]; then
    echo "error: app bundle not found for Squirrel.Mac update archive: ${APP_PATH}" >&2
    exit 1
  fi

  echo "==> Creating Squirrel.Mac update archive (${ZIP_NAME})"
  rm -f "${ZIP_PATH}"
  ditto -c -k --keepParent "${APP_PATH}" "${ZIP_PATH}"

  if [[ ! -s "${ZIP_PATH}" ]]; then
    echo "error: Squirrel.Mac update archive was not created or is empty: ${ZIP_PATH}" >&2
    exit 1
  fi

  echo "==> Generating and validating Squirrel.Mac static JSON feed(s)"
  TILDE_UPDATE_VERSION="${VERSION}" \
  TILDE_UPDATE_URL="${UPDATE_ZIP_URL}" \
  TILDE_UPDATE_NOTES="${RELEASE_NOTES}" \
  TILDE_UPDATE_NOTES_FILE="${RELEASE_NOTES_FILE}" \
  node -e '
    const fs = require("node:fs");
    const version = process.env.TILDE_UPDATE_VERSION || "";
    const url = process.env.TILDE_UPDATE_URL || "";
    const notesFile = process.env.TILDE_UPDATE_NOTES_FILE || "";
    const rawNotes = notesFile
      ? fs.readFileSync(notesFile, "utf8").trim()
      : (process.env.TILDE_UPDATE_NOTES ?? "");
    const notes = rawNotes || `Tilde v${version}`;
    const pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const feedPaths = process.argv.slice(1);

    if (!version || !url || feedPaths.length === 0) {
      console.error("error: missing required inputs for Squirrel.Mac JSON feed generation");
      process.exit(1);
    }

    const payload = {
      currentRelease: version,
      releases: [
        {
          version,
          updateTo: {
            version,
            pub_date: pubDate,
            notes,
            name: `Tilde ${version}`,
            url,
          },
        },
      ],
    };

    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const isoUtcRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

    for (const feedPath of feedPaths) {
      fs.writeFileSync(feedPath, serialized, "utf8");
      const parsed = JSON.parse(fs.readFileSync(feedPath, "utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.currentRelease !== version ||
        !Array.isArray(parsed.releases) ||
        parsed.releases.length !== 1
      ) {
        throw new Error(`Invalid Squirrel.Mac feed root schema in ${feedPath}`);
      }
      const entry = parsed.releases[0];
      if (
        !entry ||
        entry.version !== version ||
        !entry.updateTo ||
        entry.updateTo.version !== version ||
        typeof entry.updateTo.pub_date !== "string" ||
        !isoUtcRe.test(entry.updateTo.pub_date) ||
        typeof entry.updateTo.notes !== "string" ||
        entry.updateTo.name !== `Tilde ${version}` ||
        entry.updateTo.url !== url
      ) {
        throw new Error(`Invalid Squirrel.Mac feed entry schema in ${feedPath}`);
      }
    }
  ' "${UPDATE_FEED_FILES[@]}"
}

echo ""
if [[ "${BUILD_UPDATE_ASSETS}" -eq 0 ]]; then
  if [[ "${UPDATE_ASSETS_MODE}" == "off" ]]; then
    echo ">>> Stage 6/7: Package Squirrel.Mac Update Assets (skipped via --no-update-assets)"
  else
    echo ">>> Stage 6/7: Package Squirrel.Mac Update Assets (skipped via --no-dmg; pass --update-assets to enable)"
  fi
else
  echo ">>> Stage 6/7: Package Squirrel.Mac Update Assets (${ZIP_NAME})"
  build_squirrel_update_assets
fi

# ---------------------------------------------------------------------------
# Stage 7: Widevine / DRM & signature verification
# ---------------------------------------------------------------------------
if [[ "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
echo ""
echo ">>> Stage 7/7: Widevine / DRM Verification"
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
fi

echo ""
echo "==================================================================="
if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "Dry-run complete. No bundles were modified or submitted."
else
  echo "Release pipeline complete!"
  echo "  App: ${APP_PATH}"
  if [[ "${NO_DMG}" -eq 0 && "${UPDATE_ASSETS_ONLY}" -eq 0 ]]; then
    echo "  DMG: ${DMG_PATH}"
  fi
  if [[ "${BUILD_UPDATE_ASSETS}" -eq 1 ]]; then
    echo "  ZIP: ${ZIP_PATH}"
    for feed_path in "${UPDATE_FEED_FILES[@]}"; do
      echo "  Feed: ${feed_path}"
    done
  fi
fi
echo "==================================================================="
