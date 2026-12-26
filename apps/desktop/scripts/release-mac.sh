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
#   --skip-build                   Pass --skip-build to package-mac.sh
#   --skip-evs                     Skip EVS VMP signing (warning: streaming DRM requires VMP!)
#   --skip-notarize                Sign locally with Developer ID but skip Apple notarization
#   --skip-verify                  Skip post-build verify-drm.sh check
#   --no-sandbox                   Pass --no-sandbox to verify-drm.sh (for CI/sandboxed runners)
#   --arm64-app <path>             Pre-fetched arm64 castLabs Electron.app
#   --x64-app <path>               Pre-fetched x64 castLabs Electron.app
#   -h, --help                     Show this help message
#
# Required environment variables (for full signed release mode):
#   APPLE_SIGNING_IDENTITY     Developer ID Application identity name or SHA-1
#                              (e.g. "Developer ID Application: Your Name (TEAMID)")
#   Notarization (choose ONE of the following):
#     1) APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD
#     2) APPLE_NOTARY_PROFILE  (keychain profile created via `xcrun notarytool store-credentials`)
#     3) APPLE_API_KEY_PATH + APPLE_API_KEY_ID + APPLE_API_ISSUER
#   castLabs EVS:
#     castlabs-evs Python package installed + logged in (`python3 -m castlabs_evs.account signup`),
#     or EVS_ACCOUNT_NAME + EVS_PASSWD set in environment.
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
SKIP_VERIFY=0
NO_SANDBOX=0
ARM64_APP_OVERRIDE="${CASTLABS_ELECTRON_ARM64_APP:-}"
X64_APP_OVERRIDE="${CASTLABS_ELECTRON_X64_APP:-}"

usage() {
  sed -n '2,43p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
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
SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-${CODESIGN_IDENTITY:-}}"
EVS_RUNNER_DISPLAY=""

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

autodetect_developer_id_identity() {
  local matches
  matches="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"Developer ID Application: \([^"]*\)".*/Developer ID Application: \1/p' || true)"
  local count
  count="$(printf '%s\n' "${matches}" | sed '/^$/d' | wc -l | tr -d ' ')"
  if [[ "${count}" -eq 1 ]]; then
    printf '%s\n' "${matches}" | sed '/^$/d'
  fi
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
if [[ -n "${APPLE_NOTARY_PROFILE:-}" ]]; then
  NOTARY_AUTH_MODE="keychain-profile"
  NOTARY_ARGS=(--keychain-profile "${APPLE_NOTARY_PROFILE}")
  NOTARY_DISPLAY_ARGS=(--keychain-profile "${APPLE_NOTARY_PROFILE}")
elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_TEAM_ID:-}" && -n "${APPLE_APP_PASSWORD:-}" ]]; then
  NOTARY_AUTH_MODE="apple-id"
  NOTARY_ARGS=(--apple-id "${APPLE_ID}" --team-id "${APPLE_TEAM_ID}" --password "${APPLE_APP_PASSWORD}")
  NOTARY_DISPLAY_ARGS=(--apple-id "${APPLE_ID}" --team-id "${APPLE_TEAM_ID}" --password "<APPLE_APP_PASSWORD>")
elif [[ -n "${APPLE_API_KEY_PATH:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
  NOTARY_AUTH_MODE="api-key"
  NOTARY_ARGS=(--key "${APPLE_API_KEY_PATH}" --key-id "${APPLE_API_KEY_ID}" --issuer "${APPLE_API_ISSUER}")
  NOTARY_DISPLAY_ARGS=(--key "${APPLE_API_KEY_PATH}" --key-id "${APPLE_API_KEY_ID}" --issuer "${APPLE_API_ISSUER}")
fi

echo "==================================================================="
echo "Tilde macOS Release Pipeline"
echo "  Mode:         $(if [[ "${DRY_RUN}" -eq 1 ]]; then echo -n "dry-run"; elif [[ "${UNSIGNED}" -eq 1 ]]; then echo -n "unsigned"; else echo -n "signed-release"; fi)"
echo "  Version:      ${VERSION} (build ${BUILD_NUMBER})"
echo "  Arch:         ${ARCH}"
echo "  Bundle ID:    ${BUNDLE_ID}"
echo "  App Output:   ${APP_PATH}"
echo "  DMG Output:   ${DMG_PATH}"
echo "==================================================================="

# Pre-flight credential & tool validation (strict in full release mode, advisory in --dry-run).
if [[ "${UNSIGNED}" -eq 0 ]]; then
  PREFLIGHT_ERRORS=0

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
      SIGNING_IDENTITY="<APPLE_SIGNING_IDENTITY>"
    else
      DETECTED_IDENTITY="$(autodetect_developer_id_identity)"
      if [[ -n "${DETECTED_IDENTITY}" ]]; then
        SIGNING_IDENTITY="${DETECTED_IDENTITY}"
        echo "==> Auto-detected Developer ID signing identity: ${SIGNING_IDENTITY}"
      else
        echo "error: APPLE_SIGNING_IDENTITY is required for signed releases." >&2
        echo "       available Developer ID identities:" >&2
        security find-identity -v -p codesigning | grep "Developer ID Application" >&2 || true
        PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
      fi
    fi
  fi

  if [[ "${SKIP_NOTARIZE}" -eq 0 && "${NOTARY_AUTH_MODE}" == "missing" ]]; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      echo "[dry-run][warn] Apple notarization credentials not set (APPLE_ID/APPLE_TEAM_ID/APPLE_APP_PASSWORD or APPLE_NOTARY_PROFILE)."
      NOTARY_DISPLAY_ARGS=(--apple-id "<APPLE_ID>" --team-id "<APPLE_TEAM_ID>" --password "<APPLE_APP_PASSWORD>")
    else
      echo "error: Apple notarization credentials are missing." >&2
      echo "       Set APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD (or APPLE_NOTARY_PROFILE, or pass --skip-notarize)." >&2
      PREFLIGHT_ERRORS=$((PREFLIGHT_ERRORS + 1))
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
    echo "[dry-run] # 1. Sign nested .dylib libraries inside Contents/Frameworks with --options runtime --timestamp"
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib\""
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib\""
    echo "[dry-run] # 2. Sign nested helper executables (chrome_crashpad_handler, app_shim_loader, ShipIt)"
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler\""
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader\""
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt\""
    echo "[dry-run] # 3. Sign embedded frameworks"
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Mantle.framework\""
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/ReactiveObjC.framework\""
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Squirrel.framework\""
    echo "[dry-run] codesign --force --timestamp --options runtime --sign \"${identity}\" \"${app}/Contents/Frameworks/Electron Framework.framework\""
    echo "[dry-run] # 4. Sign Helper .app bundles with Chromium/Widevine hardened runtime entitlements"
    echo "[dry-run] codesign --force --timestamp --options runtime --entitlements \"${ENTITLEMENTS_INHERIT}\" --sign \"${identity}\" \"${app}/Contents/Frameworks/${PRODUCT_NAME} Helper\"*.app"
    echo "[dry-run] # 5. Sign main ${PRODUCT_NAME}.app with hardened runtime entitlements"
    echo "[dry-run] codesign --force --timestamp --options runtime --entitlements \"${ENTITLEMENTS_MAIN}\" --sign \"${identity}\" \"${app}\""
    echo "[dry-run] # 6. Strict deep signature verification"
    echo "[dry-run] codesign --verify --deep --strict --verbose=2 \"${app}\""
    return 0
  fi

  # 1. Sign all nested dynamic libraries inside Contents/Frameworks
  while IFS= read -r -d '' dylib; do
    codesign --force --timestamp --options runtime --sign "${identity}" "${dylib}"
  done < <(find "${app}/Contents/Frameworks" -type f -name '*.dylib' -print0)

  # 2. Sign nested helper binaries (crashpad, app_shim_loader, Squirrel ShipIt)
  for helper_bin in \
    "${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler" \
    "${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader" \
    "${app}/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"; do
    if [[ -f "${helper_bin}" ]]; then
      codesign --force --timestamp --options runtime --sign "${identity}" "${helper_bin}"
    fi
  done

  # 3. Sign frameworks
  for fw in \
    "${app}/Contents/Frameworks/Mantle.framework" \
    "${app}/Contents/Frameworks/ReactiveObjC.framework" \
    "${app}/Contents/Frameworks/Squirrel.framework" \
    "${app}/Contents/Frameworks/Electron Framework.framework"; do
    if [[ -d "${fw}" ]]; then
      codesign --force --timestamp --options runtime --sign "${identity}" "${fw}"
    fi
  done

  # 4. Sign Tilde Helper*.app bundles with Chromium/Widevine JIT & library validation entitlements
  for helper_app in "${app}/Contents/Frameworks/${PRODUCT_NAME} Helper"*.app; do
    if [[ -d "${helper_app}" ]]; then
      codesign --force --timestamp --options runtime \
        --entitlements "${ENTITLEMENTS_INHERIT}" \
        --sign "${identity}" \
        "${helper_app}"
    fi
  done

  # 5. Sign main app bundle with hardened runtime entitlements
  codesign --force --timestamp --options runtime \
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
echo ">>> Stage 4/6: Package DMG (${DMG_PATH})"
run_cmd bash "${SCRIPT_DIR}/package-mac.sh" \
  --dmg-only \
  --arch "${ARCH}" \
  --out-dir "${OUT_DIR}" \
  --version "${VERSION}" \
  --app "${APP_PATH}"

if [[ "${UNSIGNED}" -eq 0 ]]; then
  run_cmd codesign --force --timestamp --sign "${SIGNING_IDENTITY}" "${DMG_PATH}"
  run_cmd codesign --verify --verbose=2 "${DMG_PATH}"
fi

# ---------------------------------------------------------------------------
# Stage 5: Apple Notarization & Stapling
# ---------------------------------------------------------------------------
echo ""
echo ">>> Stage 5/6: Apple Notarization & Stapling"
if [[ "${UNSIGNED}" -eq 1 ]]; then
  echo "    skipped (--unsigned mode)"
elif [[ "${SKIP_NOTARIZE}" -eq 1 ]]; then
  echo "    skipped (--skip-notarize)"
elif [[ "${DRY_RUN}" -eq 1 ]]; then
  printf '[dry-run] xcrun notarytool submit %q' "${DMG_PATH}"
  printf ' %q' "${NOTARY_DISPLAY_ARGS[@]}"
  printf ' --wait\n'
  printf '[dry-run] xcrun stapler staple %q\n' "${DMG_PATH}"
  printf '[dry-run] xcrun stapler validate %q\n' "${DMG_PATH}"
  printf '[dry-run] xcrun stapler staple %q\n' "${APP_PATH}"
else
  echo "==> Submitting DMG to Apple notarization service (mode: ${NOTARY_AUTH_MODE})"
  xcrun notarytool submit "${DMG_PATH}" "${NOTARY_ARGS[@]}" --wait

  echo "==> Stapling notarization ticket to DMG and .app bundle"
  xcrun stapler staple "${DMG_PATH}"
  xcrun stapler validate "${DMG_PATH}"
  xcrun stapler staple "${APP_PATH}" || true
  xcrun stapler validate "${APP_PATH}" || true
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
  echo "  DMG: ${DMG_PATH}"
fi
echo "==================================================================="
