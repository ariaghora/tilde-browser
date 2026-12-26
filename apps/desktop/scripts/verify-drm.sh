#!/usr/bin/env bash
# Tilde — Widevine CDM, castLabs EVS VMP, Apple signing & EME verification script.
#
# Verifies:
#   1. Packaged bundle Info.plist metadata & castLabs ECS runtime (when given --app)
#   2. castLabs EVS VMP signature status (.sig sidecars + castlabs_evs.vmp verify-pkg)
#   3. Apple codesign, Hardened Runtime entitlements (JIT + disable-library-validation),
#      Gatekeeper (spctl), and notarization stapler status
#   4. Live runtime Widevine CDM readiness (`components.whenReady()`), `components.status()`,
#      and EME `navigator.requestMediaKeySystemAccess('com.widevine.alpha')` + `createMediaKeys()`
#
# Usage:
#   bash apps/desktop/scripts/verify-drm.sh [options]
#
# Options:
#   --app <path>          Path to packaged Tilde.app (default: apps/desktop/release/Tilde.app if present)
#   --dev                 Verify dev build via `pnpm --dir apps/desktop exec electron . --verify-drm`
#   --no-sandbox          Pass --no-sandbox when launching Electron (useful inside CI/sandboxes)
#   --require-vmp         Fail unless castLabs EVS VMP signature verifies cleanly
#   --require-signed      Fail unless Apple Developer ID Hardened Runtime signature & entitlements pass
#   --require-notarized   Fail unless Apple notarization ticket (stapler) validates
#   --json                Emit the raw JSON verification report at the end
#   -h, --help            Show this help message
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

APP_PATH=""
DEV_MODE=0
NO_SANDBOX=0
REQUIRE_VMP=0
REQUIRE_SIGNED=0
REQUIRE_NOTARIZED=0
PRINT_JSON=0
EVS_CMD=()
EVS_CMD_DISPLAY=""

resolve_evs_cmd() {
  if [[ -n "${CASTLABS_EVS_PYTHON:-}" ]]; then
    if command -v "${CASTLABS_EVS_PYTHON}" >/dev/null 2>&1 && "${CASTLABS_EVS_PYTHON}" -c "import castlabs_evs" >/dev/null 2>&1; then
      EVS_CMD=("${CASTLABS_EVS_PYTHON}")
      EVS_CMD_DISPLAY="${CASTLABS_EVS_PYTHON}"
      return 0
    fi
    return 1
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
  return 1
}

usage() {
  sed -n '2,23p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      APP_PATH="${2:-}"
      shift 2
      ;;
    --dev)
      DEV_MODE=1
      shift
      ;;
    --no-sandbox)
      NO_SANDBOX=1
      shift
      ;;
    --require-vmp)
      REQUIRE_VMP=1
      shift
      ;;
    --require-signed)
      REQUIRE_SIGNED=1
      shift
      ;;
    --require-notarized)
      REQUIRE_NOTARIZED=1
      shift
      ;;
    --json)
      PRINT_JSON=1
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

if [[ "${DEV_MODE}" -eq 0 && -z "${APP_PATH}" ]]; then
  if [[ -d "${DESKTOP_DIR}/release/Tilde.app" ]]; then
    APP_PATH="${DESKTOP_DIR}/release/Tilde.app"
  else
    DEV_MODE=1
  fi
fi

FAILURES=0

pass() { printf '  [PASS] %s\n' "$1"; }
warn() { printf '  [WARN] %s\n' "$1"; }
fail() { printf '  [FAIL] %s\n' "$1"; FAILURES=$((FAILURES + 1)); }

echo "==================================================================="
echo "Tilde Widevine / DRM & Release Verification"
if [[ "${DEV_MODE}" -eq 1 ]]; then
  echo "  Target: dev workspace (${DESKTOP_DIR})"
else
  echo "  Target: ${APP_PATH}"
fi
echo "==================================================================="

# ---------------------------------------------------------------------------
# 1. Packaged App Bundle, VMP Signature & Apple Signing Checks
# ---------------------------------------------------------------------------
VMP_STATUS="skipped-dev"
CODESIGN_STATUS="skipped-dev"
NOTARIZATION_STATUS="skipped-dev"

if [[ "${DEV_MODE}" -eq 0 ]]; then
  if [[ ! -d "${APP_PATH}" ]]; then
    echo "error: app bundle not found: ${APP_PATH}" >&2
    exit 1
  fi

  echo ""
  echo "1) Bundle Metadata"
  INFO_PLIST="${APP_PATH}/Contents/Info.plist"
  if plutil -lint "${INFO_PLIST}" >/dev/null 2>&1; then
    DISPLAY_NAME="$(/usr/libexec/PlistBuddy -c "Print :CFBundleDisplayName" "${INFO_PLIST}" 2>/dev/null || echo "")"
    BUNDLE_ID="$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "${INFO_PLIST}" 2>/dev/null || echo "")"
    BUNDLE_VER="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${INFO_PLIST}" 2>/dev/null || echo "")"
    ICON_FILE="$(/usr/libexec/PlistBuddy -c "Print :CFBundleIconFile" "${INFO_PLIST}" 2>/dev/null || echo "")"
    pass "Info.plist valid (DisplayName=${DISPLAY_NAME}, BundleID=${BUNDLE_ID}, Version=${BUNDLE_VER}, Icon=${ICON_FILE})"
  else
    fail "Info.plist failed plutil validation"
  fi

  if [[ -f "${APP_PATH}/Contents/Resources/Tilde.icns" ]]; then
    pass "Tilde.icns embedded in Contents/Resources/"
  else
    fail "Contents/Resources/Tilde.icns is missing"
  fi

  echo ""
  echo "2) castLabs EVS VMP Signature"
  SIG_COUNT="$(find "${APP_PATH}" -name '*.sig' 2>/dev/null | wc -l | tr -d ' ')"
  if resolve_evs_cmd; then
    NORMALIZED_APP_PATH="${APP_PATH%/}"
    if [[ "${NORMALIZED_APP_PATH}" == *.app ]]; then
      EVS_VERIFY_ARGS=(-H "$(basename "${NORMALIZED_APP_PATH}" .app)" "$(dirname "${NORMALIZED_APP_PATH}")")
    else
      EVS_VERIFY_ARGS=("${NORMALIZED_APP_PATH}")
    fi
    if "${EVS_CMD[@]}" -m castlabs_evs.vmp verify-pkg "${EVS_VERIFY_ARGS[@]}" >/dev/null 2>&1; then
      VMP_STATUS="verified"
      pass "castLabs EVS VMP signature verified (${SIG_COUNT} .sig files, via ${EVS_CMD_DISPLAY})"
    else
      VMP_STATUS="unsigned-or-invalid"
      if [[ "${REQUIRE_VMP}" -eq 1 ]]; then
        fail "castLabs EVS VMP signature missing or invalid (${SIG_COUNT} .sig files)"
      else
        warn "castLabs EVS VMP signature not present (${SIG_COUNT} .sig files — run evs-sign.sh before Apple codesign for streaming DRM)"
      fi
    fi
  else
    if [[ "${SIG_COUNT}" -gt 0 ]]; then
      VMP_STATUS="sig-files-present-cli-missing"
      if [[ "${REQUIRE_VMP}" -eq 1 ]]; then
        fail "Found ${SIG_COUNT} .sig files, but castlabs_evs CLI is not installed to cryptographically verify them"
      else
        warn "Found ${SIG_COUNT} VMP .sig files, but castlabs_evs CLI is not available via python3 or uv"
      fi
    else
      VMP_STATUS="unsigned"
      if [[ "${REQUIRE_VMP}" -eq 1 ]]; then
        fail "No VMP .sig files found and castlabs_evs CLI not installed"
      else
        warn "Unsigned for VMP (0 .sig files; expected in --unsigned local builds)"
      fi
    fi
  fi

  echo ""
  echo "3) Apple Codesign, Hardened Runtime Entitlements & Notarization"
  CS_INFO="$(codesign -dvvv "${APP_PATH}" 2>&1 || true)"
  if codesign --verify --deep --strict "${APP_PATH}" >/dev/null 2>&1; then
    if echo "${CS_INFO}" | grep -q "Signature=adhoc"; then
      CODESIGN_STATUS="adhoc"
      if [[ "${REQUIRE_SIGNED}" -eq 1 ]]; then
        fail "Bundle is only ad-hoc signed (Developer ID + Hardened Runtime required)"
      else
        warn "Bundle is ad-hoc signed (valid for local testing; Developer ID required for release)"
      fi
    else
      AUTHORITY="$(echo "${CS_INFO}" | grep '^Authority=' | head -n 1 || echo 'Authority=unknown')"
      HAS_RUNTIME="$(echo "${CS_INFO}" | grep -E 'flags=.*runtime' || true)"
      ENTITLEMENTS_XML="$(codesign -d --entitlements - --xml "${APP_PATH}" 2>/dev/null || true)"
      if [[ -n "${HAS_RUNTIME}" ]] \
        && echo "${ENTITLEMENTS_XML}" | grep -q "com.apple.security.cs.allow-jit" \
        && echo "${ENTITLEMENTS_XML}" | grep -q "com.apple.security.cs.allow-unsigned-executable-memory" \
        && echo "${ENTITLEMENTS_XML}" | grep -q "com.apple.security.cs.disable-library-validation"; then
        CODESIGN_STATUS="developer-id-hardened"
        pass "Apple codesign + Hardened Runtime + Widevine entitlements verified (${AUTHORITY})"
      else
        CODESIGN_STATUS="signed-missing-entitlements"
        if [[ "${REQUIRE_SIGNED}" -eq 1 ]]; then
          fail "Signed bundle is missing Hardened Runtime or Widevine entitlements (allow-jit / allow-unsigned-executable-memory / disable-library-validation)"
        else
          warn "Signed bundle is missing Hardened Runtime or Widevine entitlements"
        fi
      fi
    fi
  else
    CODESIGN_STATUS="unsigned-or-invalid"
    if [[ "${REQUIRE_SIGNED}" -eq 1 ]]; then
      fail "codesign --verify --deep --strict failed"
    else
      warn "Bundle is unsigned (codesign --verify failed)"
    fi
  fi

  if xcrun stapler validate "${APP_PATH}" >/dev/null 2>&1; then
    NOTARIZATION_STATUS="stapled"
    pass "Apple notarization ticket validated (stapler validate)"
  else
    NOTARIZATION_STATUS="not-stapled"
    if [[ "${REQUIRE_NOTARIZED}" -eq 1 ]]; then
      fail "Apple notarization ticket not stapled/valid on ${APP_PATH}"
    else
      warn "Not notarized / no stapled ticket (expected in --unsigned local builds)"
    fi
  fi

  if spctl --assess --type execute "${APP_PATH}" >/dev/null 2>&1; then
    pass "Gatekeeper assessment passed (spctl --assess --type execute)"
  else
    if [[ "${REQUIRE_NOTARIZED}" -eq 1 ]]; then
      fail "Gatekeeper assessment failed (spctl --assess --type execute)"
    else
      warn "Gatekeeper assessment not satisfied (expected for unnotarized local builds)"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 4. Live castLabs ECS Widevine CDM & EME (com.widevine.alpha) Probe
# ---------------------------------------------------------------------------
echo ""
echo "4) Live Widevine CDM & EME (com.widevine.alpha) Runtime Probe"

EXTRA_ARGS=()
if [[ "${NO_SANDBOX}" -eq 1 ]]; then
  EXTRA_ARGS+=(--no-sandbox)
fi

RAW_OUT="$(mktemp "${TMPDIR:-/tmp}/tilde-drm-verify.XXXXXX")"
trap 'rm -f "${RAW_OUT}"' EXIT

set +e
if [[ "${DEV_MODE}" -eq 1 ]]; then
  pnpm --dir "${DESKTOP_DIR}" exec electron ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} . --verify-drm >"${RAW_OUT}" 2>&1
  PROBE_EXIT=$?
else
  "${APP_PATH}/Contents/MacOS/Tilde" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} --verify-drm >"${RAW_OUT}" 2>&1
  PROBE_EXIT=$?
fi
set -e

JSON_REPORT="$(node -e '
const fs = require("node:fs");
const text = fs.readFileSync(process.argv[1], "utf8");
const start = text.indexOf("TILDE_DRM_VERIFY_RESULT_BEGIN");
const end = text.indexOf("TILDE_DRM_VERIFY_RESULT_END");
if (start === -1 || end === -1 || end <= start) {
  process.exit(2);
}
const json = text.slice(start + "TILDE_DRM_VERIFY_RESULT_BEGIN".length, end).trim();
JSON.parse(json);
process.stdout.write(json);
' "${RAW_OUT}" 2>/dev/null || true)"

if [[ -z "${JSON_REPORT}" ]]; then
  fail "Live --verify-drm probe exited ${PROBE_EXIT} without emitting a JSON report"
  echo "--- raw output ---" >&2
  tail -n 60 "${RAW_OUT}" >&2 || true
else
  # Evaluate individual checks from the live probe report.
  read_field() {
    node -e '
      const data = JSON.parse(process.argv[1]);
      const keys = process.argv[2].split(".");
      let cur = data;
      for (const k of keys) cur = cur == null ? undefined : cur[k];
      process.stdout.write(cur === undefined ? "" : String(cur));
    ' "${JSON_REPORT}" "$1"
  }

  ECS_OK="$(read_field "checks.ecsAvailable")"
  COMP_OK="$(read_field "checks.componentsReady")"
  WV_OK="$(read_field "checks.widevineReady")"
  EME_OK="$(read_field "checks.widevineEmeSupported")"
  MK_OK="$(read_field "checks.widevineMediaKeysCreated")"
  UA_OK="$(read_field "checks.userAgentIsStandardChrome")"
  COMP_MS="$(read_field "drm.componentsReadyMs")"
  ELECTRON_VER="$(read_field "electron")"
  CHROME_VER="$(read_field "chrome")"
  SW_ROBUST="$(read_field "eme.swRobustness.supported")"

  [[ "${ECS_OK}" == "true" ]] && pass "castLabs ECS components API available (Electron ${ELECTRON_VER}, Chrome ${CHROME_VER})" || fail "castLabs ECS components API unavailable"
  [[ "${COMP_OK}" == "true" && "${WV_OK}" == "true" ]] && pass "Widevine CDM component ready (${COMP_MS} ms)" || fail "Widevine CDM component not ready"
  [[ "${EME_OK}" == "true" ]] && pass "EME key system com.widevine.alpha supported (H.264/AAC cenc)" || fail "EME com.widevine.alpha request failed"
  [[ "${MK_OK}" == "true" ]] && pass "Widevine CDM MediaKeys instantiated (createMediaKeys succeeded)" || fail "Widevine MediaKeys instantiation failed"
  [[ "${UA_OK}" == "true" ]] && pass "Browser User-Agent is standard reduced Chrome (no Electron/Tilde tokens)" || fail "Browser User-Agent failed standard Chrome check"
  [[ "${SW_ROBUST}" == "true" ]] && pass "EME SW_SECURE_CRYPTO / SW_SECURE_DECODE robustness supported" || warn "EME SW_SECURE_DECODE robustness probe returned false"

  if [[ "${PRINT_JSON}" -eq 1 ]]; then
    echo ""
    echo "${JSON_REPORT}"
  fi
fi

echo ""
echo "==================================================================="
echo "Summary: vmp=${VMP_STATUS} codesign=${CODESIGN_STATUS} notarization=${NOTARIZATION_STATUS} failures=${FAILURES}"
echo "==================================================================="

if [[ "${FAILURES}" -gt 0 ]]; then
  exit 1
fi
