<p>
  <img src="assets/icons/tilde-icon.svg" alt="Tilde icon" width="48" height="48" />
</p>

# Tilde

<!-- dowel:claim key=readme-overview-runtime kind=derived_fact supports=entity-c96738c227bf55c1,entity-4ad0e3feef7a78de -->
Tilde is a macOS-only tiling web browser built on [castLabs Electron](https://github.com/castlabs/electron-releases) (`v45.5.0+wvcus`) with Widevine DRM support. It organizes browsing around a `Window -> Tab -> Pane` hierarchy, where each pane renders a single web page inside a native Electron `WebContentsView`.

## Features

- **Tiling and floating panes**: N-ary split layout with equal default splits, neighbor-only gutter resizing, pane zoom, equalize/rotate/swap operations, drag-and-dock repositioning, link drag-to-split, `⌥`-click to open a link in a vertical split, `⌥⇧`-click to open a link in a floating pane, and floating panes stacked above tiled content.
- **Tab bar and chrome modes**: Toggleable tab bar (`top`, `side`, or `hidden` via `⌘/` and `⌥⌘/`), sidebar tab groups, pinned tabs, automatic and custom tab naming, and optional auto-hide pane titlebars (`⇧⌘H`).
- **Navigation and workspace tools**: Command Bar (`⌘K`), inline URL autocomplete (`⌘L`), Find in Page (`⌘F`), downloads manager, persistent workspace/history/bookmarks storage, and reopen last closed tab or pane (`⇧⌘T`).
- **Settings, site data, and resilience**: Settings modal (`⌘,`), Clear Browsing Data (`⇧⌘⌫`) and per-site data cleanup, per-origin site permissions and Site Info popover, idle-pane Memory Saver, and page load-error / renderer crash recovery.
- **Web platform and macOS integration**: Chrome extension support (unpacked directories and `.crx` archives, toolbar actions, and popups), pane-aware DevTools in companion split (`⌥⌘I`) or detached (`⇧⌥⌘I`) mode, multi-window support (`⌘N`), two-finger trackpad back/forward swipe navigation, and Widevine DRM playback via castLabs Electron.

## Workspace Layout

| Path | Description |
| --- | --- |
| `packages/tiling-core` | Pure TypeScript N-ary tiling layout engine, workspace state model, docking geometry, command helpers, persistence, and design tokens (`@tilde/tiling-core`). |
| `packages/ui` | React 18 and Vite renderer UIs for the workspace shell, Command Bar, popovers/sheets, and drag-and-dock overlay (`@tilde/ui`). |
| `apps/desktop` | macOS Electron desktop shell, preload scripts, multi-`WebContentsView` window management, storage, Chrome extensions host, DRM verification, and packaging scripts (`@tilde/desktop`). |
| `assets/icons` | Vector app icon source (`tilde-icon.svg`), generated `.icns` / `.iconset` / PNG assets, and `generate-icons.swift`. |
| [`DESIGN.md`](DESIGN.md) | macOS dark-mode design specification, surface/token rules, shared primitives inventory, and automated visual guardrails. |
| [`docs/RELEASE-MACOS.md`](docs/RELEASE-MACOS.md) | macOS `.app`/`.dmg` packaging, castLabs EVS VMP signing, Apple Hardened Runtime codesigning, notarization, and Widevine DRM verification pipeline. |

## Development

### Prerequisites

<!-- dowel:claim key=readme-prerequisites kind=derived_fact supports=entity-e7622836fe1127cd -->
- **macOS** (Tilde targets macOS only)
- **Node.js** `>= 24` (declared in `packages/tiling-core/package.json`)
- **pnpm** (`packageManager` is set to `pnpm@8.13.1` in `package.json`)
- **Xcode Command Line Tools** (`/usr/bin/swift` for regenerating icons; `codesign`, `hdiutil`, and `xcrun` for packaging and signing)

### Install and Run

```bash
pnpm install
pnpm build
pnpm start
```

Other workspace commands:

```bash
# Typecheck all packages
pnpm typecheck

# Run tiling-core unit tests
pnpm test

# Run desktop unit tests (including overlay-layering and visual guardrails)
pnpm --dir apps/desktop test

# Run the live Electron smoke check
pnpm smoke

# Run the renderer UI in a browser with the mock bridge
pnpm --dir packages/ui dev

# Regenerate macOS icon assets from assets/icons/generate-icons.swift
pnpm icons
```

### Packaging and Release (macOS)

<!-- dowel:claim key=readme-packaging-unsigned kind=derived_fact supports=entity-7804142eb604e3e7,entity-c96738c227bf55c1 -->
To build an unsigned local `Tilde.app` and `.dmg` under `apps/desktop/release/` and run local Widevine CDM + EME verification without Apple or castLabs EVS credentials:

```bash
pnpm release:mac:unsigned
```

Additional packaging and verification commands:

```bash
# Build Tilde.app and install it directly into /Applications/Tilde.app
pnpm install:mac

# Install into ~/Applications and launch after installation
pnpm install:mac -- --dest ~/Applications --open

# Assemble Tilde.app and .dmg for the current host architecture
pnpm package:mac

# Assemble a universal (arm64 + x64) bundle
pnpm --dir apps/desktop package:mac:universal

# Inspect the full release sequence without modifying files or contacting external servers
pnpm --dir apps/desktop release:mac:dry-run

# Full castLabs EVS VMP-signed, Apple codesigned, and notarized release
pnpm release:mac

# Verify Widevine DRM against a packaged build or the dev build
pnpm verify:drm
pnpm --dir apps/desktop verify:drm:dev
```

See [`docs/RELEASE-MACOS.md`](docs/RELEASE-MACOS.md) for required environment variables, castLabs EVS VMP signing setup, Apple Developer ID codesigning, notarization options, and signing order constraints.

## Key Shortcuts

<!-- dowel:claim key=readme-key-shortcuts kind=derived_fact supports=entity-84a87c9b0472abd5 -->
Primary macOS shortcuts from `apps/desktop/src/main/app-menu.ts`:

| Action | Shortcut |
| --- | --- |
| New Window | `⌘N` |
| New Tab | `⌘T` |
| Next / Previous Tab | `⌃⇥` / `⌃⇧⇥` (`Ctrl+Tab` / `Ctrl+Shift+Tab`) |
| Jump to Tab 1–8 / Last Tab | `⌘1`–`⌘8` / `⌘9` |
| Reopen Last Closed (Tab or Pane) | `⇧⌘T` |
| Close Pane or Tab | `⌘W` |
| Close Window | `⇧⌘W` |
| Command Bar | `⌘K` |
| Focus URL Bar | `⌘L` |
| Reload Pane | `⌘R` |
| Hard Reload Pane | `⇧⌘R` |
| Back / Forward | `⌘[` / `⌘]` |
| Bookmark Active Page | `⌘B` |
| Copy Current URL | `⇧⌘C` |
| Find in Page / Next / Previous | `⌘F` / `⌘G` / `⇧⌘G` |
| Split Right / Split Down | `⌘D` / `⇧⌘D` |
| Float / Dock Active Pane | `⇧⌘F` |
| Toggle Zoom Pane | `⇧⌘↩` |
| Equalize Splits | `⇧⌘=` |
| Rotate Split | `⌥⌘R` |
| Focus Pane (Left / Right / Up / Down) | `⌥⌘←` / `→` / `↑` / `↓` |
| Swap Pane (Left / Right / Up / Down) | `⇧⌥⌘←` / `→` / `↑` / `↓` |
| Toggle Tab Bar | `⌘/` |
| Flip Tab Bar Top/Side | `⌥⌘/` |
| Auto-hide Pane Titlebars | `⇧⌘H` |
| Zoom In / Out / Actual Size | `⌘=` / `⌘-` / `⌘0` |
| Mute / Unmute Active Pane | `⌥⌘M` |
| Pane DevTools (Companion Split / Detached) | `⌥⌘I` / `⇧⌥⌘I` |
| View Page Source | `⌥⌘U` |
| Settings | `⌘,` |
| Clear Browsing Data | `⇧⌘⌫` |

## Contributing

Pull requests are not accepted for now. Tilde is developed using a specialized tool where PR-based collaboration is still under development.

If you encounter a bug or have feedback or a feature request, please open a GitHub issue. The maintainer will review opened issues and decide whether or not to address them.

## Project Status and License

<!-- rabbet:claim key=readme-version-and-license kind=derived_fact supports=entity-7804142eb604e3e7,entity-c96738c227bf55c1,entity-64ec98a5c1423a7e -->
<!-- dowel:claim key=readme-version-and-license kind=derived_fact supports=entity-7804142eb604e3e7,entity-c96738c227bf55c1 -->
- **Version**: `0.1.0` (`private: true` in `package.json`)
- **License**: Tilde is licensed under the [MIT License](LICENSE). Third-party runtime components, including [castLabs Electron](https://github.com/castlabs/electron-releases) and the Google Widevine CDM, are subject to their respective licenses and Widevine terms.
