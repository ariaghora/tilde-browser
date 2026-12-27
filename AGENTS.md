# Tilde Agent Guidelines

## Electron `WebContentsView` Layering & Zero-Occlusion Rule

<!-- dowel:claim key=native-view-z-order kind=derived_fact supports=entity-725e44a195b2b2d0 -->
Tilde renders live web pages in native Electron `WebContentsView` children inside a single `BaseWindow`. CSS `z-index` and `ReactDOM.createPortal(..., document.body)` **cannot** escape the `WebContentsView` that owns the DOM document.

### Native View Z-Order (`MainWindow.reconcileViewStack`)

From bottom to top inside `window.contentView`:

1. `chromeView` — base shell chrome (top/side tab bar, pinned pane headers, gutters, background)
2. Tiled pane `WebContentsView`s
3. `#pane-header` — auto-hide floating pane titlebar view (~28–36px tall, clipped to header bounds)
4. Floating panes in ascending `zIndex` order:
   a. `#floating-pane=<paneId>` chrome/rim `WebContentsView`
   b. Floating pane live web `WebContentsView`
5. `#swipe-indicator` — two-finger trackpad back/forward edge-chevron overlay
6. `#find-bar` — Find-in-Page overlay
7. `#top-popover` — unified full-window transparent top-layer popover & HUD host (`TopPopoverHost.tsx` / `TopPopoverController`)
8. `#extensions-manager` — Extensions Manager overlay
9. `#settings` — Settings modal overlay
10. `#command` — Command Bar overlay
11. Drag overlay child `BrowserWindow` (floats above all `contentView` layers)

### Hard Invariant

<!-- dowel:claim key=zero-occlusion-invariant kind=rationale supports=entity-725e44a195b2b2d0,entity-4467ecc5b6b2d9a5,entity-fbe0802f7f22ebc0 -->
- **NEVER** render interactive menus, context menus, popovers, dropdowns, autocompletes, or modals inside `chromeView`, `#pane-header`, or `#floating-pane=<id>` (no `createPortal(..., document.body)` and no overflowing `position: fixed` / `position: absolute` menus in base shell components). Any such DOM will be occluded behind live pane `WebContentsView`s or clipped by the header strip height.

### Required Pattern for Any Shell Menu or Popover

<!-- dowel:claim key=top-popover-pattern kind=derived_fact supports=entity-e4a8a8eb84b7dbc8,entity-3d08a8670673df22,entity-a902171fc5191057,entity-660942dc30caa1a3 relies=signature -->
1. Add a `TopPopoverKind` member (and any target IDs) identically in `apps/desktop/src/shared/contract.ts` and `packages/ui/src/bridge-types.ts`, and allowlist it in `sanitizeTopPopoverKind` + `openTopPopover` IPC handling in `apps/desktop/src/main/window-manager.ts`.
2. From the base shell trigger, call `bridge.openTopPopover({ kind, anchorRect, placement, ... })` with window-space coordinates (translate view-local rects when invoked from `#pane-header` or `#floating-pane`).
3. Render the Liquid Glass menu/popover inside `packages/ui/src/shell/TopPopoverHost.tsx` (which mounts in `#top-popover` above all tiled and floating panes in Electron, and mounts inline in `App.tsx` for browser mock preview). For cross-view actions back into `chromeView` (such as inline rename), emit an explicit main-process IPC request (`requestTabRename`, etc.).
4. Alternatively, use a dedicated top-layer `WebContentsView` stacked above panes in `reconcileViewStack`, or a native Electron `Menu.popup`.

### Automated Guardrails & Verification

<!-- dowel:claim key=automated-guardrails-and-smoke-check kind=derived_fact supports=entity-a39d4c4f344e9df0,entity-7f08480aa4f98f5e,entity-c96738c227bf55c1 -->
- **Static guardrail test:** `apps/desktop/test/overlay-layering-guardrail.test.mts` runs automatically with `pnpm --dir apps/desktop test`. It scans all `.ts`/`.tsx` files under `packages/ui/src/shell/` on a default-deny basis and fails if any non-allowlisted base shell file uses `createPortal`, `role="menu"`, `role="listbox"`, `role="dialog"`, or `aria-modal`.
- **Live z-order smoke check:** Whenever adding a new `TopPopoverKind` or overlay view, add a live assertion in `apps/desktop/src/main/smoke-check.ts` proving the overlay's `WebContentsView` mounts strictly above all tiled and floating pane views in `window.contentView.children` and detaches cleanly on close.

## Targeted, Silent Live E2E Standard

<!-- rabbet:claim key=targeted-silent-e2e-standard kind=derived_fact supports=entity-c0aa2d9894c97fce,entity-2c639a3f1d1b037c,entity-7f08480aa4f98f5e,entity-90ba05fc141574f3,entity-c96738c227bf55c1,entity-9c416081d4e3d55e -->
<!-- dowel:claim key=targeted-silent-e2e-standard kind=derived_fact supports=entity-c0aa2d9894c97fce,entity-2c639a3f1d1b037c,entity-7f08480aa4f98f5e,entity-90ba05fc141574f3,entity-c96738c227bf55c1 -->
- **Targeted suites first:** During feature or bugfix work, run ONLY the targeted suite(s) relevant to your change via `pnpm --dir apps/desktop smoke -- --suite=<suite1,suite2>` (list available suites with `pnpm --dir apps/desktop smoke -- --list-suites` or `pnpm --dir apps/desktop smoke:list`). Reserve full `--smoke-check` (all silent suites) for milestone/release gates.
- **Strictly silent & hidden by default:** Default `--smoke-check` runs MUST remain 100% invisible on macOS (Dock hidden via `app.dock?.hide()`, zero visible windows, zero `app.focus({ steal: true })`, zero focus theft). Never pass `--allow-visible-windows` (or `TILDE_SMOKE_ALLOW_VISIBLE=1`) unless explicitly testing OS-level window z-order (`window-focus-os`), and keep `apps/desktop/test/silent-e2e-guardrail.test.mts` green.

## Core Repository Rules

<!-- dowel:claim key=macos-castlabs-runtime kind=derived_fact supports=entity-c96738c227bf55c1 -->
- **Platform & Runtime:** macOS-only Electron app built on castLabs Electron (`github:castlabs/electron-releases`) for Widevine DRM support.
- **Visual System:** Follow `DESIGN.md` using canonical tokens (`packages/ui/src/tokens.css`) and shared controls (`packages/ui/src/primitives/`). Use one flat native macOS material (`.tilde-popover-surface`, `.tilde-sheet-surface`) with macOS system blue (`#0A84FF`) everywhere—never add SVG displacement lens filters, specular rims, gradient fills, or pointer-tracking glare—and keep the visual guardrail suite (`pnpm --dir apps/desktop test`) green.
- **Process Hygiene:** Always verify no stray Electron test/smoke-check processes remain running after local verification.
