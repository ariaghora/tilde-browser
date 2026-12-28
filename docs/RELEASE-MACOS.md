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
| `EVS_CONFIG_FILE` | Optional path to a castLabs EVS `config.json` file (default: `~/.config/evs/config.json`; used by CI when restoring `EVS_CONFIG_B64`). |
| `EVS_NO_ASK` | When set, disables interactive EVS authentication prompts (enabled automatically in CI). |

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
| `APPLE_KEYCHAIN_PATH` | Codesign (Optional / CI) | Explicit macOS keychain path passed to `codesign --keychain` and `security find-identity` (also passable via `--keychain <path>`). |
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
| `TILDE_PROVISIONING_PROFILE` | Auto-discovered `~/.config/tilde/embedded.provisionprofile` (if present) | Optional macOS Developer ID `.provisionprofile` path (also passable via `--provisioning-profile <path>` on `release-mac.sh` and `install-mac.sh`) to enable Touch ID WebAuthn passkeys. |
| `CASTLABS_ELECTRON_ARM64_APP` | Workspace `node_modules/electron` | Pre-fetched arm64 castLabs `Electron.app` path. |
| `CASTLABS_ELECTRON_X64_APP` | Auto-downloaded for `--arch x64\|universal` | Pre-fetched x64 castLabs `Electron.app` path. |

## Pipeline Architecture & Signing Order

`apps/desktop/scripts/release-mac.sh` enforces the exact ordering required by castLabs ECS and Apple Gatekeeper:

<!-- dowel:claim key=doc-pipeline-signing-order kind=rationale supports=entity-59869e07506869c4,entity-c051325c3b2badb7,entity-b14c7ceb4f895e57,entity-64a004a98a9f4682,entity-09d23e5911f59e74,entity-51d8fb783919d47a -->
1. **Assemble `Tilde.app` (`apps/desktop/scripts/package-mac.sh --no-dmg --no-adhoc`)**:
   - Builds `@tilde/tiling-core`, `@tilde/ui`, and `@tilde/desktop`, plus the target-architecture native helpers (`dist/native/tilde-ble-scanner` via `build-ble-scanner.sh` and `dist/native/tilde-passkey-macos.node` via `build-passkey-addon.sh`).
   - Copies castLabs ECS `Electron.app` (or merges `arm64` + `x64` Mach-O binaries via `lipo -create` and bundles both V8 context snapshots for `--arch universal`).
   - Renames the main executable and all four Helper bundles (`Tilde Helper`, `GPU`, `Plugin`, `Renderer`), embeds `assets/icons/Tilde.icns`, removes `default_app.asar` and `ElectronAsarIntegrity`, and writes `Contents/Info.plist` (`CFBundleDisplayName=Tilde`, `com.tilde.browser`, `http`/`https` URL schemes, `NSRequiresAquaSystemAppearance=false`, `NSAppearanceName=NSAppearanceNameDarkAqua`, `NSHighResolutionCapable=true`).
   - Bundles only production runtime files into `Contents/Resources/app/` (`dist/`, including `dist/native/tilde-ble-scanner` and `dist/native/tilde-passkey-macos.node`, `packages/ui/dist/`, `node_modules/@tilde/tiling-core/{package.json,dist/}`, `assets/icons/icon-512.png`, and a stripped production `package.json`), excluding `*.map`, `*.d.ts`, `*.tsbuildinfo`, `test/`, `src/`, and `devDependencies`.
2. **castLabs EVS VMP Signing (`apps/desktop/scripts/evs-sign.sh`) — MUST Run Before Apple Codesign**:
   - Runs `castlabs_evs.vmp sign-pkg` and `verify-pkg` (via `CASTLABS_EVS_PYTHON`, `python3`, or `uv run --with castlabs-evs python`) with `-H Tilde <parent_dir>`.
   - VMP writes `.sig` sidecars into the bundle and hashes Mach-O code segments independent of Apple's `LC_CODE_SIGNATURE`. Running EVS *before* Apple `codesign` ensures Apple seals the `.sig` files into `CodeResources`; running EVS afterward would invalidate the Apple signature.
3. **Apple Hardened Runtime Codesigning (`codesign --options runtime --timestamp`)**:
   - Strips extended attributes (`xattr -cr`) without touching VMP `.sig` files, then signs bottom-up inside-out: nested `.dylib` libraries (`libffmpeg.dylib`, `libvk_swiftshader.dylib`) → helper binaries & native addons (`chrome_crashpad_handler`, `app_shim_loader`, `Squirrel.framework/.../ShipIt`, `dist/native/tilde-ble-scanner`, `dist/native/tilde-passkey-macos.node`) → frameworks → `Tilde Helper*.app` (with `apps/desktop/build/entitlements.mac.inherit.plist`) → `Tilde.app` (with `apps/desktop/build/entitlements.mac.plist`, or a temporary merged entitlements plist when a provisioning profile is embedded).
   - Verifies the entire bundle with `codesign --verify --deep --strict --verbose=2`.
4. **Compressed DMG Creation & DMG Signing**:
   - Packages the signed `Tilde.app` and an `/Applications` symlink into `Tilde-<version>-<arch>.dmg` (`hdiutil create -format UDZO`), then signs the `.dmg` with `APPLE_SIGNING_IDENTITY`.
5. **Apple Notarization & Stapling**:
   - Submits the signed `.dmg` via `xcrun notarytool submit ... --wait --output-format json`, verifies `status == "Accepted"` (dumping `xcrun notarytool log` on failure), staples and strictly validates tickets on both the `.dmg` and `Tilde.app` (falling back to notarizing a zipped `Tilde.app` directly if needed), and assesses Gatekeeper acceptance via `spctl --assess`.
6. **Squirrel.Mac Update Archive & Static JSON Feed**:
   - Runs strictly **after** Stage 5 notarization and stapling so the update archive wraps the final EVS VMP-signed, Developer ID Hardened Runtime codesigned, and Apple-stapled `Tilde.app` bundle.
   - Creates `Tilde-<version>-<arch>.zip` with `ditto -c -k --keepParent` (preserving macOS symlinks, embedded frameworks, extended attributes, and code signatures required by Squirrel.Mac) and writes + validates static JSON feed(s) (`releases-<arch>.json`) using Electron's `autoUpdater` (`serverType: 'json'`) schema.
   - Skipped automatically when `--no-dmg` is passed (keeping `install-mac.sh` fast) unless `--update-assets` is explicitly specified, or when `--no-update-assets` is passed.
7. **Widevine / DRM & Signature Verification (`apps/desktop/scripts/verify-drm.sh`)**:
   - Verifies `Info.plist`, `Tilde.icns`, EVS VMP signature, Apple Developer ID + Hardened Runtime entitlements, notarization stapler ticket, Gatekeeper `spctl --assess`, and executes `Tilde.app/Contents/MacOS/Tilde --verify-drm` (`apps/desktop/src/main/drm-verify.ts`) to confirm live castLabs ECS `components.whenReady()`, Widevine CDM status, reduced Chrome User-Agent, and EME `navigator.requestMediaKeySystemAccess('com.widevine.alpha', ...)` + `createMediaKeys()`.

## Squirrel.Mac Auto-Update Artifacts & Static JSON Feeds

<!-- rabbet:claim key=doc-squirrel-update-feeds kind=derived_fact supports=entity-59869e07506869c4,entity-29e9ab9e9e234851 -->
Electron's built-in macOS `autoUpdater` (`serverType: 'json'`) polls a static JSON feed hosted directly on GitHub Releases—no custom update server is required:

- **Feed URL**: `https://github.com/<owner>/<repo>/releases/latest/download/releases-<arch>.json`
- **Archive artifact**: `Tilde-<version>-<arch>.zip` (built via `ditto -c -k --keepParent` after Stage 5 stapling so every installed update preserves EVS VMP signatures, Apple Developer ID signatures, and the stapled notarization ticket).
- **Per-architecture feed emission**:
  - `--arch arm64` emits `releases-arm64.json` pointing to `Tilde-<version>-arm64.zip`.
  - `--arch x64` emits `releases-x64.json` pointing to `Tilde-<version>-x64.zip`.
  - `--arch universal` emits `releases-universal.json`, `releases-arm64.json`, and `releases-x64.json`, all pointing to `Tilde-<version>-universal.zip` so both Apple Silicon and Intel Macs update seamlessly from a universal release.
- **Prerelease isolation**: GitHub's `/releases/latest/download/<asset>` endpoint resolves exclusively to the newest published non-prerelease, non-draft release. Pushing a prerelease tag (such as `v0.2.0-rc.1`, published with `--prerelease`) attaches its own assets to that tag without hijacking stable users' auto-updates.

Feed schema (`releases-<arch>.json`):

```json
{
  "currentRelease": "0.2.0",
  "releases": [
    {
      "version": "0.2.0",
      "updateTo": {
        "version": "0.2.0",
        "pub_date": "2026-01-15T12:00:00Z",
        "notes": "Tilde v0.2.0",
        "name": "Tilde 0.2.0",
        "url": "https://github.com/ariaghora/tilde-browser/releases/download/v0.2.0/Tilde-0.2.0-arm64.zip"
      }
    }
  ]
}
```

`release-mac.sh` flags for auto-update assets:

| Flag / Env Var | Default | Description |
| --- | --- | --- |
| `--update-repo <owner/repo>` / `TILDE_GITHUB_REPO` | `ariaghora/tilde-browser` | GitHub `<owner>/<repo>` embedded in the feed's download `url` (CI passes `--update-repo "${{ github.repository }}"`). |
| `--release-notes <text>` | `"Tilde v<version>"` | Release notes string embedded in `releases[0].updateTo.notes`. |
| `--release-notes-file <path>` | *(none)* | Read release notes text from a file instead of `--release-notes`. |
| `--no-update-assets` | *(disabled when building DMG)* | Skip creating `Tilde-<version>-<arch>.zip` and `releases-*.json`. |
| `--update-assets` | *(enabled unless `--no-dmg`)* | Force creating `Tilde-<version>-<arch>.zip` and `releases-*.json` even when `--no-dmg` is passed. |
| `--update-assets-only` | *(off)* | Only generate the `.zip` archive and `releases-*.json` from an existing `Tilde.app` (optionally specified via `--app <path>`). |

## Hardened Runtime Entitlements

Both `apps/desktop/build/entitlements.mac.plist` and `apps/desktop/build/entitlements.mac.inherit.plist` grant the minimum Hardened Runtime entitlements required for Chromium + castLabs Widevine CDM:

<!-- dowel:claim key=doc-entitlements-library-validation kind=rationale supports=entity-39ef13a2b6b9f777,entity-af690f37c034b73a -->
- `com.apple.security.cs.allow-jit`: V8 JavaScript JIT compilation.
- `com.apple.security.cs.allow-unsigned-executable-memory`: V8 / WebAssembly / Widevine CDM runtime code generation.
- `com.apple.security.cs.disable-library-validation`: Required so castLabs ECS can `dlopen` the Google-signed Widevine CDM (`libwidevinecdm.dylib`) downloaded at runtime by `components`.
- `com.apple.security.network.client`, `com.apple.security.device.audio-input`, `com.apple.security.device.camera`: Standard web browser network and WebRTC capabilities.

<!-- rabbet:claim key=doc-webauthn-provisioning-profile kind=rationale supports=entity-39ef13a2b6b9f777,entity-59869e07506869c4,entity-7cc9d8b056baab9a,entity-29e9ab9e9e234851 -->
macOS enforces that `keychain-access-groups` is a **provisioning-profile-backed** entitlement for Developer ID applications. Adding `keychain-access-groups` unconditionally to `apps/desktop/build/entitlements.mac.plist` without an embedded `Contents/embedded.provisionprofile` causes macOS `taskgated` / AMFI to terminate the app at launch (`SIGKILL` / `Code Signature Invalid`). For this reason, `entitlements.mac.plist` never declares `keychain-access-groups`; instead, `release-mac.sh` injects `com.apple.application-identifier` and `keychain-access-groups` (`<TEAM_ID>.<BUNDLE_ID>.webauthn`) into a temporary merged entitlements plist **only** when a valid Developer ID `.provisionprofile` is supplied.

1-minute Apple Developer Portal setup to enable Touch ID WebAuthn passkeys in signed builds:

1. Open **Apple Developer Portal → Certificates, Identifiers & Profiles → Identifiers**, select (or create) the **App ID** for `com.tilde.browser` (Explicit Bundle ID).
2. Go to **Profiles → +**, choose **Distribution → Developer ID** (macOS), select the `com.tilde.browser` App ID and your **Developer ID Application** certificate, name the profile (e.g. `Tilde Developer ID`), and download the `.provisionprofile` file.
3. For local signed releases & installs (`pnpm release:mac` / `pnpm install:mac`), save the profile to the auto-discovered path or pass it explicitly:
   ```bash
   mkdir -p ~/.config/tilde
   cp ~/Downloads/Tilde_Developer_ID.provisionprofile ~/.config/tilde/embedded.provisionprofile
   # Or pass explicitly:
   bash apps/desktop/scripts/release-mac.sh --provisioning-profile /path/to/Tilde_Developer_ID.provisionprofile
   ```
4. For automated GitHub Actions releases, upload the base64-encoded profile to the optional `APPLE_PROVISIONING_PROFILE_BASE64` repository secret:
   ```bash
   base64 -i ~/.config/tilde/embedded.provisionprofile | tr -d '\n' | gh secret set APPLE_PROVISIONING_PROFILE_BASE64
   ```

When no provisioning profile is configured, signed and unsigned releases still build, launch, and pass Gatekeeper cleanly without crashing, and Tilde's WebAuthn guard rejects unprovisioned platform passkey prompts cleanly with `NotAllowedError` so sites fall back to password/2FA instead of hanging.

**Managed Web Browser Passkey Entitlement (`com.apple.developer.web-browser.public-key-credential`) & Native Passkey Addon**

<!-- rabbet:claim key=doc-web-browser-passkey-entitlement kind=rationale supports=entity-39ef13a2b6b9f777,entity-59869e07506869c4 -->
`com.apple.developer.web-browser.public-key-credential` is an Apple-managed entitlement required for macOS `ASAuthorizationController` browser passkeys backed by iCloud Keychain Touch ID. Because AMFI/`taskgated` immediately terminates (`SIGKILL`) any build signed with this entitlement unless its embedded provisioning profile authorizes it, `apps/desktop/build/entitlements.mac.plist` never declares it statically. Instead, `release-mac.sh` inspects the decoded `embedded.provisionprofile`'s `Entitlements` dictionary during provisioning-profile validation:

- **When `<key>com.apple.developer.web-browser.public-key-credential</key><true/>` is present** in the provisioning profile, `release-mac.sh` automatically merges it into the temporary signing entitlements plist for `Tilde.app` and logs `Web Browser Passkey entitlement (iCloud Keychain Touch ID): ENABLED from provisioning profile`.
- **When absent (or `<false/>`)**, `release-mac.sh` strictly omits it from the signing entitlements plist and logs that local Touch ID + Hybrid QR mode is active, ensuring existing provisioning profiles continue to build and launch cleanly without AMFI rejection.

<!-- rabbet:claim key=doc-native-passkey-addon-packaging kind=derived_fact supports=entity-c96738c227bf55c1,entity-658d47060e2e4727,entity-b14c7ceb4f895e57,entity-59869e07506869c4 -->
The in-process macOS `AuthenticationServices` N-API addon (`apps/desktop/native/tilde-passkey-macos.mm`) is compiled via `apps/desktop/scripts/build-passkey-addon.sh` during `apps/desktop` `build`/`start`/`smoke` scripts and during `package-mac.sh` for the target `--arch` (`arm64`, `x64`, or `universal`), bundled into `Tilde.app/Contents/Resources/app/dist/native/tilde-passkey-macos.node`, ad-hoc signed in `--unsigned` builds, and Developer ID Hardened Runtime signed (`--options runtime --timestamp`) inside-out alongside `tilde-ble-scanner` before signing `Tilde.app` in `release-mac.sh`.

## Standalone Verification Commands

```bash
# Verify a packaged unsigned local build (warns on missing VMP/Developer ID/notarization)
pnpm verify:drm

# Verify a release candidate strictly (fails unless VMP, Developer ID, notarization, and live EME all pass)
bash apps/desktop/scripts/verify-drm.sh --app apps/desktop/release/Tilde.app --require-vmp --require-signed --require-notarized --json

# Verify Widevine CDM + EME directly against the dev build
pnpm --dir apps/desktop verify:drm:dev
```

## Automated GitHub Actions Releases

<!-- rabbet:claim key=doc-github-actions-workflow kind=derived_fact supports=entity-59869e07506869c4,entity-c051325c3b2badb7 -->
<!-- dowel:claim key=doc-github-actions-workflow kind=derived_fact supports=entity-59869e07506869c4,entity-c051325c3b2badb7 -->
`.github/workflows/release-mac.yml` automates the full signed, VMP-signed, notarized, stapled, and Widevine-verified macOS release pipeline on `macos-15` runners.

### Triggers & Defaults

- **Tag push (`v*`)**: Pushing any tag matching `v*` (for example `v0.1.0` or `v0.2.0-rc.1`) builds `arm64` (Apple Silicon) by default, derives `--version` by stripping the leading `v`, runs `pnpm typecheck`, `pnpm test`, `pnpm --dir apps/desktop test`, and `bash apps/desktop/scripts/release-mac.sh --arch arm64 --version <version> --update-repo "${{ github.repository }}" --no-sandbox`, generates `SHA256SUMS-<arch>.txt` (plus merged `SHA256SUMS.txt`) covering both `Tilde-<version>-<arch>.dmg` and `Tilde-<version>-<arch>.zip`, uploads build artifacts (`.dmg`, `.zip`, `releases-*.json`, checksums), and publishes a GitHub Release with auto-generated release notes (tags containing `-` are automatically marked as prereleases so they never hijack `/releases/latest/download/releases-<arch>.json`).
- **Manual dispatch (`workflow_dispatch`)**: Triggerable from the GitHub Actions UI or `gh workflow run release-mac.yml` with selectable inputs:
  - `arch`: `arm64` (default), `x64`, or `universal`
  - `version`: optional semver override (defaults to `apps/desktop/package.json` version)
  - `create_release`: `false` by default (set to `true` to publish or attach an additional architecture `.dmg`, `.zip`, `releases-*.json`, `SHA256SUMS-<arch>.txt`, and merged `SHA256SUMS.txt` to an existing release)
  - `prerelease`: `false` by default

### Cutting a Release

<!-- rabbet:claim key=doc-release-tag-workflow kind=derived_fact supports=entity-77ddbb3e9b9aec97,entity-7804142eb604e3e7,entity-29e9ab9e9e234851 -->
Use `pnpm release:tag` (`scripts/release-tag.sh`) to cut and push an incremental release tag. The script checks git hygiene (clean working tree, named branch, up-to-date with remote), enforces strict SemVer 2.0.0 monotonicity against all local and remote `v*` tags, syncs all four workspace `package.json` manifests, commits the bump when versions change, creates an annotated `v<semver>` tag, and atomically pushes both the branch and tag to trigger `.github/workflows/release-mac.yml`.

```bash
# Preview the version transition, manifest edits, tag, and push command without modifying git
pnpm release:tag -- --dry-run patch

# Initial release: tag the current workspace version (e.g. v0.1.0) without a no-op bump commit
pnpm release:tag -- --current

# Incremental bumps (computed from max(package.json, highest local/remote v* tag))
pnpm release:tag -- patch
pnpm release:tag -- minor
pnpm release:tag -- 0.2.0

# Prerelease flow (tags containing "-" are published as GitHub prereleases)
pnpm release:tag -- patch --pre beta      # e.g. 0.2.0 -> 0.2.1-beta.1
pnpm release:tag -- prerelease            # e.g. 0.2.1-beta.1 -> 0.2.1-beta.2
pnpm release:tag -- prerelease --pre rc   # e.g. 0.2.1-beta.2 -> 0.2.1-rc.1
pnpm release:tag -- 0.2.1                 # promote to stable

# Optional: manually dispatch an x64 or universal build and attach it to the same release
gh workflow run release-mac.yml -f arch=universal -f version=0.1.0 -f create_release=true
```

<!-- rabbet:claim key=doc-release-tag-separation-rationale kind=rationale supports=entity-77ddbb3e9b9aec97,entity-59869e07506869c4,entity-29e9ab9e9e234851 -->
`scripts/release-tag.sh` is intentionally kept separate from `apps/desktop/scripts/release-mac.sh`: `release-mac.sh` is the artifact build, castLabs EVS VMP signing, Apple codesigning, notarization, and Widevine DRM verification pipeline invoked both locally (including by `install-mac.sh`) and inside `.github/workflows/release-mac.yml`, whereas `scripts/release-tag.sh` is the upstream git release-trigger script that bumps manifests, creates an annotated `v<semver>` tag, and pushes to trigger GitHub Actions.

### Required GitHub Actions Secrets

All signing keys, API keys, and EVS credentials are decoded into `$RUNNER_TEMP` with `0600` permissions (and imported into a temporary keychain destroyed in an `if: always()` cleanup step):

| Secret | Required | Description |
| --- | --- | --- |
| `APPLE_CERTIFICATE_P12_B64` | Yes | Single-line base64-encoded Developer ID Application `.p12` certificate + private key archive. |
| `APPLE_CERTIFICATE_PASSWORD` | Yes | Password protecting the `.p12` archive. |
| `APPLE_SIGNING_IDENTITY` | Yes | Developer ID Application certificate name (`Developer ID Application: <Name> (<TEAMID>)`). |
| `APPLE_TEAM_ID` | Yes | 10-character Apple Developer Team ID. |
| `APP_STORE_CONNECT_API_KEY_ID` | Yes | App Store Connect API Key ID used by `xcrun notarytool`. |
| `APP_STORE_CONNECT_API_ISSUER_ID` | Yes | App Store Connect API Issuer UUID used by `xcrun notarytool`. |
| `APP_STORE_CONNECT_API_KEY_P8_B64` | Yes | Single-line base64-encoded `AuthKey_<KEY_ID>.p8` private key (written to `$RUNNER_TEMP/AuthKey.p8` with `chmod 600`). |
| `EVS_CONFIG_B64` | Yes (or account/password below) | Single-line base64-encoded `~/.config/evs/config.json` containing the castLabs EVS account and Cognito refresh token (`EVS_CONFIG_FILE`). |
| `EVS_ACCOUNT_NAME` | Optional fallback | castLabs EVS account name used if `EVS_CONFIG_B64` is absent or its refresh token expires. |
| `EVS_PASSWD` | Optional fallback | castLabs EVS account password paired with `EVS_ACCOUNT_NAME`. |
| `APPLE_PROVISIONING_PROFILE_BASE64` | Optional (enables Touch ID Passkeys) | Single-line base64-encoded macOS Developer ID `.provisionprofile` for `com.tilde.browser`. When configured, CI decodes it to `$RUNNER_TEMP/embedded.provisionprofile` and passes `--provisioning-profile` to `release-mac.sh`; when unset, CI builds cleanly without Touch ID WebAuthn. |

### Rotating Secrets

Never echo or commit secret values. Pipe values directly into `gh secret set` against the repository:

```bash
# 1. Rotate Developer ID .p12 certificate (export from login keychain to a temp file and clean up immediately)
P12_PASS="$(openssl rand -base64 32)"
P12_TMP="$(mktemp /tmp/tilde-devid.XXXXXX.p12)"
trap 'rm -f "${P12_TMP}"' EXIT
security export -k ~/Library/Keychains/login.keychain-db -t identities -f pkcs12 -P "${P12_PASS}" -o "${P12_TMP}"
base64 -i "${P12_TMP}" | tr -d '\n' | gh secret set APPLE_CERTIFICATE_P12_B64
printf '%s' "${P12_PASS}" | gh secret set APPLE_CERTIFICATE_PASSWORD
rm -f "${P12_TMP}"

# 2. Rotate App Store Connect API key (.p8)
base64 -i ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8 | tr -d '\n' | gh secret set APP_STORE_CONNECT_API_KEY_P8_B64
printf '%s' "<KEY_ID>" | gh secret set APP_STORE_CONNECT_API_KEY_ID
printf '%s' "<ISSUER_UUID>" | gh secret set APP_STORE_CONNECT_API_ISSUER_ID

# 3. Refresh castLabs EVS config token (or configure username/password fallback)
uv run --with castlabs-evs python -m castlabs_evs.account login
base64 -i ~/.config/evs/config.json | tr -d '\n' | gh secret set EVS_CONFIG_B64

# 4. Refresh macOS Developer ID provisioning profile for Touch ID WebAuthn passkeys (optional)
base64 -i ~/.config/tilde/embedded.provisionprofile | tr -d '\n' | gh secret set APPLE_PROVISIONING_PROFILE_BASE64
```
