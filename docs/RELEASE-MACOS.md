# Tilde macOS Packaging, Signing & Release Pipeline

<!-- dowel:claim key=doc-overview kind=derived_fact supports=entity-c96738c227bf55c1,entity-b14c7ceb4f895e57 -->
Tilde ships as a signed, notarized macOS `.app` bundle and compressed `.dmg` built on **castLabs Electron (ECS)** (`v45.5.0+wvcus`) with Widevine DRM support.

## Quick 1-Command Reference

### 1. Local / CI Unsigned Build (No Apple or EVS Credentials)

<!-- dowel:claim key=doc-unsigned-build kind=derived_fact supports=entity-7804142eb604e3e7,entity-c96738c227bf55c1,entity-59869e07506869c4,entity-b14c7ceb4f895e57 -->
Builds `@tilde/tiling-core`, `@tilde/ui`, and `@tilde/desktop`, assembles `apps/desktop/release/Tilde.app` and `apps/desktop/release/Tilde-<version>-arm64.dmg`, and verifies live Widevine CDM + EME readiness:

```bash
pnpm release:mac:unsigned
```

In sandboxed CI environments where Chromium's nested sandbox must be disabled:

```bash
bash apps/desktop/scripts/release-mac.sh --unsigned --no-sandbox
```

### 2. Dry-Run Release Plan (Inspect Full Sequence Without Credentials)

<!-- dowel:claim key=doc-dry-run kind=derived_fact supports=entity-59869e07506869c4,entity-39ef13a2b6b9f777,entity-af690f37c034b73a -->
Validates entitlements plists and prints every ordered packaging, EVS VMP, Apple `codesign`, DMG, `notarytool`, `stapler`, and `verify-drm` command without modifying files or contacting external servers:

```bash
pnpm --dir apps/desktop release:mac:dry-run
```

### 3. Full Signed, VMP-Signed & Notarized Release (1 Command)

Using a `0600` credentials file (recommended — auto-discovered from `${XDG_CONFIG_HOME:-$HOME/.config}/tilde/apple-credentials`, falling back to `${XDG_CONFIG_HOME:-$HOME/.config}/apple-credentials`):

```bash
pnpm release:mac
# Or pass a specific credentials file explicitly:
bash apps/desktop/scripts/release-mac.sh --credentials ~/.config/tilde/apple-credentials
```

Or via environment variables directly:

```bash
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
APP_STORE_CONNECT_API_KEY_ID="<KEY_ID>" \
APP_STORE_CONNECT_API_ISSUER_ID="<ISSUER_UUID>" \
pnpm release:mac
```

To build a **Universal (arm64 + x64)** release:

```bash
bash apps/desktop/scripts/release-mac.sh --arch universal --credentials ~/.config/tilde/apple-credentials
```

### 4. Build & Install to `/Applications/Tilde.app` (1 Command)

<!-- dowel:claim key=doc-install-mac kind=derived_fact supports=entity-7804142eb604e3e7,entity-c96738c227bf55c1,entity-7cc9d8b056baab9a,entity-b14c7ceb4f895e57 -->
Builds a local host-arch `Tilde.app` via `apps/desktop/scripts/package-mac.sh --no-dmg`, gracefully quits any running target instance, stages the bundle with `ditto` (preserving symlinks and code signatures), and atomically installs it into `/Applications/Tilde.app`:

```bash
pnpm install:mac
```

Common options (pass via `--` with `pnpm` or call `bash apps/desktop/scripts/install-mac.sh` directly):

```bash
# Install into ~/Applications and launch after install
pnpm install:mac -- --dest ~/Applications --open

# Build signed via release-mac.sh (EVS VMP + Developer ID; skips notarization unless --notarize is passed)
pnpm install:mac -- --signed

# Build signed + notarized using a 0600 Apple credentials file and install to /Applications/Tilde.app
pnpm install:mac -- --signed --notarize --credentials ~/.config/tilde/apple-credentials

# Validate arguments and preview planned steps without modifying files
pnpm install:mac -- --dry-run
```

## Required Prerequisites & Environment Variables

### castLabs EVS Account (Widevine VMP Signing)

Widevine streaming services (Netflix, Disney+, Prime Video, etc.) require castLabs ECS binaries to be VMP-signed via castLabs EVS:

```bash
python3 -m pip install --user castlabs-evs
python3 -m castlabs_evs.account signup
# Or with uv (automatically detected as a fallback when python3 lacks castlabs_evs):
uv run --with castlabs-evs python -m castlabs_evs.account signup
```

Optional environment variables:

| Variable | Description |
| --- | --- |
| `CASTLABS_EVS_PYTHON` | Python 3 binary with `castlabs_evs` installed (default: `python3`, falling back to `uv run --with castlabs-evs python`). |
| `EVS_ACCOUNT_NAME` | Optional EVS account name if not stored via `castlabs_evs.account signup`. |
| `EVS_PASSWD` | Optional EVS account password (passed only when `EVS_ACCOUNT_NAME` / `EVS_PASSWD` are set). |

### Apple Developer ID Codesigning & Notarization

<!-- dowel:claim key=doc-credentials-loader kind=derived_fact supports=entity-59869e07506869c4,entity-7cc9d8b056baab9a -->
`release-mac.sh` (and `install-mac.sh --signed`) supports loading Apple signing and notarization settings from a `0600`/`0400` credentials file passed via `--credentials <file>` or `TILDE_APPLE_CREDENTIALS`, and automatically checks `${XDG_CONFIG_HOME:-$HOME/.config}/tilde/apple-credentials` first, falling back to `${XDG_CONFIG_HOME:-$HOME/.config}/apple-credentials`. Explicit environment variables override file values.

Example `~/.config/tilde/apple-credentials` (`chmod 600`):

```bash
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
APPLE_TEAM_ID="TEAMID"
# Option A: notarytool keychain profile
# NOTARY_KEYCHAIN_PROFILE="tilde-notary"
# Option B: App Store Connect API key (.p8 must also be chmod 600 or 400)
APP_STORE_CONNECT_API_KEY_ID="KEYID12345"
APP_STORE_CONNECT_API_ISSUER_ID="00000000-0000-0000-0000-000000000000"
# Optional (defaults to $HOME/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8):
# APP_STORE_CONNECT_API_KEY_PATH="/path/to/AuthKey_KEYID12345.p8"
```

Supported variables (in environment or `--credentials` file):

| Variable | Required For | Description |
| --- | --- | --- |
| `APPLE_SIGNING_IDENTITY` | Codesign | Developer ID Application certificate name or SHA-1 (validated against Keychain via `security find-identity -v -p codesigning`; auto-detected when unambiguous). Alias: `CODESIGN_IDENTITY`. |
| `APPLE_TEAM_ID` | Codesign / Notarization | 10-character Apple Developer Team ID (verified against `APPLE_SIGNING_IDENTITY` when set). |
| `APPLE_NOTARY_PROFILE` / `NOTARY_KEYCHAIN_PROFILE` | Notarization (Option 1) | Keychain profile stored via `xcrun notarytool store-credentials <profile>` (also passable via `--keychain-profile`). |
| `APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_API_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_PATH` | Notarization (Option 2) | App Store Connect API Key ID, Issuer UUID, and `.p8` key path (defaults to `$HOME/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8`, `0600`/`0400` enforced). Aliases: `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH`. |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` | Notarization (Option 3) | Apple Developer account email, Team ID, and app-specific password (alias: `APPLE_PASSWORD`). |
| `TILDE_APPLE_CREDENTIALS` | Credentials File | Default path for `--credentials` (falls back to `${XDG_CONFIG_HOME:-$HOME/.config}/tilde/apple-credentials`, then `${XDG_CONFIG_HOME:-$HOME/.config}/apple-credentials`; `0600`/`0400` enforced). |

Optional packaging overrides:

| Variable | Default | Description |
| --- | --- | --- |
| `TILDE_BUNDLE_ID` | `com.tilde.browser` | `CFBundleIdentifier` in `Contents/Info.plist`. |
| `TILDE_BUILD_NUMBER` | `apps/desktop/package.json` version | `CFBundleVersion` build string. |
| `CASTLABS_ELECTRON_ARM64_APP` | Workspace `node_modules/electron` | Pre-fetched arm64 castLabs `Electron.app` path. |
| `CASTLABS_ELECTRON_X64_APP` | Auto-downloaded for `--arch x64\|universal` | Pre-fetched x64 castLabs `Electron.app` path. |

## Pipeline Architecture & Signing Order

`apps/desktop/scripts/release-mac.sh` enforces the exact ordering required by castLabs ECS and Apple Gatekeeper:

<!-- dowel:claim key=doc-pipeline-signing-order kind=rationale supports=entity-59869e07506869c4,entity-c051325c3b2badb7,entity-b14c7ceb4f895e57,entity-64a004a98a9f4682,entity-09d23e5911f59e74,entity-51d8fb783919d47a -->
1. **Assemble `Tilde.app` (`apps/desktop/scripts/package-mac.sh --no-dmg --no-adhoc`)**:
   - Builds `@tilde/tiling-core`, `@tilde/ui`, and `@tilde/desktop`.
   - Copies castLabs ECS `Electron.app` (or merges `arm64` + `x64` Mach-O binaries via `lipo -create` and bundles both V8 context snapshots for `--arch universal`).
   - Renames the main executable and all four Helper bundles (`Tilde Helper`, `GPU`, `Plugin`, `Renderer`), embeds `assets/icons/Tilde.icns`, removes `default_app.asar` and `ElectronAsarIntegrity`, and writes `Contents/Info.plist` (`CFBundleDisplayName=Tilde`, `com.tilde.browser`, `http`/`https` URL schemes, `NSRequiresAquaSystemAppearance=false`, `NSAppearanceName=NSAppearanceNameDarkAqua`, `NSHighResolutionCapable=true`).
   - Bundles only production runtime files into `Contents/Resources/app/` (`dist/`, `packages/ui/dist/`, `node_modules/@tilde/tiling-core/{package.json,dist/}`, `assets/icons/icon-512.png`, and a stripped production `package.json`), excluding `*.map`, `*.d.ts`, `*.tsbuildinfo`, `test/`, `src/`, and `devDependencies`.
2. **castLabs EVS VMP Signing (`apps/desktop/scripts/evs-sign.sh`) — MUST Run Before Apple Codesign**:
   - Runs `castlabs_evs.vmp sign-pkg` and `verify-pkg` (via `CASTLABS_EVS_PYTHON`, `python3`, or `uv run --with castlabs-evs python`) with `-H Tilde <parent_dir>`.
   - VMP writes `.sig` sidecars into the bundle and hashes Mach-O code segments independent of Apple's `LC_CODE_SIGNATURE`. Running EVS *before* Apple `codesign` ensures Apple seals the `.sig` files into `CodeResources`; running EVS afterward would invalidate the Apple signature.
3. **Apple Hardened Runtime Codesigning (`codesign --options runtime --timestamp`)**:
   - Strips extended attributes (`xattr -cr`) without touching VMP `.sig` files, then signs bottom-up inside-out: nested `.dylib` libraries (`libffmpeg.dylib`, `libvk_swiftshader.dylib`) → helper binaries (`chrome_crashpad_handler`, `app_shim_loader`, `Squirrel.framework/.../ShipIt`) → frameworks → `Tilde Helper*.app` (with `apps/desktop/build/entitlements.mac.inherit.plist`) → `Tilde.app` (with `apps/desktop/build/entitlements.mac.plist`).
   - Verifies the entire bundle with `codesign --verify --deep --strict --verbose=2`.
4. **Compressed DMG Creation & DMG Signing**:
   - Packages the signed `Tilde.app` and an `/Applications` symlink into `Tilde-<version>-<arch>.dmg` (`hdiutil create -format UDZO`), then signs the `.dmg` with `APPLE_SIGNING_IDENTITY`.
5. **Apple Notarization & Stapling**:
   - Submits the signed `.dmg` via `xcrun notarytool submit ... --wait --output-format json`, verifies `status == "Accepted"` (dumping `xcrun notarytool log` on failure), staples and strictly validates tickets on both the `.dmg` and `Tilde.app` (falling back to notarizing a zipped `Tilde.app` directly if needed), and assesses Gatekeeper acceptance via `spctl --assess`.
6. **Widevine / DRM & Signature Verification (`apps/desktop/scripts/verify-drm.sh`)**:
   - Verifies `Info.plist`, `Tilde.icns`, EVS VMP signature, Apple Developer ID + Hardened Runtime entitlements, notarization stapler ticket, Gatekeeper `spctl --assess`, and executes `Tilde.app/Contents/MacOS/Tilde --verify-drm` (`apps/desktop/src/main/drm-verify.ts`) to confirm live castLabs ECS `components.whenReady()`, Widevine CDM status, reduced Chrome User-Agent, and EME `navigator.requestMediaKeySystemAccess('com.widevine.alpha', ...)` + `createMediaKeys()`.

## Hardened Runtime Entitlements

Both `apps/desktop/build/entitlements.mac.plist` and `apps/desktop/build/entitlements.mac.inherit.plist` grant the minimum Hardened Runtime entitlements required for Chromium + castLabs Widevine CDM:

<!-- dowel:claim key=doc-entitlements-library-validation kind=rationale supports=entity-39ef13a2b6b9f777,entity-af690f37c034b73a -->
- `com.apple.security.cs.allow-jit`: V8 JavaScript JIT compilation.
- `com.apple.security.cs.allow-unsigned-executable-memory`: V8 / WebAssembly / Widevine CDM runtime code generation.
- `com.apple.security.cs.disable-library-validation`: Required so castLabs ECS can `dlopen` the Google-signed Widevine CDM (`libwidevinecdm.dylib`) downloaded at runtime by `components`.
- `com.apple.security.network.client`, `com.apple.security.device.audio-input`, `com.apple.security.device.camera`: Standard web browser network and WebRTC capabilities.

## Standalone Verification Commands

```bash
# Verify a packaged unsigned local build (warns on missing VMP/Developer ID/notarization)
pnpm verify:drm

# Verify a release candidate strictly (fails unless VMP, Developer ID, notarization, and live EME all pass)
bash apps/desktop/scripts/verify-drm.sh --app apps/desktop/release/Tilde.app --require-vmp --require-signed --require-notarized --json

# Verify Widevine CDM + EME directly against the dev build
pnpm --dir apps/desktop verify:drm:dev
```
