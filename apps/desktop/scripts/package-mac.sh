#!/usr/bin/env bash
# Tilde — reproducible macOS .app bundle & .dmg packager (castLabs ECS Electron).
#
# Assembles a standalone Tilde.app (arm64, x64, or universal2) directly from the
# workspace's castLabs ECS Electron runtime, bundling:
#   - apps/desktop/dist/              (main + preload JS, excluding *.map & tests)
#   - packages/ui/dist/               (renderer UI bundles, excluding *.map)
#   - packages/tiling-core/dist/      (layout engine runtime + CJS package.json)
#   - assets/icons/Tilde.icns         (bundle icon) & icon-512.png (dock icon)
#   - macOS Info.plist metadata       (CFBundleDisplayName=Tilde, bundle ID,
#                                      http/https URL schemes, Dark Mode, HiDPI)
#
# Usage:
#   bash apps/desktop/scripts/package-mac.sh [options]
#
# Options:
#   --arch <arm64|x64|universal>   Target architecture (default: host arch, arm64 on Apple Silicon)
#   --out-dir <dir>                Output directory (default: apps/desktop/release)
#   --bundle-id <id>               CFBundleIdentifier (default: $TILDE_BUNDLE_ID or com.tilde.browser)
#   --version <semver>             CFBundleShortVersionString (default: apps/desktop/package.json version)
#   --build-number <str>           CFBundleVersion (default: $TILDE_BUILD_NUMBER or version)
#   --skip-build                   Skip running workspace pnpm build before packaging
#   --no-dmg                       Build Tilde.app only (skip .dmg creation)
#   --dmg-only                     Create .dmg only from an existing Tilde.app (--app or <out-dir>/Tilde.app)
#   --app <path>                   Existing Tilde.app path for --dmg-only
#   --no-adhoc                     Skip ad-hoc codesigning (used before EVS VMP + Developer ID signing)
#   --arm64-app <path>             Pre-fetched arm64 castLabs Electron.app (for universal/arm64)
#   --x64-app <path>               Pre-fetched x64 castLabs Electron.app (for universal/x64)
#   -h, --help                     Show this help message
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${DESKTOP_DIR}/../.." && pwd)"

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
SKIP_BUILD=0
CREATE_DMG=1
DMG_ONLY=0
APP_OVERRIDE=""
ADHOC_SIGN=1
ARM64_APP_OVERRIDE="${CASTLABS_ELECTRON_ARM64_APP:-}"
X64_APP_OVERRIDE="${CASTLABS_ELECTRON_X64_APP:-}"

usage() {
  sed -n '2,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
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
    --no-dmg)
      CREATE_DMG=0
      shift
      ;;
    --dmg-only)
      DMG_ONLY=1
      CREATE_DMG=1
      shift
      ;;
    --app)
      APP_OVERRIDE="${2:-}"
      shift 2
      ;;
    --no-adhoc)
      ADHOC_SIGN=0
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
  echo "error: package-mac.sh must run on macOS (Darwin)" >&2
  exit 1
fi

if [[ -z "${VERSION}" ]]; then
  VERSION="$(node -p "require('${DESKTOP_DIR}/package.json').version")"
fi
if [[ -z "${BUILD_NUMBER}" ]]; then
  BUILD_NUMBER="${VERSION}"
fi

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

APP_PATH="${APP_OVERRIDE:-${OUT_DIR}/${PRODUCT_NAME}.app}"
DMG_NAME="${PRODUCT_NAME}-${VERSION}-${ARCH}.dmg"
DMG_PATH="${OUT_DIR}/${DMG_NAME}"

plist_set() {
  local plist="$1"
  local key="$2"
  local type="$3"
  local value="$4"
  if /usr/libexec/PlistBuddy -c "Print :${key}" "${plist}" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Set :${key} ${value}" "${plist}"
  else
    /usr/libexec/PlistBuddy -c "Add :${key} ${type} ${value}" "${plist}"
  fi
}

plist_del() {
  local plist="$1"
  local key="$2"
  /usr/libexec/PlistBuddy -c "Delete :${key}" "${plist}" >/dev/null 2>&1 || true
}

create_dmg() {
  local source_app="$1"
  local target_dmg="$2"
  if [[ ! -d "${source_app}" ]]; then
    echo "error: app bundle not found for DMG creation: ${source_app}" >&2
    exit 1
  fi

  local staging_dir
  staging_dir="$(mktemp -d "${TMPDIR:-/tmp}/tilde-dmg-staging.XXXXXX")"
  trap 'rm -rf "${staging_dir}"' RETURN

  echo "==> Staging DMG contents"
  ditto "${source_app}" "${staging_dir}/${PRODUCT_NAME}.app"
  ln -s /Applications "${staging_dir}/Applications"

  rm -f "${target_dmg}"
  echo "==> Creating compressed DMG: ${target_dmg}"
  hdiutil create \
    -volname "${PRODUCT_NAME} ${VERSION}" \
    -srcfolder "${staging_dir}" \
    -fs HFS+ \
    -ov \
    -format UDZO \
    -imagekey zlib-level=9 \
    "${target_dmg}" >/dev/null

  echo "==> DMG ready: ${target_dmg} ($(du -sh "${target_dmg}" | awk '{print $1}'))"
}

if [[ "${DMG_ONLY}" -eq 1 ]]; then
  create_dmg "${APP_PATH}" "${DMG_PATH}"
  exit 0
fi

# ---------------------------------------------------------------------------
# 1. Build workspace artifacts
# ---------------------------------------------------------------------------
if [[ "${SKIP_BUILD}" -eq 0 ]]; then
  echo "==> Building workspace packages (@tilde/tiling-core, @tilde/ui, @tilde/desktop)"
  pnpm --dir "${REPO_ROOT}/packages/tiling-core" build
  pnpm --dir "${REPO_ROOT}/packages/ui" build
  pnpm --dir "${DESKTOP_DIR}" build
  echo "==> Building native BLE passkey scanner (${ARCH})"
  bash "${SCRIPT_DIR}/build-ble-scanner.sh" --arch "${ARCH}"
  echo "==> Building native macOS passkey N-API addon (${ARCH})"
  bash "${SCRIPT_DIR}/build-passkey-addon.sh" --arch "${ARCH}"
  echo "==> Building native macOS translation helper (${ARCH})"
  bash "${SCRIPT_DIR}/build-translate-helper.sh" --arch "${ARCH}"
fi

for required_path in \
  "${DESKTOP_DIR}/dist/main/index.js" \
  "${DESKTOP_DIR}/dist/native/tilde-ble-scanner" \
  "${DESKTOP_DIR}/dist/native/tilde-passkey-macos.node" \
  "${DESKTOP_DIR}/dist/native/tilde-translate-helper" \
  "${REPO_ROOT}/packages/ui/dist/index.html" \
  "${REPO_ROOT}/packages/ui/dist/overlay.html" \
  "${REPO_ROOT}/packages/ui/dist/command.html" \
  "${REPO_ROOT}/packages/tiling-core/dist/index.js" \
  "${REPO_ROOT}/packages/tiling-core/dist/package.json" \
  "${REPO_ROOT}/assets/icons/Tilde.icns" \
  "${REPO_ROOT}/assets/icons/icon-512.png"; do
  if [[ ! -e "${required_path}" ]]; then
    echo "error: required build artifact missing: ${required_path}" >&2
    echo "       run without --skip-build or build workspace packages first." >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# 2. Resolve castLabs ECS Electron.app source bundle(s)
# ---------------------------------------------------------------------------
echo "==> Resolving castLabs ECS Electron runtime"
# Trigger lazy download quietly first so stdout never pollutes the resolved path.
pnpm --dir "${DESKTOP_DIR}" exec node -e "require('electron')" >/dev/null
LOCAL_ELECTRON_BIN="$(pnpm --dir "${DESKTOP_DIR}" exec node -e "process.stdout.write(require('electron'))")"
LOCAL_ELECTRON_APP="$(dirname "$(dirname "$(dirname "${LOCAL_ELECTRON_BIN}")")")"
ECS_VERSION="$(pnpm --dir "${DESKTOP_DIR}" exec node -e "process.stdout.write(require('electron/package.json').version)")"
LOCAL_ARCH="$(lipo -archs "${LOCAL_ELECTRON_BIN}")"

echo "    castLabs ECS Electron: v${ECS_VERSION} (local runtime arch: ${LOCAL_ARCH})"

fetch_castlabs_electron_app() {
  local target_arch="$1"
  local cache_root="${TMPDIR:-/tmp}/tilde-castlabs-cache/v${ECS_VERSION}-darwin-${target_arch}"
  local cached_app="${cache_root}/Electron.app"
  if [[ -d "${cached_app}" ]]; then
    echo "${cached_app}"
    return 0
  fi

  local encoded_version="${ECS_VERSION//+/%2B}"
  local zip_name="electron-v${ECS_VERSION}-darwin-${target_arch}.zip"
  local url="https://github.com/castlabs/electron-releases/releases/download/v${encoded_version}/${zip_name}"
  local zip_path="${cache_root}/${zip_name}"

  mkdir -p "${cache_root}"
  echo "==> Downloading castLabs ECS Electron (${target_arch}): ${url}" >&2
  if ! curl -fL --retry 3 -o "${zip_path}" "${url}"; then
    echo "error: failed downloading castLabs ECS ${target_arch} runtime from ${url}" >&2
    echo "       pass --${target_arch}-app /path/to/Electron.app to supply a local copy." >&2
    exit 1
  fi
  ditto -xk "${zip_path}" "${cache_root}"
  rm -f "${zip_path}"
  if [[ ! -d "${cached_app}" ]]; then
    echo "error: downloaded archive did not contain Electron.app in ${cache_root}" >&2
    exit 1
  fi
  echo "${cached_app}"
}

merge_universal_electron_apps() {
  local arm64_app="$1"
  local x64_app="$2"
  local out_app="$3"

  echo "==> Merging arm64 + x64 castLabs Electron.app into universal2 bundle"
  rm -rf "${out_app}"
  ditto "${arm64_app}" "${out_app}"

  # Copy x86_64 V8 context snapshot alongside arm64 snapshot if present.
  local x64_snap="${x64_app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/v8_context_snapshot.x86_64.bin"
  local out_fw_res="${out_app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources"
  if [[ -f "${x64_snap}" && -d "${out_fw_res}" ]]; then
    cp -f "${x64_snap}" "${out_fw_res}/v8_context_snapshot.x86_64.bin"
  fi

  # Lipo every Mach-O binary (skipping symlinks so framework structure stays intact).
  local rel_path arm_file x64_file out_file file_desc
  while IFS= read -r -d '' arm_file; do
    rel_path="${arm_file#${arm64_app}/}"
    x64_file="${x64_app}/${rel_path}"
    out_file="${out_app}/${rel_path}"
    [[ -f "${x64_file}" && ! -L "${x64_file}" ]] || continue
    file_desc="$(file -b "${arm_file}")"
    if [[ "${file_desc}" == *"Mach-O"* ]]; then
      lipo -create "${arm_file}" "${x64_file}" -output "${out_file}"
      chmod --reference="${arm_file}" "${out_file}" 2>/dev/null || chmod 0755 "${out_file}"
    fi
  done < <(find "${arm64_app}/Contents" -type f -print0)
}

rm -rf "${APP_PATH}"

if [[ "${ARCH}" == "universal" ]]; then
  if [[ -n "${ARM64_APP_OVERRIDE}" ]]; then
    ARM64_APP="${ARM64_APP_OVERRIDE}"
  elif [[ "${LOCAL_ARCH}" == "arm64" ]]; then
    ARM64_APP="${LOCAL_ELECTRON_APP}"
  else
    ARM64_APP="$(fetch_castlabs_electron_app arm64)"
  fi

  if [[ -n "${X64_APP_OVERRIDE}" ]]; then
    X64_APP="${X64_APP_OVERRIDE}"
  elif [[ "${LOCAL_ARCH}" == "x86_64" ]]; then
    X64_APP="${LOCAL_ELECTRON_APP}"
  else
    X64_APP="$(fetch_castlabs_electron_app x64)"
  fi

  merge_universal_electron_apps "${ARM64_APP}" "${X64_APP}" "${APP_PATH}"
elif [[ "${ARCH}" == "arm64" ]]; then
  if [[ -n "${ARM64_APP_OVERRIDE}" ]]; then
    SOURCE_APP="${ARM64_APP_OVERRIDE}"
  elif [[ "${LOCAL_ARCH}" == "arm64" ]]; then
    SOURCE_APP="${LOCAL_ELECTRON_APP}"
  else
    SOURCE_APP="$(fetch_castlabs_electron_app arm64)"
  fi
  echo "==> Copying arm64 castLabs Electron.app -> ${APP_PATH}"
  ditto "${SOURCE_APP}" "${APP_PATH}"
else
  if [[ -n "${X64_APP_OVERRIDE}" ]]; then
    SOURCE_APP="${X64_APP_OVERRIDE}"
  elif [[ "${LOCAL_ARCH}" == "x86_64" ]]; then
    SOURCE_APP="${LOCAL_ELECTRON_APP}"
  else
    SOURCE_APP="$(fetch_castlabs_electron_app x64)"
  fi
  echo "==> Copying x64 castLabs Electron.app -> ${APP_PATH}"
  ditto "${SOURCE_APP}" "${APP_PATH}"
fi

# ---------------------------------------------------------------------------
# 3. Brand executables, Helper bundles, and icons
# ---------------------------------------------------------------------------
echo "==> Branding executables, Helper bundles, and Tilde.icns"

mv "${APP_PATH}/Contents/MacOS/Electron" "${APP_PATH}/Contents/MacOS/${PRODUCT_NAME}"

rename_helper() {
  local suffix="$1"
  local id_suffix="$2"
  local old_name="Electron Helper${suffix}"
  local new_name="${PRODUCT_NAME} Helper${suffix}"
  local old_bundle="${APP_PATH}/Contents/Frameworks/${old_name}.app"
  local new_bundle="${APP_PATH}/Contents/Frameworks/${new_name}.app"

  if [[ ! -d "${old_bundle}" ]]; then
    return 0
  fi

  mv "${old_bundle}" "${new_bundle}"
  if [[ -f "${new_bundle}/Contents/MacOS/${old_name}" ]]; then
    mv "${new_bundle}/Contents/MacOS/${old_name}" "${new_bundle}/Contents/MacOS/${new_name}"
  fi

  local helper_plist="${new_bundle}/Contents/Info.plist"
  plist_set "${helper_plist}" "CFBundleName" "string" "${new_name}"
  plist_set "${helper_plist}" "CFBundleDisplayName" "string" "${new_name}"
  plist_set "${helper_plist}" "CFBundleExecutable" "string" "${new_name}"
  plist_set "${helper_plist}" "CFBundleIdentifier" "string" "${BUNDLE_ID}${id_suffix}"
}

rename_helper "" ".helper"
rename_helper " (GPU)" ".helper.GPU"
rename_helper " (Plugin)" ".helper.Plugin"
rename_helper " (Renderer)" ".helper.Renderer"

# Replace Electron icon and remove default Electron placeholder app.
rm -f "${APP_PATH}/Contents/Resources/electron.icns"
rm -f "${APP_PATH}/Contents/Resources/default_app.asar"
rm -f "${APP_PATH}/Contents/embedded.provisionprofile"
cp -f "${REPO_ROOT}/assets/icons/Tilde.icns" "${APP_PATH}/Contents/Resources/Tilde.icns"

# ---------------------------------------------------------------------------
# 4. Configure Info.plist metadata
# ---------------------------------------------------------------------------
echo "==> Configuring Contents/Info.plist (${BUNDLE_ID}, v${VERSION})"
INFO_PLIST="${APP_PATH}/Contents/Info.plist"

# Remove stale Electron ASAR integrity hash (default_app.asar is removed).
plist_del "${INFO_PLIST}" "ElectronAsarIntegrity"

plist_set "${INFO_PLIST}" "CFBundleName" "string" "${PRODUCT_NAME}"
plist_set "${INFO_PLIST}" "CFBundleDisplayName" "string" "${PRODUCT_NAME}"
plist_set "${INFO_PLIST}" "CFBundleExecutable" "string" "${PRODUCT_NAME}"
plist_set "${INFO_PLIST}" "CFBundleIdentifier" "string" "${BUNDLE_ID}"
plist_set "${INFO_PLIST}" "CFBundleShortVersionString" "string" "${VERSION}"
plist_set "${INFO_PLIST}" "CFBundleVersion" "string" "${BUILD_NUMBER}"
plist_set "${INFO_PLIST}" "CFBundleIconFile" "string" "Tilde.icns"
plist_set "${INFO_PLIST}" "CFBundlePackageType" "string" "APPL"
plist_set "${INFO_PLIST}" "LSApplicationCategoryType" "string" "public.app-category.productivity"
plist_set "${INFO_PLIST}" "LSMinimumSystemVersion" "string" "13.0"
plist_set "${INFO_PLIST}" "NSHighResolutionCapable" "bool" "true"
plist_set "${INFO_PLIST}" "NSRequiresAquaSystemAppearance" "bool" "false"
plist_set "${INFO_PLIST}" "NSAppearanceName" "string" "NSAppearanceNameDarkAqua"
plist_set "${INFO_PLIST}" "NSSupportsAutomaticGraphicsSwitching" "bool" "true"
plist_set "${INFO_PLIST}" "NSHumanReadableCopyright" "string" "Copyright © 2026 Tilde. All rights reserved."
plist_set "${INFO_PLIST}" "NSCameraUsageDescription" "string" "Tilde allows websites you visit to use your camera when you grant permission."
plist_set "${INFO_PLIST}" "NSMicrophoneUsageDescription" "string" "Tilde allows websites you visit to use your microphone when you grant permission."
plist_set "${INFO_PLIST}" "NSAudioCaptureUsageDescription" "string" "Tilde allows websites you visit to capture audio when you grant permission."
plist_set "${INFO_PLIST}" "NSBluetoothAlwaysUsageDescription" "string" "Tilde uses Bluetooth to connect to your phone when signing in with a passkey QR code."
plist_set "${INFO_PLIST}" "NSBluetoothPeripheralUsageDescription" "string" "Tilde uses Bluetooth to connect to your phone when signing in with a passkey QR code."
plist_set "${INFO_PLIST}" "TildeElectronVersion" "string" "${ECS_VERSION}"
plist_set "${INFO_PLIST}" "TildeTargetArch" "string" "${ARCH}"

# Allow Squirrel.Mac (NSURLSession) to read the local 127.0.0.1 loopback handoff
# while keeping App Transport Security strict (HTTPS-only) for all external hosts.
if ! /usr/libexec/PlistBuddy -c "Print :NSAppTransportSecurity" "${INFO_PLIST}" >/dev/null 2>&1; then
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity dict" "${INFO_PLIST}"
fi
plist_set "${INFO_PLIST}" "NSAppTransportSecurity:NSAllowsLocalNetworking" "bool" "true"
plist_del "${INFO_PLIST}" "NSAppTransportSecurity:NSAllowsArbitraryLoads"

# Register http & https URL schemes so macOS treats Tilde as a web browser.
plist_del "${INFO_PLIST}" "CFBundleURLTypes"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string ${BUNDLE_ID}.url" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleTypeRole string Viewer" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:LSHandlerRank string Default" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string http" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:1 string https" "${INFO_PLIST}"

# Register HTML & XHTML document viewer capabilities (macOS System Settings
# requires both public.html and public.xhtml alongside http/https to list an
# app under Desktop & Dock -> Default web browser).
plist_del "${INFO_PLIST}" "CFBundleDocumentTypes"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes array" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:0 dict" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:0:CFBundleTypeName string HTML Document" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:0:CFBundleTypeRole string Viewer" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:0:LSHandlerRank string Default" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:0:LSItemContentTypes array" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:0:LSItemContentTypes:0 string public.html" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:1 dict" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:1:CFBundleTypeName string XHTML Document" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:1:CFBundleTypeRole string Viewer" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:1:LSHandlerRank string Default" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:1:LSItemContentTypes array" "${INFO_PLIST}"
/usr/libexec/PlistBuddy -c "Add :CFBundleDocumentTypes:1:LSItemContentTypes:0 string public.xhtml" "${INFO_PLIST}"

# ---------------------------------------------------------------------------
# 5. Assemble Contents/Resources/app/ (production files only; no dev artifacts)
# ---------------------------------------------------------------------------
echo "==> Bundling application resources (excluding dev/test/sourcemap artifacts)"
APP_RES_DIR="${APP_PATH}/Contents/Resources/app"
mkdir -p \
  "${APP_RES_DIR}/dist" \
  "${APP_RES_DIR}/packages/ui/dist" \
  "${APP_RES_DIR}/node_modules/@tilde/tiling-core/dist" \
  "${APP_RES_DIR}/assets/icons"

# Write minimal production package.json (no devDependencies or dev scripts).
node -e '
const fs = require("node:fs");
const src = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const prod = {
  name: src.name,
  productName: src.productName || "Tilde",
  version: process.argv[3] || src.version,
  private: true,
  description: src.description,
  main: src.main,
  dependencies: {
    "@tilde/tiling-core": process.argv[4] || "0.1.0"
  }
};
fs.writeFileSync(process.argv[2], JSON.stringify(prod, null, 2) + "\n", "utf8");
' "${DESKTOP_DIR}/package.json" "${APP_RES_DIR}/package.json" "${VERSION}" "$(node -p "require('${REPO_ROOT}/packages/tiling-core/package.json').version")"

# Copy compiled desktop main/preload/shared JS (exclude source maps & tsbuildinfo).
rsync -a \
  --exclude='*.map' \
  --exclude='*.tsbuildinfo' \
  --exclude='*.d.ts' \
  --exclude='.DS_Store' \
  "${DESKTOP_DIR}/dist/" "${APP_RES_DIR}/dist/"

# Ensure native BLE scanner helper, macOS passkey N-API addon, and translation helper are bundled inside Contents/Resources/app/dist/native/
mkdir -p "${APP_RES_DIR}/dist/native"
cp -f "${DESKTOP_DIR}/dist/native/tilde-ble-scanner" "${APP_RES_DIR}/dist/native/tilde-ble-scanner"
chmod 0755 "${APP_RES_DIR}/dist/native/tilde-ble-scanner"
cp -f "${DESKTOP_DIR}/dist/native/tilde-passkey-macos.node" "${APP_RES_DIR}/dist/native/tilde-passkey-macos.node"
chmod 0755 "${APP_RES_DIR}/dist/native/tilde-passkey-macos.node"
cp -f "${DESKTOP_DIR}/dist/native/tilde-translate-helper" "${APP_RES_DIR}/dist/native/tilde-translate-helper"
chmod 0755 "${APP_RES_DIR}/dist/native/tilde-translate-helper"

# Copy built renderer UI bundles (exclude source maps).
rsync -a \
  --exclude='*.map' \
  --exclude='.DS_Store' \
  "${REPO_ROOT}/packages/ui/dist/" "${APP_RES_DIR}/packages/ui/dist/"

# Copy @tilde/tiling-core runtime package.json and compiled CJS dist (exclude *.d.ts & *.map).
cp -f "${REPO_ROOT}/packages/tiling-core/package.json" "${APP_RES_DIR}/node_modules/@tilde/tiling-core/package.json"
rsync -a \
  --exclude='*.d.ts' \
  --exclude='*.map' \
  --exclude='.DS_Store' \
  "${REPO_ROOT}/packages/tiling-core/dist/" "${APP_RES_DIR}/node_modules/@tilde/tiling-core/dist/"

# Copy dock icon asset expected by apps/desktop/src/main/paths.ts.
cp -f "${REPO_ROOT}/assets/icons/icon-512.png" "${APP_RES_DIR}/assets/icons/icon-512.png"

# Remove any stray Finder metadata inside the app bundle.
find "${APP_PATH}" -name '.DS_Store' -delete

# ---------------------------------------------------------------------------
# 6. Validate bundle integrity & plists
# ---------------------------------------------------------------------------
echo "==> Validating assembled bundle"
plutil -lint "${INFO_PLIST}" >/dev/null
for helper_plist in "${APP_PATH}"/Contents/Frameworks/"${PRODUCT_NAME} Helper"*.app/Contents/Info.plist; do
  [[ -f "${helper_plist}" ]] && plutil -lint "${helper_plist}" >/dev/null
done

if find "${APP_RES_DIR}" \( -name '*.map' -o -name '*.tsbuildinfo' -o -name '*.test.*' \) | grep -q .; then
  echo "error: dev/sourcemap artifacts leaked into ${APP_RES_DIR}" >&2
  exit 1
fi

# Apply ad-hoc signature for local unsigned execution on Apple Silicon unless
# disabled (--no-adhoc is passed by release-mac.sh before EVS VMP + Apple codesign).
if [[ "${ADHOC_SIGN}" -eq 1 ]]; then
  echo "==> Applying ad-hoc signature for local execution (unsigned mode)"
  codesign --force --sign - "${APP_RES_DIR}/dist/native/tilde-ble-scanner" >/dev/null
  codesign --force --sign - "${APP_RES_DIR}/dist/native/tilde-passkey-macos.node" >/dev/null
  codesign --force --sign - "${APP_RES_DIR}/dist/native/tilde-translate-helper" >/dev/null
  codesign --force --deep --sign - "${APP_PATH}" >/dev/null
  echo "    Note: ad-hoc unsigned builds omit keychain-access-groups; Touch ID WebAuthn passkeys require a signed release with --provisioning-profile."
fi

FINAL_ARCHS="$(lipo -archs "${APP_PATH}/Contents/MacOS/${PRODUCT_NAME}")"
echo "==> App bundle ready: ${APP_PATH}"
echo "    Bundle ID:    ${BUNDLE_ID}"
echo "    Version:      ${VERSION} (build ${BUILD_NUMBER})"
echo "    Arch(s):      ${FINAL_ARCHS}"
echo "    ECS Runtime:  v${ECS_VERSION}"
echo "    Size:         $(du -sh "${APP_PATH}" | awk '{print $1}')"

if [[ "${CREATE_DMG}" -eq 1 ]]; then
  create_dmg "${APP_PATH}" "${DMG_PATH}"
fi
