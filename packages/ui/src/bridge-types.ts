/**
 * Shared IPC contract between the Tilde main/preload process and the three
 * renderer documents: the main workspace shell (`index.html`), the transparent
 * drag-and-docking overlay (`overlay.html`), and the transparent command bar
 * overlay (`command.html`).
 */

export type TabBarMode = 'hidden' | 'top' | 'side';

export type SplitDirection = 'horizontal' | 'vertical';

export type DockDirection = 'left' | 'right' | 'top' | 'bottom';

export type DropZoneKind =
  | 'pane-left'
  | 'pane-right'
  | 'pane-top'
  | 'pane-bottom'
  | 'pane-swap'
  | 'pane-navigate'
  | 'edge-left'
  | 'edge-right'
  | 'edge-top'
  | 'edge-bottom'
  | 'float-detach'
  | 'tab-bar'
  | 'window-detach';

export type DragKind = 'pane' | 'link';

export type SwipeGestureDirection = 'back' | 'forward';

export type SwipeGesturePhase = 'active' | 'committing' | 'cancelling';

export interface SwipeGestureSnapshot {
  paneId: string;
  direction: SwipeGestureDirection;
  /** Normalized swipe progress toward the commit threshold (0..1.25). */
  progress: number;
  /** True once progress crossed 1.0 and releasing will trigger navigation. */
  ready: boolean;
  phase: SwipeGesturePhase;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PaneSnapshot {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isAudible: boolean;
  isMuted: boolean;
  isActive: boolean;
  rect: Rect;
  headerRect: Rect;
  contentRect: Rect;
  reservesTrafficLights: boolean;
  /** Background colour of the loaded page, sent while titlebars are pinned. */
  pageBackground?: string;
  /** True when the pane's current URL is saved in bookmarks. */
  isBookmarked?: boolean;
  /** Page zoom factor (1.0 = 100%). Absent or 1 means default zoom. */
  zoomLevel?: number;
  /** True when DevTools is currently inspecting this pane. */
  devToolsOpen?: boolean;
  /** Active DevTools presentation mode for this pane, when open. */
  devToolsMode?: DevToolsMode | null;
  /** True when this pane hosts a docked companion DevTools view for another pane. */
  isDevToolsPane?: boolean;
}

export interface FloatingPaneSnapshot extends PaneSnapshot {
  /** Marks this pane as floating above the tiled workspace. */
  isFloating: true;
  /** Stacking order among floating panes (higher renders on top). */
  zIndex: number;
  /** True when the floating pane stays pinned above other panes/windows. */
  alwaysOnTop: boolean;
  /** Mirrors `isActive`: true when this floating pane is currently focused. */
  focused?: boolean;
  /** True when this floating pane can be closed. */
  canClose?: boolean;
}

export interface GutterSnapshot {
  splitPath: string;
  direction: SplitDirection;
  rect: Rect;
  hitRect: Rect;
  ratio: number;
}

export interface TabSummary {
  id: string;
  title: string;
  group: string;
  faviconUrl?: string;
  paneCount: number;
  isActive: boolean;
  isAudible: boolean;
  /** True when the tab's audio output is muted. */
  isMuted?: boolean;
}

export interface TabGroupSummary {
  id: string;
  name: string;
  collapsed?: boolean;
  color?: string;
  tabCount?: number;
}

export interface FindInPageSnapshot {
  paneId: string;
  open: boolean;
  query: string;
  activeMatchOrdinal: number;
  totalMatches: number;
  matchCase?: boolean;
  /** Monotonic token bumped on ⌘F to refocus and select the find input. */
  focusRequestId?: string | number;
}

export interface BookmarkEntry {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  folder?: string;
  createdAt?: number;
}

export type UrlSuggestionKind = 'pane' | 'tab' | 'bookmark' | 'history' | 'url' | 'search';

export interface UrlSuggestion {
  id: string;
  kind: UrlSuggestionKind;
  title: string;
  url: string;
  faviconUrl?: string;
  badge?: string;
  paneId?: string;
  tabId?: string;
  score?: number;
}

export type DownloadState = 'in_progress' | 'paused' | 'completed' | 'cancelled' | 'interrupted';

export interface DownloadItemSnapshot {
  id: string;
  filename: string;
  url: string;
  savePath?: string;
  receivedBytes: number;
  totalBytes: number;
  state: DownloadState;
  startedAt: number;
  completedAt?: number;
  speedBytesPerSec?: number;
  canResume?: boolean;
}

export interface ExtensionActionBadge {
  text?: string;
  backgroundColor?: string;
  textColor?: string;
}

export type ExtensionSource = 'unpacked' | 'crx';

export interface ExtensionItemSnapshot {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** Manifest format version (2 or 3). */
  manifestVersion?: number;
  enabled: boolean;
  pinned: boolean;
  /** True when currently loaded in the active Chromium browsing session. */
  loaded?: boolean;
  /** Resolved `data:image/...;base64,...` icon URL from manifest icons, if present. */
  iconDataUrl?: string;
  /** Optional icon data URL or extension URL; falls back to monogram/puzzle glyph. */
  iconUrl?: string;
  /** Relative popup page path declared in MV3 `action.default_popup` or MV2 `browser_action.default_popup`. */
  defaultPopup?: string;
  /** Full `chrome-extension://<id>/<defaultPopup>` URL when `defaultPopup` is declared. */
  popupUrl?: string;
  /** Optional toolbar action tooltip / title (defaults to `name`). */
  actionTitle?: string;
  /** Optional toolbar action badge (text and colors). */
  badge?: ExtensionActionBadge;
  /** True when the extension exposes a browser action popup. */
  hasPopup?: boolean;
  /** Relative options page path declared in `options_ui.page` or `options_page`. */
  optionsPage?: string;
  /** True when the extension exposes an options page. */
  hasOptionsPage?: boolean;
  /** Full `chrome-extension://<id>/<optionsPage>` URL when `optionsPage` is declared. */
  optionsUrl?: string;
  /** Filesystem path for unpacked extensions, when known. */
  path?: string;
  /** How this extension was registered (`unpacked` folder or extracted `crx` package). */
  source?: ExtensionSource;
  /** Base `chrome-extension://<id>/` URL when loaded. */
  url?: string;
  /** Last load or validation error message if loading failed. */
  error?: string;
}

export type ExtensionSnapshot = ExtensionItemSnapshot;

export interface ExtensionsManagerSnapshot {
  open: boolean;
  anchorRect?: Rect;
  placement: 'top' | 'side';
}

export interface ExtensionLoadResult {
  canceled?: boolean;
  extension?: ExtensionItemSnapshot;
  error?: string;
}

export type DevToolsMode = 'companion-split' | 'detached';

export interface WorkspaceSnapshot {
  tabBarMode: TabBarMode;
  sidebarWidth: number;
  windowFocused: boolean;
  /** Stable numeric Electron window identifier for multi-window drag/routing. */
  windowId?: number;
  /** True while the native macOS window is in full-screen mode. */
  isFullScreen?: boolean;
  windowSize: {
    width: number;
    height: number;
  };
  workspaceRect: Rect;
  topBarRect: Rect;
  sidebarRect: Rect;
  activeTabId: string;
  tabs: TabSummary[];
  panes: PaneSnapshot[];
  /** Floating pane islands detached above the tiled workspace. */
  floatingPanes: FloatingPaneSnapshot[];
  gutters: GutterSnapshot[];
  activePaneId: string;
  /**
   * Opaque token bumped by the main process whenever the user asks to edit the
   * active pane's URL (for example ⌘L). Each distinct value opens the inline
   * URL field on the active pane once.
   */
  urlFocusRequestId?: string | number;
  /** True when pane titlebars hide and float over the page, which fills the pane. */
  paneHeaderAutoHide: boolean;
  /** Electron only: the floating titlebar view currently above the page views. */
  floatingHeader?: FloatingHeaderSnapshot | null;
  /** True while a pane drag session is active in the window. */
  dragActive?: boolean;
  /** True while the command bar overlay is open. */
  commandBarOpen?: boolean;
  /** Per-pane Find in Page state for the active find session, if open. */
  findInPage?: FindInPageSnapshot | null;
  /** Active and recent downloads shown by the tab-bar Downloads status pill. */
  downloads?: DownloadItemSnapshot[];
  /** Saved bookmarks used for star state and inline URL autocomplete. */
  bookmarks?: BookmarkEntry[];
  /** Recent navigation history used for inline URL autocomplete. */
  history?: CommandHistoryEntry[];
  /** Explicit sidebar tab group metadata (order, collapse state, empty groups). */
  tabGroups?: TabGroupSummary[];
  /** True when at least one closed tab or pane can be reopened with ⇧⌘T. */
  canReopenClosed?: boolean;
  /** Installed browser extensions rendered in the toolbar and Extensions manager. */
  extensions?: ExtensionItemSnapshot[];
  /** Top-layer Extensions Manager popover state (mounted above native pane views). */
  extensionsManager?: ExtensionsManagerSnapshot | null;
}

export interface FloatingHeaderSnapshot {
  paneId: string;
  /** Bounds of the titlebar view in window coordinates. */
  rect: Rect;
  /** False while the titlebar fades out before its view is detached or is hidden during a drag. */
  visible: boolean;
  /** True while a pane drag is active and this view stays mounted only to preserve pointer capture. */
  dragging?: boolean;
}

export interface DockTargetOption {
  kind: DropZoneKind;
  targetPaneId?: string;
  rect: Rect;
  active: boolean;
}

export interface DragOverlaySnapshot {
  active: boolean;
  /** Distinguishes pane-header drags from link/URL drags. Absent or `'pane'` means pane drag. */
  dragKind?: DragKind;
  draggedPaneId: string;
  draggedTitle: string;
  draggedFaviconUrl?: string;
  /** Normalized `http:` or `https:` URL when `dragKind === 'link'` (empty during protected external dragover). */
  draggedUrl?: string;
  /** Source pane id for in-app link drags, or `null` for external drags from another app. */
  sourcePaneId?: string | null;
  sourceRect: Rect;
  sourceReflowLabel: string;
  pointer: {
    x: number;
    y: number;
  };
  hoveredPaneId: string | null;
  targets: DockTargetOption[];
  activeDrop: {
    kind: DropZoneKind;
    targetPaneId?: string;
    previewRect: Rect;
    remainderRect?: Rect;
    label: string;
  } | null;
  shiftPressed: boolean;
  /** True while Option (⌥) is held to detach the dragged pane or float a dropped link. */
  altPressed?: boolean;
}

export interface LinkDragStartPayload {
  url?: string;
  uriList?: string;
  plainText?: string;
  title?: string;
  pointerX: number;
  pointerY: number;
  altPressed?: boolean;
  isExternal?: boolean;
}

export interface LinkDropPayload {
  url?: string;
  uriList?: string;
  plainText?: string;
  title?: string;
  pointerX?: number;
  pointerY?: number;
  altPressed?: boolean;
}

export interface CommandHistoryEntry {
  url: string;
  title: string;
  faviconUrl?: string;
}

export interface CommandBarSnapshot {
  open: boolean;
  initialQuery?: string;
  commandsOnly?: boolean;
  workspace: WorkspaceSnapshot;
  history?: CommandHistoryEntry[];
  bookmarks?: BookmarkEntry[];
}

export type CommandOpenTarget = 'current' | 'split' | 'floating';

export interface CommandExecutionRequest {
  kind: 'pane' | 'tab' | 'action' | 'navigate' | 'search';
  paneId?: string;
  tabId?: string;
  actionId?: string;
  input?: string;
  target?: CommandOpenTarget;
}

export interface TildeShellBridge {
  getState(): Promise<WorkspaceSnapshot>;
  onStateChange(listener: (state: WorkspaceSnapshot) => void): () => void;
  createTab(options?: { url?: string; group?: string }): Promise<void>;
  selectTab(tabId: string): Promise<void>;
  closeTab(tabId: string): Promise<void>;
  toggleTabBar(): Promise<void>;
  toggleTabBarOrientation(): Promise<void>;
  setTabBarMode(mode: TabBarMode): Promise<void>;
  resizeSidebar(width: number): Promise<void>;
  focusPane(paneId: string): Promise<void>;
  navigatePane(paneId: string, input: string): Promise<void>;
  reloadPane(paneId: string): Promise<void>;
  goBack(paneId: string): Promise<void>;
  goForward(paneId: string): Promise<void>;
  splitPane(paneId: string, direction: DockDirection, url?: string): Promise<void>;
  closePane(paneId: string): Promise<void>;
  resizeGutter(splitPath: string, deltaPx: number): Promise<void>;
  startPaneDrag(paneId: string, pointerX: number, pointerY: number): Promise<void>;
  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): Promise<void>;
  endPaneDrag(commit: boolean): Promise<void>;
  startLinkDrag?(payload: LinkDragStartPayload): Promise<void>;
  endLinkDrag?(commit: boolean, payload?: LinkDropPayload): Promise<void>;
  togglePaneHeaderAutoHide(): Promise<void>;
  setPaneHeaderAutoHide(enabled: boolean): Promise<void>;
  /** Keeps the floating titlebar open while `hold` is true (URL field being edited). */
  holdPaneHeader(hold: boolean): Promise<void>;
  floatPane(paneId: string, rect?: Rect): Promise<void>;
  dockFloatingPane(paneId: string, targetPaneId?: string, direction?: DockDirection): Promise<void>;
  moveFloatingPane(paneId: string, x: number, y: number): Promise<void>;
  resizeFloatingPane(paneId: string, rect: Rect): Promise<void>;
  focusFloatingPane(paneId: string): Promise<void>;
  setFloatingPaneAlwaysOnTop(paneId: string, alwaysOnTop: boolean): Promise<void>;
  openCommandBar(initialQuery?: string): Promise<void>;
  closeCommandBar(): Promise<void>;
  /** Reopens the most recently closed tab or pane (⇧⌘T). */
  reopenLastClosed?(): Promise<void>;
  /** Per-pane Find in Page (⌘F). */
  openFindInPage?(paneId?: string): Promise<void>;
  findInPage?(
    paneId: string,
    query: string,
    options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
  ): Promise<void>;
  stopFindInPage?(paneId: string, clearSelection?: boolean): Promise<void>;
  /** Inline ⌘L URL autocomplete, bookmarks, and zoom controls. */
  queryUrlSuggestions?(query: string, paneId?: string): Promise<UrlSuggestion[]>;
  toggleBookmark?(paneId: string): Promise<void>;
  setPaneZoom?(paneId: string, zoomLevel: number): Promise<void>;
  resetPaneZoom?(paneId: string): Promise<void>;
  /** Audio mute controls for panes and tabs. */
  togglePaneMute?(paneId: string): Promise<void>;
  toggleTabMute?(tabId: string): Promise<void>;
  /** Downloads status pill and popover actions. */
  pauseDownload?(downloadId: string): Promise<void>;
  resumeDownload?(downloadId: string): Promise<void>;
  cancelDownload?(downloadId: string): Promise<void>;
  openDownload?(downloadId: string): Promise<void>;
  revealDownload?(downloadId: string): Promise<void>;
  clearCompletedDownloads?(): Promise<void>;
  removeDownload?(downloadId: string): Promise<void>;
  /** Sidebar tab group management actions. */
  createTabGroup?(name: string): Promise<void>;
  renameTabGroup?(oldName: string, newName: string): Promise<void>;
  toggleTabGroupCollapsed?(groupName: string, collapsed?: boolean): Promise<void>;
  deleteTabGroup?(groupName: string): Promise<void>;
  moveTabToGroup?(tabId: string, groupName: string, beforeTabId?: string): Promise<void>;
  reorderTabGroups?(orderedIds: string[]): Promise<void>;
  /** Browser extensions management and toolbar action IPC methods. */
  listExtensions?(): Promise<ExtensionItemSnapshot[]>;
  pickAndLoadExtension?(): Promise<ExtensionLoadResult>;
  loadExtension?(targetPath: string): Promise<ExtensionLoadResult>;
  installUnpackedExtension?(directoryPath?: string): Promise<ExtensionItemSnapshot | null>;
  toggleExtensionEnabled?(extensionId: string, enabled?: boolean): Promise<ExtensionItemSnapshot | null | void>;
  setExtensionEnabled?(extensionId: string, enabled: boolean): Promise<ExtensionItemSnapshot | null | void>;
  toggleExtensionPinned?(extensionId: string, pinned?: boolean): Promise<ExtensionItemSnapshot | null | void>;
  setExtensionPinned?(extensionId: string, pinned: boolean): Promise<ExtensionItemSnapshot | null | void>;
  reloadExtension?(extensionId: string): Promise<ExtensionItemSnapshot | null | void>;
  openExtensionOptions?(extensionId: string): Promise<void>;
  removeExtension?(extensionId: string): Promise<boolean | void>;
  openExtensionPopup?(extensionId: string, anchorRect?: Rect): Promise<void>;
  closeExtensionPopup?(): Promise<void>;
  toggleExtensionsManager?(anchorRect?: Rect, placement?: 'top' | 'side'): Promise<void>;
  closeExtensionsManager?(): Promise<void>;
  /** Per-pane DevTools controls (companion split ⌥⌘I or detached window). */
  openDevTools?(paneId: string, mode?: DevToolsMode): Promise<void>;
  toggleDevTools?(paneId: string, mode?: DevToolsMode): Promise<void>;
  closeDevTools?(paneId: string): Promise<void>;
  /** Multi-window lifecycle and cross-window tab/pane drag & detach. */
  newWindow?(): Promise<void>;
  closeWindow?(): Promise<void>;
  startTabDrag?(tabId: string): Promise<void>;
  endTabDrag?(
    tabId: string,
    screenX: number,
    screenY: number,
    droppedOutside?: boolean,
  ): Promise<void>;
  acceptCrossWindowTabDrop?(
    sourceWindowId: number,
    tabId: string,
    groupName?: string,
    beforeTabId?: string,
  ): Promise<void>;
  detachTabToNewWindow?(tabId: string, screenX?: number, screenY?: number): Promise<void>;
  detachPaneToNewWindow?(paneId: string, screenX?: number, screenY?: number): Promise<void>;
  /** Two-finger trackpad back/forward swipe indicator state. */
  getSwipeGestureState?(): Promise<SwipeGestureSnapshot | null>;
  onSwipeGestureChange?(listener: (state: SwipeGestureSnapshot | null) => void): () => void;
}

export interface TildeOverlayBridge {
  getDragState(): Promise<DragOverlaySnapshot | null>;
  onDragStateChange(listener: (state: DragOverlaySnapshot | null) => void): () => void;
  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): Promise<void>;
  endPaneDrag(commit: boolean): Promise<void>;
  updateLinkDrag?(pointerX: number, pointerY: number, altPressed?: boolean): Promise<void>;
  endLinkDrag?(commit: boolean, payload?: LinkDropPayload): Promise<void>;
}

export interface TildeCommandBridge {
  getState(): Promise<CommandBarSnapshot>;
  onStateChange(listener: (state: CommandBarSnapshot) => void): () => void;
  close(): Promise<void>;
  execute(request: CommandExecutionRequest): Promise<void>;
  queryUrlSuggestions?(query: string, paneId?: string): Promise<UrlSuggestion[]>;
  toggleBookmark?(paneId?: string): Promise<void>;
}

declare global {
  interface Window {
    /** Injected by the shell preload script on `index.html`. */
    tilde: TildeShellBridge;
    /** Injected by the overlay preload script on `overlay.html`. */
    tildeOverlay: TildeOverlayBridge;
    /** Injected by the command bar preload script on `command.html`. */
    tildeCommand: TildeCommandBridge;
  }
}
