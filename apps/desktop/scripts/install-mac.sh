#!/usr/bin/env bash
# Tilde — build and install Tilde.app into macOS Applications.
#
# Default mode performs a signed local release build via release-mac.sh
# (EVS VMP + Developer ID Hardened Runtime, skipping Apple notarization unless
# --notarize is passed), gracefully quits any running target Tilde.app instance,
# stages the new bundle with ditto (preserving macOS symlinks, frameworks,
# xattrs, and code signatures), removes quarantine xattrs, swaps it atomically
# with rollback protection, and refreshes LaunchServices registration.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PRODUCT_NAME="Tilde"
DEFAULT_ARCH="$(uname -m)"
if [[ "${DEFAULT_ARCH}" == "x86_64" ]]; then
  DEFAULT_ARCH="x64"
fi

ARCH="${DEFAULT_ARCH}"
DEST_DIR="/Applications"
OUT_DIR="${DESKTOP_DIR}/release"
APP_OVERRIDE=""
SIGNED=1
EXPLICIT_SIGNED=0
EXPLICIT_UNSIGNED=0
NOTARIZE=0
CREDENTIALS_FILE=""
KEYCHAIN_PROFILE=""
PROVISIONING_PROFILE=""
SKIP_BUILD=0
SKIP_EVS=0
SKIP_VERIFY=0
NO_SANDBOX=0
OPEN_APP=0
NO_QUIT=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Tilde — build and install Tilde.app into macOS Applications.

Usage:
  bash apps/desktop/scripts/install-mac.sh [options]
  pnpm install:mac [-- [options]]

Default behavior:
  Builds a signed local release via release-mac.sh (EVS VMP + Developer ID
  Hardened Runtime, passing --skip-notarize unless --notarize is passed), then
  atomically installs Tilde.app into /Applications.

Options:
  --dest <dir>                   Target Applications directory (default: /Applications)
  --arch <arm64|x64|universal>   Target architecture forwarded to package/release script
                                 (default: host arch)
  --out-dir <dir>                Staging build output directory (default: apps/desktop/release)
  --signed                       Explicitly build via release-mac.sh (default;
                                 passes --skip-notarize unless --notarize is also passed)
  --unsigned                     Opt out of signing and build an unsigned local bundle via
                                 package-mac.sh (Widevine/Netflix playback requires EVS VMP)
  --notarize                     Enable Apple notarization (incompatible with --unsigned)
  --credentials <file>           Forward --credentials <file> to release-mac.sh
                                 (incompatible with --unsigned; file must have 0600/0400 perms)
  --keychain-profile <name>      Forward --keychain-profile <name> to release-mac.sh
                                 (incompatible with --unsigned)
  --provisioning-profile <path>  Forward --provisioning-profile <path> to release-mac.sh to enable
                                 Touch ID WebAuthn passkeys (incompatible with --unsigned;
                                 release-mac.sh also checks $TILDE_PROVISIONING_PROFILE and
                                 ~/.config/tilde/embedded.provisionprofile)
  --skip-evs                     Forward --skip-evs to release-mac.sh
  --skip-verify                  Forward --skip-verify to release-mac.sh
  --skip-build                   Forward --skip-build to package-mac.sh / release-mac.sh
  --no-sandbox                   Forward --no-sandbox to release-mac.sh (for CI/sandboxed verification)
  --app <path>                   Install an existing .app bundle directly without rebuilding
  --open, --launch               Open the installed Tilde.app after installation completes
  --no-quit                      Do not quit a running target Tilde.app before replacing it
  --dry-run                      Validate arguments/prerequisites and print planned steps
                                 without building, quitting apps, or modifying files
  -h, --help                     Show this help message
EOF
}

require_arg() {
  local flag="$1"
  local value="${2:-}"
  if [[ -z "${value}" || "${value}" == -* ]]; then
    echo "error: ${flag} requires a value" >&2
    usage >&2
    exit 2
  fi
}

expand_tilde() {
  local p="$1"
  case "${p}" in
    "~")
      printf '%s\n' "${HOME}"
      ;;
    "~/"*)
      printf '%s/%s\n' "${HOME}" "${p#~/}"
      ;;
    *)
      printf '%s\n' "${p}"
      ;;
  esac
}

strip_trailing_slash() {
  local p="$1"
  while [[ "${p}" != "/" && "${p}" == */ ]]; do
    p="${p%/}"
  done
  printf '%s\n' "${p}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest)
      require_arg "$1" "${2:-}"
      DEST_DIR="$2"
      shift 2
      ;;
    --arch)
      require_arg "$1" "${2:-}"
      ARCH="$2"
      shift 2
      ;;
    --out-dir)
      require_arg "$1" "${2:-}"
      OUT_DIR="$2"
      shift 2
      ;;
    --signed)
      SIGNED=1
      EXPLICIT_SIGNED=1
      shift
      ;;
    --unsigned)
      SIGNED=0
      EXPLICIT_UNSIGNED=1
      shift
      ;;
    --notarize)
      NOTARIZE=1
      shift
      ;;
    --credentials)
      require_arg "$1" "${2:-}"
      CREDENTIALS_FILE="$2"
      shift 2
      ;;
    --credentials=*)
      CREDENTIALS_FILE="${1#--credentials=}"
      shift
      ;;
    --keychain-profile)
      require_arg "$1" "${2:-}"
      KEYCHAIN_PROFILE="$2"
      shift 2
      ;;
    --keychain-profile=*)
      KEYCHAIN_PROFILE="${1#--keychain-profile=}"
      shift
      ;;
    --provisioning-profile)
      require_arg "$1" "${2:-}"
      PROVISIONING_PROFILE="$2"
      shift 2
      ;;
    --provisioning-profile=*)
      PROVISIONING_PROFILE="${1#--provisioning-profile=}"
      if [[ -z "${PROVISIONING_PROFILE}" ]]; then
        echo "error: --provisioning-profile requires a value" >&2
        usage >&2
        exit 2
      fi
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
    --skip-verify)
      SKIP_VERIFY=1
      shift
      ;;
    --no-sandbox)
      NO_SANDBOX=1
      shift
      ;;
    --app)
      require_arg "$1" "${2:-}"
      APP_OVERRIDE="$2"
      shift 2
      ;;
    --open|--launch)
      OPEN_APP=1
      shift
      ;;
    --no-quit)
      NO_QUIT=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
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

if [[ "${EXPLICIT_SIGNED}" -eq 1 && "${EXPLICIT_UNSIGNED}" -eq 1 ]]; then
  echo "error: --unsigned cannot be combined with --signed" >&2
  exit 2
fi
if [[ "${NOTARIZE}" -eq 1 && "${SIGNED}" -eq 0 ]]; then
  echo "error: --notarize cannot be combined with --unsigned" >&2
  exit 2
fi
if [[ -n "${CREDENTIALS_FILE}" && "${SIGNED}" -eq 0 ]]; then
  echo "error: --credentials cannot be combined with --unsigned" >&2
  exit 2
fi
if [[ -n "${KEYCHAIN_PROFILE}" && "${SIGNED}" -eq 0 ]]; then
  echo "error: --keychain-profile cannot be combined with --unsigned" >&2
  exit 2
fi
if [[ -n "${PROVISIONING_PROFILE}" && "${SIGNED}" -eq 0 ]]; then
  echo "error: --provisioning-profile cannot be combined with --unsigned" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: install-mac.sh must run on macOS (Darwin)" >&2
  exit 1
fi

DEST_DIR="$(strip_trailing_slash "$(expand_tilde "${DEST_DIR}")")"
OUT_DIR="$(strip_trailing_slash "$(expand_tilde "${OUT_DIR}")")"
if [[ -n "${CREDENTIALS_FILE}" ]]; then
  CREDENTIALS_FILE="$(expand_tilde "${CREDENTIALS_FILE}")"
fi
if [[ -n "${PROVISIONING_PROFILE}" ]]; then
  PROVISIONING_PROFILE="$(expand_tilde "${PROVISIONING_PROFILE}")"
fi
if [[ -n "${APP_OVERRIDE}" ]]; then
  APP_OVERRIDE="$(strip_trailing_slash "$(expand_tilde "${APP_OVERRIDE}")")"
fi

if [[ -n "${APP_OVERRIDE}" ]]; then
  if [[ ! -d "${APP_OVERRIDE}" ]]; then
    echo "error: --app bundle not found or not a directory: ${APP_OVERRIDE}" >&2
    exit 1
  fi
  if [[ ! -d "${APP_OVERRIDE}/Contents" ]]; then
    echo "error: --app path does not look like a macOS .app bundle (missing Contents/): ${APP_OVERRIDE}" >&2
    exit 1
  fi
  SOURCE_APP="$(cd "${APP_OVERRIDE}" && pwd -P)"
else
  if [[ "${SIGNED}" -eq 1 ]]; then
    if [[ ! -f "${SCRIPT_DIR}/release-mac.sh" ]]; then
      echo "error: required build script missing: ${SCRIPT_DIR}/release-mac.sh" >&2
      exit 1
    fi
  else
    if [[ ! -f "${SCRIPT_DIR}/package-mac.sh" ]]; then
      echo "error: required build script missing: ${SCRIPT_DIR}/package-mac.sh" >&2
      exit 1
    fi
  fi
  if [[ "${DRY_RUN}" -eq 0 ]]; then
    mkdir -p "${OUT_DIR}"
    OUT_DIR="$(cd "${OUT_DIR}" && pwd -P)"
  fi
  SOURCE_APP="${OUT_DIR}/${PRODUCT_NAME}.app"
fi

USER_APPLICATIONS="$(strip_trailing_slash "${HOME}/Applications")"
NEED_CREATE_DEST=0

if [[ -e "${DEST_DIR}" ]]; then
  if [[ ! -d "${DEST_DIR}" ]]; then
    echo "error: destination path exists and is not a directory: ${DEST_DIR}" >&2
    exit 1
  fi
  DEST_DIR="$(cd "${DEST_DIR}" && pwd -P)"
  if [[ ! -w "${DEST_DIR}" ]]; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      echo "[dry-run][warn] destination directory is not writable: ${DEST_DIR}"
      echo "[dry-run][warn] Use --dest ~/Applications or re-run with sudo when installing."
    else
      echo "error: destination directory is not writable: ${DEST_DIR}" >&2
      echo "       Install into your user Applications folder instead:" >&2
      echo "         pnpm install:mac -- --dest ~/Applications" >&2
      echo "       Or re-run with elevated permissions (e.g., sudo)." >&2
      exit 1
    fi
  fi
else
  if [[ "${DEST_DIR}" == "${USER_APPLICATIONS}" ]]; then
    if [[ ! -d "${HOME}" || ! -w "${HOME}" ]]; then
      if [[ "${DRY_RUN}" -eq 1 ]]; then
        echo "[dry-run][warn] cannot create ${DEST_DIR}: home directory is not writable (${HOME})"
      else
        echo "error: cannot create destination directory ${DEST_DIR}: home directory is not writable" >&2
        exit 1
      fi
    fi
    NEED_CREATE_DEST=1
  else
    echo "error: destination directory does not exist: ${DEST_DIR}" >&2
    echo "       Create it first or pass an existing directory (e.g., --dest /Applications or --dest ~/Applications)." >&2
    exit 1
  fi
fi

DEST_APP="${DEST_DIR}/${PRODUCT_NAME}.app"
if [[ -n "${APP_OVERRIDE}" && "${SOURCE_APP}" == "${DEST_APP}" ]]; then
  echo "error: source --app and destination path are identical: ${DEST_APP}" >&2
  exit 1
fi

run_cmd() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

should_register_launchservices() {
  local sys_apps="/Applications"
  local user_apps="${USER_APPLICATIONS}"
  local resolved_sys_apps="${sys_apps}"
  local resolved_user_apps="${user_apps}"
  [[ -d "${sys_apps}" ]] && resolved_sys_apps="$(cd "${sys_apps}" && pwd -P)"
  [[ -d "${user_apps}" ]] && resolved_user_apps="$(cd "${user_apps}" && pwd -P)"

  [[ "${DEST_DIR}" == "${sys_apps}" || "${DEST_DIR}" == "${resolved_sys_apps}" || \
     "${DEST_DIR}" == "${user_apps}" || "${DEST_DIR}" == "${resolved_user_apps}" ]]
}

find_running_dest_pids() {
  local exec_prefix="${DEST_APP}/Contents/MacOS/"
  local fw_prefix="${DEST_APP}/Contents/Frameworks/"
  ps -axo pid=,command= | awk -v p1="${exec_prefix}" -v p2="${fw_prefix}" '
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (index($0, p1) == 1 || index($0, p2) == 1) {
        print pid
      }
    }
  '
}

quit_running_dest_app() {
  local pids
  pids="$(find_running_dest_pids)"
  if [[ -z "${pids}" ]]; then
    return 0
  fi

  echo "==> Requesting running ${DEST_APP} to quit gracefully"
  osascript \
    -e 'on run argv' \
    -e 'tell application (item 1 of argv) to quit' \
    -e 'end run' \
    "${DEST_APP}" >/dev/null 2>&1 || true

  local attempt
  for attempt in $(seq 1 20); do
    pids="$(find_running_dest_pids)"
    if [[ -z "${pids}" ]]; then
      echo "    Running ${PRODUCT_NAME}.app exited cleanly."
      return 0
    fi
    sleep 0.25
  done

  echo "==> ${PRODUCT_NAME}.app still running; sending SIGTERM to destination instance PIDs"
  while IFS= read -r pid; do
    [[ -n "${pid}" ]] && kill -TERM "${pid}" 2>/dev/null || true
  done <<< "${pids}"

  for attempt in $(seq 1 12); do
    pids="$(find_running_dest_pids)"
    if [[ -z "${pids}" ]]; then
      echo "    Running ${PRODUCT_NAME}.app terminated."
      return 0
    fi
    sleep 0.25
  done

  echo "error: ${DEST_APP} is still running and could not be closed cleanly." >&2
  echo "       Please quit ${PRODUCT_NAME} manually and re-run this script." >&2
  exit 1
}

MODE_LABEL="signed local release build"
if [[ -n "${APP_OVERRIDE}" ]]; then
  MODE_LABEL="prebuilt app"
elif [[ "${SIGNED}" -eq 0 ]]; then
  MODE_LABEL="unsigned local build"
elif [[ "${NOTARIZE}" -eq 1 ]]; then
  MODE_LABEL="signed + notarized release build"
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  MODE_DISPLAY="dry-run (${MODE_LABEL})"
else
  MODE_DISPLAY="${MODE_LABEL}"
fi

echo "==================================================================="
echo "Tilde macOS Build & Install"
echo "  Mode:         ${MODE_DISPLAY}"
if [[ -z "${APP_OVERRIDE}" ]]; then
  echo "  Arch:         ${ARCH}"
fi
echo "  Source App:   ${SOURCE_APP}"
echo "  Destination:  ${DEST_APP}"
echo "==================================================================="

if [[ -z "${APP_OVERRIDE}" && "${SIGNED}" -eq 0 ]]; then
  echo "warning: --unsigned selected; Widevine/Netflix playback requires EVS VMP signing."
fi

# ---------------------------------------------------------------------------
# 1. Build / package Tilde.app (unless --app was provided)
# ---------------------------------------------------------------------------
if [[ -z "${APP_OVERRIDE}" ]]; then
  echo ""
  if [[ "${SIGNED}" -eq 1 ]]; then
    echo "==> Building signed ${PRODUCT_NAME}.app via release-mac.sh"
    RELEASE_ARGS=(
      --arch "${ARCH}"
      --out-dir "${OUT_DIR}"
      --no-dmg
    )
    if [[ "${SKIP_BUILD}" -eq 1 ]]; then
      RELEASE_ARGS+=(--skip-build)
    fi
    if [[ "${NOTARIZE}" -eq 0 ]]; then
      RELEASE_ARGS+=(--skip-notarize)
    fi
    if [[ -n "${CREDENTIALS_FILE}" ]]; then
      RELEASE_ARGS+=(--credentials "${CREDENTIALS_FILE}")
    fi
    if [[ -n "${KEYCHAIN_PROFILE}" ]]; then
      RELEASE_ARGS+=(--keychain-profile "${KEYCHAIN_PROFILE}")
    fi
    if [[ -n "${PROVISIONING_PROFILE}" ]]; then
      RELEASE_ARGS+=(--provisioning-profile "${PROVISIONING_PROFILE}")
    fi
    if [[ "${SKIP_EVS}" -eq 1 ]]; then
      RELEASE_ARGS+=(--skip-evs)
    fi
    if [[ "${SKIP_VERIFY}" -eq 1 ]]; then
      RELEASE_ARGS+=(--skip-verify)
    fi
    if [[ "${NO_SANDBOX}" -eq 1 ]]; then
      RELEASE_ARGS+=(--no-sandbox)
    fi
    run_cmd bash "${SCRIPT_DIR}/release-mac.sh" "${RELEASE_ARGS[@]}"
  else
    echo "==> Building ${PRODUCT_NAME}.app via package-mac.sh --no-dmg"
    PACKAGE_ARGS=(
      --arch "${ARCH}"
      --out-dir "${OUT_DIR}"
      --no-dmg
    )
    if [[ "${SKIP_BUILD}" -eq 1 ]]; then
      PACKAGE_ARGS+=(--skip-build)
    fi
    run_cmd bash "${SCRIPT_DIR}/package-mac.sh" "${PACKAGE_ARGS[@]}"
  fi

  if [[ "${DRY_RUN}" -eq 0 && ! -d "${SOURCE_APP}" ]]; then
    echo "error: expected built app bundle not found: ${SOURCE_APP}" >&2
    exit 1
  fi
fi

# ---------------------------------------------------------------------------
# 2. Ensure destination directory & quit running destination instance
# ---------------------------------------------------------------------------
if [[ "${NEED_CREATE_DEST}" -eq 1 ]]; then
  echo ""
  echo "==> Creating destination directory: ${DEST_DIR}"
  run_cmd mkdir -p "${DEST_DIR}"
  if [[ "${DRY_RUN}" -eq 0 ]]; then
    DEST_DIR="$(cd "${DEST_DIR}" && pwd -P)"
    DEST_APP="${DEST_DIR}/${PRODUCT_NAME}.app"
  fi
fi

if [[ "${NO_QUIT}" -eq 0 ]]; then
  echo ""
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] Check for running instance at ${DEST_APP}/Contents/MacOS/ and quit gracefully if active"
  else
    quit_running_dest_app
  fi
fi

# ---------------------------------------------------------------------------
# 3. Stage with ditto, clear quarantine xattrs, and swap atomically
# ---------------------------------------------------------------------------
STAGING_APP="${DEST_DIR}/.${PRODUCT_NAME}.app.staging.$$"
BACKUP_APP="${DEST_DIR}/.${PRODUCT_NAME}.app.backup.$$"

cleanup() {
  if [[ -n "${STAGING_APP}" && -e "${STAGING_APP}" ]]; then
    rm -rf "${STAGING_APP}"
  fi
  if [[ -n "${BACKUP_APP}" && -e "${BACKUP_APP}" && ! -e "${DEST_APP}" ]]; then
    mv "${BACKUP_APP}" "${DEST_APP}" 2>/dev/null || true
  fi
}

echo ""
echo "==> Installing ${PRODUCT_NAME}.app to ${DEST_APP}"
if [[ "${DRY_RUN}" -eq 1 ]]; then
  printf '[dry-run] ditto %q %q\n' "${SOURCE_APP}" "${STAGING_APP}"
  printf '[dry-run] xattr -dr com.apple.quarantine %q\n' "${STAGING_APP}"
  if [[ -e "${DEST_APP}" ]]; then
    printf '[dry-run] mv %q %q\n' "${DEST_APP}" "${BACKUP_APP}"
    printf '[dry-run] mv %q %q  # (with automatic rollback on failure)\n' "${STAGING_APP}" "${DEST_APP}"
    printf '[dry-run] rm -rf %q\n' "${BACKUP_APP}"
  else
    printf '[dry-run] mv %q %q\n' "${STAGING_APP}" "${DEST_APP}"
  fi
else
  trap cleanup EXIT

  rm -rf "${STAGING_APP}" "${BACKUP_APP}"
  echo "    Staging bundle via ditto..."
  ditto "${SOURCE_APP}" "${STAGING_APP}"

  xattr -dr com.apple.quarantine "${STAGING_APP}" 2>/dev/null || true

  if [[ -e "${DEST_APP}" ]]; then
    echo "    Replacing existing ${DEST_APP} atomically..."
    mv "${DEST_APP}" "${BACKUP_APP}"
    if ! mv "${STAGING_APP}" "${DEST_APP}"; then
      echo "error: failed to move staged bundle into place; rolling back previous ${DEST_APP}" >&2
      mv "${BACKUP_APP}" "${DEST_APP}" || true
      exit 1
    fi
    rm -rf "${BACKUP_APP}"
  else
    mv "${STAGING_APP}" "${DEST_APP}"
  fi
fi

# ---------------------------------------------------------------------------
# 4. Refresh LaunchServices registration (for /Applications & ~/Applications)
# ---------------------------------------------------------------------------
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if should_register_launchservices; then
  echo ""
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '[dry-run] %q -f %q\n' "${LSREGISTER}" "${DEST_APP}"
  elif [[ -x "${LSREGISTER}" ]]; then
    echo "==> Refreshing LaunchServices registration"
    "${LSREGISTER}" -f "${DEST_APP}" >/dev/null 2>&1 || true
  fi
fi

# ---------------------------------------------------------------------------
# 5. Summary & optional launch
# ---------------------------------------------------------------------------
if [[ "${DRY_RUN}" -eq 1 ]]; then
  if [[ "${OPEN_APP}" -eq 1 ]]; then
    echo ""
    printf '[dry-run] open -a %q\n' "${DEST_APP}"
  fi
  echo ""
  echo "==================================================================="
  echo "Dry-run complete. No files were built or modified."
  echo "==================================================================="
  exit 0
fi

INFO_PLIST="${DEST_APP}/Contents/Info.plist"
INSTALLED_VERSION="unknown"
INSTALLED_BUILD=""
INSTALLED_ARCHS="unknown"

if [[ -f "${INFO_PLIST}" ]]; then
  INSTALLED_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${INFO_PLIST}" 2>/dev/null || echo "unknown")"
  INSTALLED_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "${INFO_PLIST}" 2>/dev/null || true)"
fi

MAIN_EXEC="${DEST_APP}/Contents/MacOS/${PRODUCT_NAME}"
if [[ -f "${MAIN_EXEC}" ]]; then
  INSTALLED_ARCHS="$(lipo -archs "${MAIN_EXEC}" 2>/dev/null || echo "unknown")"
fi

if should_register_launchservices; then
  LAUNCH_HINT="open -a ${PRODUCT_NAME}"
else
  LAUNCH_HINT="open \"${DEST_APP}\""
fi

echo ""
echo "==================================================================="
echo "Installed ${PRODUCT_NAME}.app"
echo "  Path:    ${DEST_APP}"
if [[ -n "${INSTALLED_BUILD}" && "${INSTALLED_BUILD}" != "${INSTALLED_VERSION}" ]]; then
  echo "  Version: ${INSTALLED_VERSION} (build ${INSTALLED_BUILD})"
else
  echo "  Version: ${INSTALLED_VERSION}"
fi
echo "  Arch(s): ${INSTALLED_ARCHS}"
echo "  Launch:  ${LAUNCH_HINT}"
echo "==================================================================="

if [[ "${OPEN_APP}" -eq 1 ]]; then
  echo "==> Opening ${DEST_APP}"
  open -a "${DEST_APP}"
fi
