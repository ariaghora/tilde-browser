# Tilde Design System

Authoritative native macOS system-adaptive Dark & Light design specification for humans and coding agents working on Tilde (`packages/ui`). Every token lives in `packages/ui/src/tokens.css` (aligned with `design/browser-visuals.design.json`'s `theme=dark` / `theme=light` modes), every reusable control lives in `packages/ui/src/primitives/`, and every invariant below is enforced by the visual guardrail suite.

---

## 1. Surface Hierarchy & Flat Material Policy

<!-- rabbet:claim key=flat-macos-material-policy kind=rationale supports=entity-c99d556d64eeb2dd,entity-c99d526d64eeadc4,entity-2cd879fc9dd3436d -->
<!-- dowel:claim key=flat-macos-material-policy kind=rationale supports=entity-c99d556d64eeb2dd,entity-c99d526d64eeadc4,entity-2cd879fc9dd3436d -->
Tilde uses **one flat native macOS material everywhere** across window chrome, popovers, menus, HUDs, tabs, and sheets.

- **Banned material effects:** Never use SVG displacement lens filters (`feDisplacementMap`, `LiquidGlassLensFilter`), multi-layer specular rims, gradient surface fills, or pointer-tracking glare (`trackGlassPointer`).
- **Exactly three elevation levels:**

| Level | Surface | Dark Value | Light Value | Usage |
| --- | --- | --- | --- | --- |
| **1. Window & Chrome** | `--color-backdrop` / `--color-island` / `--color-surface-group` / `--color-window-tint` | `#08090b` / `#16171a` / `rgba(255, 255, 255, 0.04)` / `rgba(8, 9, 11, 0.50)` | `#e3e4e8` / `#f7f7f9` / `rgba(0, 0, 0, 0.035)` / `rgba(227, 228, 232, 0.72)` | Window frame backdrop, vibrancy tint, tab bar, sidebar, pane headers, `about:blank` pane surface. Use `--color-surface-group` **exclusively** for Settings grouped lists. |
| **2. Popover / Menu / HUD** | `--color-surface-popover` via `.tilde-popover-surface` | `rgba(28, 29, 33, 0.96)` | `rgba(249, 249, 251, 0.96)` | Context menus, dropdowns, Site Info, Downloads, Extensions Manager, Command Bar, Find Bar, Link Hover pill, Toasts, Permission prompts. Radius `10px`, `inset 0 0 0 1px var(--hairline-surface)`, `var(--shadow-hud)` / `var(--shadow-popover)`, `backdrop-filter: blur(24px) saturate(1.3)`. |
| **3. Sheet** | `--color-surface-sheet` over `--color-scrim` via `.tilde-sheet-surface` | `rgba(28, 29, 33, 0.96)` over `rgba(8, 9, 11, 0.50)` | `rgba(249, 249, 251, 0.96)` over `rgba(0, 0, 0, 0.28)` | Settings modal, HTTP Auth sheet, Clear Browsing Data sheet. Radius `12px`, `inset 0 0 0 1px var(--hairline-surface)`, `var(--shadow-sheet)`, `backdrop-filter: blur(24px) saturate(1.3)`. |

### System-Adaptive Appearance (`data-theme`)

<!-- rabbet:claim key=system-adaptive-theme-tokens kind=derived_fact supports=entity-2cd879fc9dd3436d,entity-172a25cb012d8b19,entity-dff9806cbfd99444 -->
<!-- dowel:claim key=system-adaptive-theme-tokens kind=derived_fact supports=entity-2cd879fc9dd3436d,entity-172a25cb012d8b19,entity-dff9806cbfd99444 -->
Tilde adapts cleanly to macOS appearance using a single semantic token layer in `packages/ui/src/tokens.css`:

- **Dark default (`:root`):** Sets `color-scheme: dark` and defines all Dark mode surface, hairline, accent, text, control, and shadow tokens.
- **Explicit Light mode (`:root[data-theme='light']`):** Sets `color-scheme: light` and overrides every color and shadow token with macOS HIG Light values. In Electron, the resolved `data-theme="dark" | "light"` attribute is driven by `nativeTheme` (System) or the user's explicit Appearance setting in Settings.
- **Automatic fallback (`@media (prefers-color-scheme: light) { :root:not([data-theme='dark']) }`):** Mirrors the Light token overrides automatically for standalone browser preview and initial paint before JS applies `data-theme`.

### Web-Page Canvas Invariant

<!-- rabbet:claim key=web-page-canvas-invariant kind=rationale supports=entity-2cd879fc9dd3436d,entity-172a25cb012d8b19 -->
<!-- dowel:claim key=web-page-canvas-invariant kind=rationale supports=entity-2cd879fc9dd3436d,entity-172a25cb012d8b19 -->
Real web pages **always** render on a standard `#ffffff` base canvas background (never the dark shell `--color-island` color), regardless of whether Tilde is in Dark or Light mode. Many websites (such as Hacker News or unstyled HTML documents) omit an explicit root `html`/`body` background and rely on the browser's default white canvas; using a dark `WebContentsView` background bleeds dark strips around narrow or unstyled pages. Only `about:blank` panes match `--color-island` (`#16171a` in Dark, `#f7f7f9` in Light) so empty panes integrate cleanly with shell chrome.

---

## 2. Hairline Rules

Use **only** the three canonical hairlines—never invent ad-hoc white or black alpha border values or stack double borders:

| Token | Dark | Light | Use |
| --- | --- | --- | --- |
| `--hairline-divider` | `rgba(255, 255, 255, 0.08)` | `rgba(0, 0, 0, 0.08)` | Internal separators between menu sections, list items, settings rows, and split sections. |
| `--hairline-surface` | `rgba(255, 255, 255, 0.12)` | `rgba(0, 0, 0, 0.12)` | Outer `1px` inset rim on `.tilde-popover-surface`, `.tilde-sheet-surface`, inputs, buttons, and active chrome pills. |
| `--hairline-pane` | `rgba(255, 255, 255, 0.14)` | `rgba(0, 0, 0, 0.14)` | Outer `1px` border framing tiled and floating web panes. |

Prefer `box-shadow: inset 0 0 0 1px var(--hairline-*)` on elevated surfaces so strokes stay crisp without shifting box dimensions.

---

## 3. Accent & Semantic Color Policy

### Single Canonical Accent: macOS System Blue (`#0A84FF` Dark / `#007AFF` Light)

<!-- rabbet:claim key=canonical-macos-blue-accent kind=rationale supports=entity-2cd879fc9dd3436d,entity-a8333f3d3f6b851c,entity-35c1d7c008f1f67f,entity-172a25cb012d8b19,entity-ace03e40cf0820d9,entity-ace3cb40cf0b4647,entity-ace3cd40cf0b49ad,entity-ace3cc40cf0b47fa -->
<!-- dowel:claim key=canonical-macos-blue-accent kind=rationale supports=entity-2cd879fc9dd3436d,entity-a8333f3d3f6b851c,entity-35c1d7c008f1f67f -->
Tilde uses **macOS system blue** (`--color-accent: #0a84ff` in Dark, `#007aff` in Light) with white foreground (`--color-on-accent: #ffffff`) on default primary buttons, and `--color-accent-text` (`#0a84ff` in Dark, `#0066d6` in Light) for WCAG AA contrast on small accent text over light surfaces. Never use legacy periwinkle (`#7AA2FF`) or ad-hoc blue opacities.

Strictly **three strengths only**:

| Strength | Token | Dark | Light | Allowed Uses |
| --- | --- | --- | --- | --- |
| **Solid** | `--color-accent` | `#0a84ff` | `#007aff` | Default/primary button fill (with `--color-on-accent: #ffffff`), active switches/checkboxes/radios, active indicator bars, active toggle icons. |
| **Text accent** | `--color-accent-text` | `#0a84ff` | `#0066d6` | Inline links and small accent labels on light/white surfaces (passes WCAG AA `>= 4.5:1` where `#007aff` is ~4.0:1). |
| **Selection wash** | `--color-accent-fill` | `rgba(10, 132, 255, 0.18)` | `rgba(0, 122, 255, 0.14)` | Selected sidebar/list/menu rows, highlighted Command Bar results, active segmented/filter pills. |
| **Focus ring** | `--color-accent-ring` | `rgba(10, 132, 255, 0.40)` | `rgba(0, 122, 255, 0.40)` | Keyboard `:focus-visible` outlines and active drag-and-drop insertion/target rings. |

### Neutral & Semantic Colors (Single Token Per Meaning)

| Role | Token | Dark | Light | Guidance |
| --- | --- | --- | --- | --- |
| Hover fill | `--color-hover` | `rgba(255, 255, 255, 0.06)` | `rgba(0, 0, 0, 0.05)` | Neutral pointer hover background on interactive items. |
| Pressed fill | `--color-pressed` | `rgba(255, 255, 255, 0.10)` | `rgba(0, 0, 0, 0.09)` | Active/mousedown state on neutral controls. |
| Primary text | `--color-text` | `#ededf0` | `#1d1d1f` | Titles, commands, primary labels, active tabs. |
| Secondary text | `--color-text-secondary` | `#a0a2ab` | `rgba(29, 29, 31, 0.68)` | Descriptions, inactive tab titles, secondary icons, section headers. |
| Muted text | `--color-text-muted` | `#858790` | `#63656e` | Placeholders, keycaps, metadata counts, fallback icons (WCAG AA compliant). |
| Tertiary text | `--color-text-tertiary` | `rgba(237, 237, 240, 0.46)` | `rgba(29, 29, 31, 0.46)` | Low-emphasis hints, disabled affordances, and subtle chrome captions. |
| Warning | `--color-warning` | `#f5b951` | `#b25000` | Single warning color across the entire app (insecure HTTP, caution states). |
| Warning fill | `--color-warning-fill` | `rgba(245, 185, 81, 0.14)` | `rgba(178, 80, 0, 0.12)` | Subtle fill behind warning badges and caution callouts. |
| Danger | `--color-danger` | `#ff453a` | `#d70015` | macOS system red for destructive actions, blocked indicators, critical errors. |
| Danger fill | `--color-danger-fill` | `rgba(255, 69, 58, 0.14)` | `rgba(215, 0, 21, 0.12)` | Subtle fill behind destructive buttons, danger badges, and error banners. |
| Success | `--color-success` | `#30d158` | `#248a3d` | Restrained, muted use only (completed download checkmark, verified status). Never decorative neon fills. |
| Success fill | `--color-success-fill` | `rgba(48, 209, 88, 0.14)` | `rgba(36, 138, 61, 0.12)` | Subtle fill behind verified status pills and positive diff lines. |

### Semantic Chrome, Control & Shadow Tokens

Use these semantic helper tokens instead of ad-hoc white/black alpha overlays or raw `box-shadow` literals:

| Role | Token | Dark | Light |
| --- | --- | --- | --- |
| Control surface (rest) | `--color-surface-control` | `rgba(255, 255, 255, 0.06)` | `rgba(0, 0, 0, 0.045)` |
| Control surface (hover) | `--color-surface-control-hover` | `rgba(255, 255, 255, 0.10)` | `rgba(0, 0, 0, 0.08)` |
| Control surface (active) | `--color-surface-control-active` | `rgba(255, 255, 255, 0.14)` | `rgba(0, 0, 0, 0.12)` |
| Text input field | `--color-surface-input` | `rgba(8, 9, 11, 0.55)` | `#ffffff` |
| Scrollbar thumb | `--color-scrollbar-thumb` | `rgba(255, 255, 255, 0.16)` | `rgba(0, 0, 0, 0.18)` |
| Scrollbar thumb (hover) | `--color-scrollbar-thumb-hover` | `rgba(255, 255, 255, 0.28)` | `rgba(0, 0, 0, 0.32)` |
| Neutral badge fill | `--color-badge-bg` | `rgba(255, 255, 255, 0.07)` | `rgba(0, 0, 0, 0.06)` |
| Active tab background | `--color-tab-active-bg` | `rgba(255, 255, 255, 0.10)` | `rgba(255, 255, 255, 0.85)` |
| Hover tab background | `--color-tab-hover-bg` | `rgba(255, 255, 255, 0.06)` | `rgba(0, 0, 0, 0.05)` |
| Pane rim (rest / active) | `--color-pane-rim` / `--color-pane-rim-active` | `var(--hairline-pane)` / `var(--color-accent)` | `var(--hairline-pane)` / `var(--color-accent)` |
| Split gutter hover | `--color-gutter-hover` | `rgba(255, 255, 255, 0.14)` | `rgba(0, 0, 0, 0.14)` |
| Popover / HUD shadow | `--shadow-popover` / `--shadow-hud` | `0 10px 28px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.34)` | `0 8px 24px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08)` |
| Sheet shadow | `--shadow-sheet` | `0 22px 60px rgba(0, 0, 0, 0.62), 0 2px 10px rgba(0, 0, 0, 0.40)` | `0 20px 50px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.10)` |
| Floating pane shadow | `--shadow-floating-pane` | `0 18px 48px rgba(0, 0, 0, 0.54), 0 2px 8px rgba(0, 0, 0, 0.36)` | `0 16px 40px rgba(0, 0, 0, 0.16), 0 2px 8px rgba(0, 0, 0, 0.09)` |

---

## 4. Interaction States

- **No hover layout shift:** Hover, focus, active, and selected states must **never** alter width, height, padding, margin, border width, or font weight, and must never apply `translate` or `scale` transforms that displace neighboring elements.
- **No `cursor: pointer`:** Native macOS desktop controls keep `cursor: default` (matching AppKit/SwiftUI). Use `cursor: text` exclusively on editable text inputs and resize cursors exclusively on pane split/float resize handles.
- **Hover & Press:** Transition neutral backgrounds from `transparent` to `--color-hover` (`60ms`) and `--color-pressed` (`35ms`).
- **Keyboard focus:** Apply focus rings strictly on `:focus-visible` (`box-shadow: 0 0 0 2px var(--color-accent-ring)` or `inset 0 0 0 1px var(--color-accent), 0 0 0 2px var(--color-accent-ring)`), never on mouse clicks.
- **Disabled controls:** Reduce opacity to `0.42`, disable pointer events (`pointer-events: none` or `disabled`), and suppress hover/press fills.

---

## 5. Row & Control Density Table

Every interactive row and control snaps to an explicit height token from `packages/ui/src/tokens.css`:

| Token | Height | Surface / Control |
| --- | --- | --- |
| `--size-btn` | `24px` | Compact toolbar icon buttons, pane header buttons, inline badge/clear buttons. |
| `--size-menu-row` | `26px` | Context menu items, dropdown menu items, tab group picker rows. |
| `--size-tab` | `28px` | Top tab items and vertical sidebar tab items. |
| `--size-pane-header` | `28px` | Pinned and floating pane titlebars. |
| `--size-control` | `28px` | Standard buttons, text inputs, selects, segmented controls, search fields. |
| `--size-list-row` | `32px` | Command Bar results, autocomplete rows, Downloads/Extensions/Sidebar list rows. |
| `--size-settings-row` | `40px` | Single-line Settings rows (label + control). |
| `--size-settings-row-desc` | `52px` | Two-line Settings rows (label + description + control). |

---

## 6. Typography Scale

- **Families:**
  - `--font-sans`: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", sans-serif` — all UI chrome.
  - `--font-mono`: `"SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace` — **URLs, code, technical identifiers, and keyboard shortcuts only**.
- **Sizes (4 steps only):**
  - `--font-size-xs: 11px` — keycaps, badges, timestamps, subtle metadata, compact section headers.
  - `--font-size-sm: 12px` — tabs, pane headers, compact controls, secondary descriptions.
  - `--font-size-md: 13px` — default macOS UI body, menu items, buttons, inputs, list/settings labels.
  - `--font-size-lg: 15px` — sheet titles, section page headings, empty-state headlines.
- **Weights (3 steps only):** `--font-weight-regular: 400`, `--font-weight-medium: 500`, `--font-weight-semibold: 600`.
- **No uppercase tracked headers:** Never apply `text-transform: uppercase` with expanded `letter-spacing` to section titles or group labels. Render section headers in normal case (`11px` or `12px`, weight `600`, `--color-text-secondary` or `--color-text-muted`).
- **Numeric alignment:** Apply `font-variant-numeric: tabular-nums` to counts, percentages, file sizes, and timers.

---

## 7. Radii Scale

Use only the seven canonical radius tokens:

| Token | Value | Use |
| --- | --- | --- |
| `--radius-keycap` | `4px` | Keyboard shortcut keycaps (`⌘K`), compact inline tags. |
| `--radius-control` | `6px` | Buttons, inputs, selects, menu rows, tabs, segmented items. |
| `--radius-group` | `8px` | Settings grouped list containers, nested cards, sidebar group wells. |
| `--radius-popover` | `10px` | Popovers, context menus, Command Bar, Find Bar, HUD cards (`.tilde-popover-surface`). |
| `--radius-sheet` | `12px` | Modal sheets: Settings, HTTP Auth, Clear Browsing Data (`.tilde-sheet-surface`). |
| `--radius-pane` | `12px` | Tiled and floating web pane frames. |
| `--radius-pill` | `999px` | Circular icon badges, status dots, switches, pill counters. |

---

## 8. Icons, Favicons & Badges

### Icons
- Standard icon size is **`16px × 16px`** with crisp `1.5px` stroke weight inheriting `currentColor` (`packages/ui/src/shared/icons.tsx`).
- Use `14px` only inside `24px` compact buttons (`--size-btn`) or inline status indicators where `16px` would crowd the padding.

### Favicons
- Render site favicons at `16px × 16px` (`--radius-keycap` clipping when framed).
- **Neutral globe fallback:** When a page has no favicon or loading fails, render a neutral monochrome globe icon (`--color-text-muted`). Never generate colorful hashed-letter monogram squares.

### Badges
- Badges display short counts or single-word states only (e.g., `3`, `Pinned`, `Blocked`).
- Style with `--font-size-xs` (`11px`), `--font-weight-medium` (`500`), `tabular-nums`, `--radius-pill` (or `--radius-keycap` for rectangular tags).
- Use neutral `--color-hover` with `inset 0 0 0 1px var(--hairline-divider)` by default, or semantic fills (`--color-accent-fill`, `--color-danger-fill`) only when state requires emphasis.

---

## 9. Copy Rules

- **Title Case** for commands, menu items, buttons, tab/section headers, and sheet titles (e.g., `New Tab`, `Split Right`, `Clear Browsing Data…`).
- **Sentence case** for descriptions, helper copy, confirmation bodies, empty states, and toasts (e.g., `Cookies and cached site data will be removed.`).
- **Ellipsis (`…`) strictly before dialogs:** Append `…` only when an action opens a dialog, sheet, or prompt before completing (e.g., `Clear Browsing Data…`, `Rename Group…`). Immediate actions never end with `…`.
- **`Block` everywhere:** Use `Block` (never `Deny`, `Disallow`, or `Mute`) consistently for permissions and content blocking across Site Info, prompts, and Settings.
- **No `·` or `—` separators:** Never join metadata fragments with middle dots (`·`) or em dashes (`—`) in UI chrome. Separate distinct fields with spacing, dedicated columns, or a secondary line.

---

## 10. Fast Motion Scale

Tilde's animations are crisp, fast, and non-bouncy, bounded to `130ms` max for interactive UI:

| Token | Value | Use |
| --- | --- | --- |
| `--dur-press` | `35ms` | Active/mousedown state response. |
| `--dur-hover` | `60ms` | Hover background and foreground transitions. |
| `--dur-exit` | `70ms` | Popover, menu, and toast dismissal (`--ease-fast-in`). |
| `--dur-control` | `90ms` | Switches, checkboxes, focus rings, icon toggles. |
| `--dur-enter` | `100ms` | Popover, menu, and sheet entrance (`--ease-fast-out`). |
| `--dur-layout` | `130ms` | Sidebar collapse, pane resize chrome, tab reorder transitions. |
| `--ease-fast-out` | `cubic-bezier(0.2, 0, 0, 1)` | Entrances and state changes. |
| `--ease-fast-in` | `cubic-bezier(0.4, 0, 1, 1)` | Exits and dismissals. |

<!-- dowel:claim key=reduced-motion-collapse kind=derived_fact supports=entity-40625fdf3fece859,entity-f91016bf14c6ed03 -->
Both `[data-reduced-motion='true']` and `@media (prefers-reduced-motion: reduce)` collapse every `--dur-*` token to `0ms`.

---

## 11. Primitives Inventory (`packages/ui/src/primitives/`)

All shared UI building blocks live in `packages/ui/src/primitives/` and consume `packages/ui/src/tokens.css` directly. Feature modules under `shell/`, `command/`, and `overlay/` must compose these primitives instead of hand-rolling local button, menu, row, or surface styles:

- **Surfaces:** `PopoverSurface` (`.tilde-popover-surface`), `SheetSurface` (`.tilde-sheet-surface`), `GroupSurface` (`--color-surface-group` for Settings grouped lists), `Divider` (`--hairline-divider`).
- **Actions & Controls:** `Button` (variants: `primary` with `--color-accent`/`--color-on-accent`, `secondary`, `ghost`, `danger`), `IconButton` (`--size-btn: 24px`), `Switch`, `Input` / `SearchInput`, `Select`, `SegmentedControl`.
- **Menus & Lists:** `Menu`, `MenuItem` (`--size-menu-row: 26px`), `MenuSeparator`, `ListRow` (`--size-list-row: 32px`), `SettingsRow` (`--size-settings-row: 40px` / `--size-settings-row-desc: 52px`), `SectionHeader`.
- **Feedback & Metadata:** `Badge`, `Keycap` (`--radius-keycap`, `--font-mono`, `--font-size-xs`).

---

## 12. Automated "Never Ship" Visual Guardrails

<!-- dowel:claim key=overlay-and-visual-guardrails kind=derived_fact supports=entity-a39d4c4f344e9df0 -->
Run via `pnpm --dir apps/desktop test` alongside `apps/desktop/test/overlay-layering-guardrail.test.mts`. Changes that violate any rule below fail CI and must not ship:

1. **Zero-occlusion layering:** Base shell chrome under `packages/ui/src/shell/` never renders `createPortal`, `role="menu"`, `role="listbox"`, `role="dialog"`, or `aria-modal` (`apps/desktop/test/overlay-layering-guardrail.test.mts`).
2. **No legacy periwinkle or off-scale accent:** No `#7aa2ff` / `rgba(122, 162, 255, ...)` or blue accent opacities outside `--color-accent`, `--color-accent-text`, `--color-accent-fill`, and `--color-accent-ring`.
3. **Flat material only:** No SVG displacement lenses (`feDisplacementMap`, `LiquidGlassLensFilter`), no multi-layer specular rim shadows, no gradient surface fills, and no pointer-tracking glare (`trackGlassPointer`).
4. **Native macOS cursors:** No `cursor: pointer` on desktop UI chrome controls.
5. **No uppercase tracked headers:** No `text-transform: uppercase` combined with wide `letter-spacing` on headings or section labels.
6. **No hover layout shift:** No hover rules mutating dimensions, padding, border widths, or applying layout-shifting transforms.
7. **Canonical copy & fallback icons:** No `·` or `—` metadata separators, no `Deny`/`Disallow` permission verbs (use `Block`), and neutral globe fallback favicons instead of colored letter monograms.
