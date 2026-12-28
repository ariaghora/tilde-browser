/**
 * Per-profile `chrome.contextMenus` registry, pattern matcher, extension
 * submenu grouper, and `OnClickData` builder for Tilde.
 *
 * Implements Chromium's `chrome.contextMenus` semantics:
 * - Full CRUD (`create`, `update`, `remove`, `removeAll`, `clearExtension`)
 * - Context filtering (`all`, `page`, `frame`, `selection`, `link`, `editable`,
 *   `image`, `video`, `audio`, `action` / `browser_action` / `page_action`)
 * - Chrome match-pattern filtering on `documentUrlPatterns` and `targetUrlPatterns`
 * - `%s` selection text substitution in menu titles
 * - Single-item flat placement vs multi-item extension parent submenu grouping
 * - Checkbox & contiguous radio group toggling with exact `OnClickData`
 * - Zero top-level `electron` imports; strict shell partition rejection.
 */

import { matchesChromeUrlPattern } from './chrome-api-bridge';
import { SHELL_SESSION_PARTITION } from './extension-manager';

export type ChromeContextMenuItemType = 'normal' | 'checkbox' | 'radio' | 'separator';

export type ChromeContextMenuContextType =
  | 'all'
  | 'page'
  | 'frame'
  | 'selection'
  | 'link'
  | 'editable'
  | 'image'
  | 'video'
  | 'audio'
  | 'action'
  | 'browser_action'
  | 'page_action';

export type ChromeContextMenuId = string | number;

export interface ChromeContextMenuCreateProperties {
  id?: ChromeContextMenuId;
  type?: ChromeContextMenuItemType;
  title?: string;
  checked?: boolean;
  contexts?: ChromeContextMenuContextType[];
  parentId?: ChromeContextMenuId;
  documentUrlPatterns?: string[];
  targetUrlPatterns?: string[];
  enabled?: boolean;
  visible?: boolean;
}

export interface ChromeContextMenuUpdateProperties {
  type?: ChromeContextMenuItemType;
  title?: string;
  checked?: boolean;
  contexts?: ChromeContextMenuContextType[];
  parentId?: ChromeContextMenuId | null;
  documentUrlPatterns?: string[];
  targetUrlPatterns?: string[];
  enabled?: boolean;
  visible?: boolean;
}

export interface ChromeContextMenuItemRecord {
  id: ChromeContextMenuId;
  extensionId: string;
  type: ChromeContextMenuItemType;
  title: string;
  checked: boolean;
  contexts: ChromeContextMenuContextType[];
  parentId?: ChromeContextMenuId;
  documentUrlPatterns?: string[];
  targetUrlPatterns?: string[];
  enabled: boolean;
  visible: boolean;
  order: number;
}

export interface ChromeContextMenuMatchParams {
  pageUrl: string;
  frameUrl?: string;
  selectionText?: string;
  linkUrl?: string;
  srcUrl?: string;
  mediaType?: string;
  isEditable?: boolean;
  isFrame?: boolean;
  /** When set, builds the extension's toolbar action context menu instead of page menus. */
  actionExtensionId?: string;
  /** Optional allowlist of currently enabled/loaded extension IDs. */
  extensionIds?: readonly string[];
}

export interface ChromeContextMenuOnClickData {
  menuItemId: ChromeContextMenuId;
  parentMenuItemId?: ChromeContextMenuId;
  mediaType?: string;
  linkUrl?: string;
  srcUrl?: string;
  pageUrl: string;
  frameUrl?: string;
  selectionText?: string;
  editable: boolean;
  wasChecked?: boolean;
  checked?: boolean;
}

export interface ResolvedChromeContextMenuItem {
  /** Synthetic extension parent submenu grouping 2+ top-level items from one extension. */
  isExtensionRoot?: boolean;
  extensionId: string;
  menuItemId?: ChromeContextMenuId;
  parentMenuItemId?: ChromeContextMenuId;
  type: ChromeContextMenuItemType | 'submenu';
  label: string;
  enabled: boolean;
  checked?: boolean;
  iconDataUrl?: string;
  submenu?: ResolvedChromeContextMenuItem[];
  /** Invokes the menu item, updates checkbox/radio state, and returns Chrome `OnClickData`. */
  click?: () => ChromeContextMenuOnClickData | null;
}

export interface ChromeContextMenuExtensionInfo {
  name: string;
  iconDataUrl?: string;
}

export interface ChromeContextMenuClickEvent {
  extensionId: string;
  info: ChromeContextMenuOnClickData;
}

export interface ChromeContextMenusRegistryOptions {
  /** Owning profile identifier; `'tilde-shell'` is strictly rejected. */
  profileId?: string;
  /** Optional provider returning an extension's display name/icon for parent submenu labels. */
  getExtensionInfo?: (extensionId: string) => ChromeContextMenuExtensionInfo | null | undefined;
  /** Optional listener invoked whenever an extension menu item is clicked. */
  onClick?: (event: ChromeContextMenuClickEvent) => void;
}

const VALID_TYPES = new Set<ChromeContextMenuItemType>([
  'normal',
  'checkbox',
  'radio',
  'separator',
]);

const VALID_CONTEXTS = new Set<ChromeContextMenuContextType>([
  'all',
  'page',
  'frame',
  'selection',
  'link',
  'editable',
  'image',
  'video',
  'audio',
  'action',
  'browser_action',
  'page_action',
]);

const ACTION_CONTEXTS = new Set<ChromeContextMenuContextType>([
  'action',
  'browser_action',
  'page_action',
]);

const MAX_SELECTION_SUBSTITUTION_LENGTH = 128;

function normalizeExtensionId(extensionId: string): string {
  const id = typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : '';
  if (!id) {
    throw new Error('extensionId is required');
  }
  return id;
}

function menuIdKey(id: ChromeContextMenuId): string {
  if (typeof id === 'string') return `s:${id}`;
  if (typeof id === 'number' && Number.isFinite(id)) return `n:${id}`;
  throw new Error(`Invalid context menu item id: ${String(id)}`);
}

function normalizeContexts(
  rawContexts: ChromeContextMenuContextType[] | undefined,
): ChromeContextMenuContextType[] {
  if (!Array.isArray(rawContexts) || rawContexts.length === 0) {
    return ['page'];
  }
  const out: ChromeContextMenuContextType[] = [];
  const seen = new Set<ChromeContextMenuContextType>();
  for (const ctx of rawContexts) {
    if (VALID_CONTEXTS.has(ctx) && !seen.has(ctx)) {
      seen.add(ctx);
      out.push(ctx);
    }
  }
  return out.length > 0 ? out : ['page'];
}

function normalizeUrlPatterns(patterns: string[] | undefined): string[] | undefined {
  if (!Array.isArray(patterns)) return undefined;
  const cleaned = patterns
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim());
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeMediaType(mediaType: string | undefined): string | undefined {
  if (!mediaType || typeof mediaType !== 'string') return undefined;
  const lower = mediaType.trim().toLowerCase();
  if (!lower || lower === 'none') return undefined;
  return lower;
}

function formatSelectionForTitle(selectionText: string | undefined): string {
  if (!selectionText) return '';
  const collapsed = selectionText.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_SELECTION_SUBSTITUTION_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SELECTION_SUBSTITUTION_LENGTH - 1)}…`;
}

function formatMenuTitle(rawTitle: string, selectionText: string | undefined): string {
  if (!rawTitle.includes('%s')) return rawTitle;
  const replacement = formatSelectionForTitle(selectionText);
  return rawTitle.replace(/%s/g, replacement);
}

function computeActiveContexts(
  params: ChromeContextMenuMatchParams,
): Set<ChromeContextMenuContextType> {
  const active = new Set<ChromeContextMenuContextType>();

  if (params.actionExtensionId) {
    active.add('action');
    active.add('browser_action');
    active.add('page_action');
    return active;
  }

  const hasSelection = Boolean(params.selectionText && params.selectionText.trim().length > 0);
  const hasLink = Boolean(params.linkUrl && params.linkUrl.trim().length > 0);
  const mediaType = normalizeMediaType(params.mediaType);
  const isEditable = params.isEditable === true;
  const isFrame =
    params.isFrame === true ||
    Boolean(params.frameUrl && params.frameUrl.trim().length > 0 && params.frameUrl !== params.pageUrl);

  if (hasSelection) active.add('selection');
  if (hasLink) active.add('link');
  if (isEditable) active.add('editable');
  if (mediaType === 'image') active.add('image');
  if (mediaType === 'video') active.add('video');
  if (mediaType === 'audio') active.add('audio');
  if (isFrame) active.add('frame');

  // Matches Chromium's ContextMenuMatcher: `page` applies when no more specific
  // target context (link, media, selection, editable, frame) is active.
  if (active.size === 0) {
    active.add('page');
  }

  return active;
}

function itemMatchesContext(
  item: ChromeContextMenuItemRecord,
  activeContexts: Set<ChromeContextMenuContextType>,
  isActionContext: boolean,
): boolean {
  for (const ctx of item.contexts) {
    if (ctx === 'all') {
      if (!isActionContext) return true;
      continue;
    }
    if (isActionContext) {
      if (ACTION_CONTEXTS.has(ctx)) return true;
      continue;
    }
    if (activeContexts.has(ctx)) return true;
  }
  return false;
}

function itemMatchesPatterns(
  item: ChromeContextMenuItemRecord,
  params: ChromeContextMenuMatchParams,
): boolean {
  if (item.documentUrlPatterns && item.documentUrlPatterns.length > 0) {
    const docUrl = params.frameUrl || params.pageUrl || '';
    if (!docUrl || !item.documentUrlPatterns.some((pat) => matchesChromeUrlPattern(docUrl, pat))) {
      return false;
    }
  }

  if (item.targetUrlPatterns && item.targetUrlPatterns.length > 0) {
    const targetUrl = params.linkUrl || params.srcUrl || '';
    if (!targetUrl || !item.targetUrlPatterns.some((pat) => matchesChromeUrlPattern(targetUrl, pat))) {
      return false;
    }
  }

  return true;
}

/**
 * Strips leading, trailing, and consecutive duplicate separators from a matched
 * menu level so menus never show dangling dividers.
 */
function trimSeparators(items: ResolvedChromeContextMenuItem[]): ResolvedChromeContextMenuItem[] {
  const out: ResolvedChromeContextMenuItem[] = [];
  for (const item of items) {
    if (item.type === 'separator') {
      if (out.length === 0 || out[out.length - 1].type === 'separator') {
        continue;
      }
    }
    out.push(item);
  }
  while (out.length > 0 && out[out.length - 1].type === 'separator') {
    out.pop();
  }
  return out;
}

// ---------------------------------------------------------------------------
// ChromeContextMenusRegistry
// ---------------------------------------------------------------------------

export class ChromeContextMenusRegistry {
  readonly profileId?: string;
  private readonly getExtensionInfo?: (
    extensionId: string,
  ) => ChromeContextMenuExtensionInfo | null | undefined;

  /** Map<extensionId, Map<menuIdKey, ChromeContextMenuItemRecord>> preserving insertion order. */
  private readonly itemsByExtension = new Map<string, Map<string, ChromeContextMenuItemRecord>>();
  private readonly extensionInfoOverrides = new Map<string, ChromeContextMenuExtensionInfo>();
  private readonly clickListeners = new Set<(event: ChromeContextMenuClickEvent) => void>();
  private nextAutoId = 1;
  private nextOrder = 1;
  private disposed = false;

  constructor(options: ChromeContextMenusRegistryOptions = {}) {
    if (options.profileId === SHELL_SESSION_PARTITION) {
      throw new Error(
        `Refusing to instantiate ChromeContextMenusRegistry for isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }
    this.profileId = options.profileId;
    this.getExtensionInfo = options.getExtensionInfo;
    if (options.onClick) {
      this.clickListeners.add(options.onClick);
    }
  }

  /** Registers display metadata (name/icon) for an extension's grouped parent submenu. */
  registerExtensionInfo(extensionId: string, info: ChromeContextMenuExtensionInfo): void {
    this.assertNotDisposed();
    this.extensionInfoOverrides.set(normalizeExtensionId(extensionId), { ...info });
  }

  create(extensionId: string, props: ChromeContextMenuCreateProperties): ChromeContextMenuId {
    this.assertNotDisposed();
    const extId = normalizeExtensionId(extensionId);
    const items = this.getOrCreateExtensionMap(extId);

    const type: ChromeContextMenuItemType = props.type ?? 'normal';
    if (!VALID_TYPES.has(type)) {
      throw new Error(`Invalid context menu item type: "${String(type)}"`);
    }

    const id: ChromeContextMenuId =
      props.id !== undefined && props.id !== ''
        ? props.id
        : `tilde-cm-${this.nextAutoId++}`;
    const key = menuIdKey(id);
    if (items.has(key)) {
      throw new Error(`Cannot create item with duplicate id "${String(id)}"`);
    }

    let parentId: ChromeContextMenuId | undefined;
    if (props.parentId !== undefined) {
      const parentKey = menuIdKey(props.parentId);
      const parent = items.get(parentKey);
      if (!parent) {
        throw new Error(`Cannot find menu item with parentId "${String(props.parentId)}"`);
      }
      if (parent.type === 'separator') {
        throw new Error('Cannot attach child item to a separator menu item');
      }
      parentId = parent.id;
    }

    const title = typeof props.title === 'string' ? props.title : '';
    if (type !== 'separator' && !title) {
      throw new Error('Context menu item requires a non-empty "title" unless type is "separator"');
    }

    const record: ChromeContextMenuItemRecord = {
      id,
      extensionId: extId,
      type,
      title,
      checked: (type === 'checkbox' || type === 'radio') && props.checked === true,
      contexts: normalizeContexts(props.contexts),
      ...(parentId !== undefined ? { parentId } : {}),
      documentUrlPatterns: normalizeUrlPatterns(props.documentUrlPatterns),
      targetUrlPatterns: normalizeUrlPatterns(props.targetUrlPatterns),
      enabled: props.enabled !== false,
      visible: props.visible !== false,
      order: this.nextOrder++,
    };

    items.set(key, record);
    if (record.type === 'radio' && record.checked) {
      this.enforceContiguousRadioSelection(items, record);
    }

    return id;
  }

  update(
    extensionId: string,
    id: ChromeContextMenuId,
    props: ChromeContextMenuUpdateProperties,
  ): void {
    this.assertNotDisposed();
    const extId = normalizeExtensionId(extensionId);
    const items = this.itemsByExtension.get(extId);
    const record = items?.get(menuIdKey(id));
    if (!items || !record) {
      throw new Error(`Cannot find menu item with id "${String(id)}"`);
    }

    if (props.type !== undefined) {
      if (!VALID_TYPES.has(props.type)) {
        throw new Error(`Invalid context menu item type: "${String(props.type)}"`);
      }
      record.type = props.type;
    }

    if (props.parentId !== undefined) {
      if (props.parentId === null) {
        record.parentId = undefined;
      } else {
        const parentKey = menuIdKey(props.parentId);
        const parent = items.get(parentKey);
        if (!parent) {
          throw new Error(`Cannot find menu item with parentId "${String(props.parentId)}"`);
        }
        if (menuIdKey(parent.id) === menuIdKey(record.id) || this.isDescendant(items, record.id, parent.id)) {
          throw new Error('Cannot set parentId to self or a descendant menu item');
        }
        record.parentId = parent.id;
      }
    }

    if (typeof props.title === 'string') {
      record.title = props.title;
    }
    if (props.contexts !== undefined) {
      record.contexts = normalizeContexts(props.contexts);
    }
    if (props.documentUrlPatterns !== undefined) {
      record.documentUrlPatterns = normalizeUrlPatterns(props.documentUrlPatterns);
    }
    if (props.targetUrlPatterns !== undefined) {
      record.targetUrlPatterns = normalizeUrlPatterns(props.targetUrlPatterns);
    }
    if (typeof props.enabled === 'boolean') {
      record.enabled = props.enabled;
    }
    if (typeof props.visible === 'boolean') {
      record.visible = props.visible;
    }
    if (typeof props.checked === 'boolean') {
      if (record.type === 'checkbox' || record.type === 'radio') {
        record.checked = props.checked;
        if (record.type === 'radio' && record.checked) {
          this.enforceContiguousRadioSelection(items, record);
        }
      }
    }
  }

  remove(extensionId: string, id: ChromeContextMenuId): boolean {
    this.assertNotDisposed();
    const extId = normalizeExtensionId(extensionId);
    const items = this.itemsByExtension.get(extId);
    if (!items) return false;

    const rootKey = menuIdKey(id);
    if (!items.has(rootKey)) return false;

    // Collect the item and all descendants recursively.
    const toRemove = new Set<string>([rootKey]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [key, item] of items.entries()) {
        if (!toRemove.has(key) && item.parentId !== undefined && toRemove.has(menuIdKey(item.parentId))) {
          toRemove.add(key);
          expanded = true;
        }
      }
    }

    for (const key of toRemove) {
      items.delete(key);
    }
    if (items.size === 0) {
      this.itemsByExtension.delete(extId);
    }
    return true;
  }

  removeAll(extensionId: string): void {
    if (this.disposed) return;
    const extId = normalizeExtensionId(extensionId);
    this.itemsByExtension.delete(extId);
  }

  clearExtension(extensionId: string): void {
    if (this.disposed) return;
    const extId = normalizeExtensionId(extensionId);
    this.itemsByExtension.delete(extId);
    this.extensionInfoOverrides.delete(extId);
  }

  /** Returns a shallow snapshot of registered items for an extension (useful for diagnostics/tests). */
  getItemsForExtension(extensionId: string): ChromeContextMenuItemRecord[] {
    const extId = normalizeExtensionId(extensionId);
    const items = this.itemsByExtension.get(extId);
    if (!items) return [];
    return Array.from(items.values())
      .sort((a, b) => a.order - b.order)
      .map((item) => ({
        ...item,
        contexts: [...item.contexts],
        ...(item.documentUrlPatterns ? { documentUrlPatterns: [...item.documentUrlPatterns] } : {}),
        ...(item.targetUrlPatterns ? { targetUrlPatterns: [...item.targetUrlPatterns] } : {}),
      }));
  }

  /**
   * Resolves all eligible context menu items for the given right-click context,
   * preserving hierarchy, applying `%s` selection substitution, and grouping
   * multiple top-level items from one extension under an extension submenu.
   */
  getMenuItemsForContext(params: ChromeContextMenuMatchParams): ResolvedChromeContextMenuItem[] {
    if (this.disposed) return [];

    const isActionContext = Boolean(params.actionExtensionId);
    const targetActionExtId = params.actionExtensionId
      ? normalizeExtensionId(params.actionExtensionId)
      : null;
    const allowedExtensions =
      params.extensionIds !== undefined
        ? new Set(params.extensionIds.map((id) => normalizeExtensionId(id)))
        : null;

    const activeContexts = computeActiveContexts(params);
    const result: ResolvedChromeContextMenuItem[] = [];

    for (const [extId, itemMap] of this.itemsByExtension.entries()) {
      if (targetActionExtId && extId !== targetActionExtId) continue;
      if (allowedExtensions && !allowedExtensions.has(extId)) continue;

      const matched = this.buildMatchedTreeForExtension(
        extId,
        itemMap,
        activeContexts,
        isActionContext,
        params,
      );

      if (matched.length === 0) continue;

      if (!isActionContext && matched.length > 1) {
        const extInfo = this.resolveExtensionDisplayInfo(extId);
        result.push({
          isExtensionRoot: true,
          extensionId: extId,
          type: 'submenu',
          label: extInfo.name,
          enabled: true,
          ...(extInfo.iconDataUrl ? { iconDataUrl: extInfo.iconDataUrl } : {}),
          submenu: matched,
        });
      } else {
        for (const item of matched) {
          result.push(item);
        }
      }
    }

    return result;
  }

  /**
   * Handles clicking a menu item: toggles checkbox/radio state, constructs
   * Chrome-spec `OnClickData`, notifies click subscribers, and returns the
   * `OnClickData` payload (or `null` if item is missing/disabled/separator).
   */
  invokeClick(
    extensionId: string,
    menuItemId: ChromeContextMenuId,
    params: ChromeContextMenuMatchParams,
  ): ChromeContextMenuOnClickData | null {
    if (this.disposed) return null;
    const extId = normalizeExtensionId(extensionId);
    const items = this.itemsByExtension.get(extId);
    const item = items?.get(menuIdKey(menuItemId));
    if (!items || !item || !item.enabled || !item.visible || item.type === 'separator') {
      return null;
    }

    let wasChecked: boolean | undefined;
    let checked: boolean | undefined;

    if (item.type === 'checkbox') {
      wasChecked = item.checked;
      item.checked = !item.checked;
      checked = item.checked;
    } else if (item.type === 'radio') {
      wasChecked = item.checked;
      item.checked = true;
      this.enforceContiguousRadioSelection(items, item);
      checked = item.checked;
    }

    const mediaType = normalizeMediaType(params.mediaType);
    const info: ChromeContextMenuOnClickData = {
      menuItemId: item.id,
      ...(item.parentId !== undefined ? { parentMenuItemId: item.parentId } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(params.linkUrl ? { linkUrl: params.linkUrl } : {}),
      ...(params.srcUrl ? { srcUrl: params.srcUrl } : {}),
      pageUrl: params.pageUrl,
      ...(params.frameUrl ? { frameUrl: params.frameUrl } : {}),
      ...(params.selectionText ? { selectionText: params.selectionText } : {}),
      editable: params.isEditable === true,
      ...(wasChecked !== undefined ? { wasChecked } : {}),
      ...(checked !== undefined ? { checked } : {}),
    };

    for (const listener of Array.from(this.clickListeners)) {
      try {
        listener({ extensionId: extId, info });
      } catch {
        // Isolate subscriber errors.
      }
    }

    return info;
  }

  subscribeClick(listener: (event: ChromeContextMenuClickEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.clickListeners.add(listener);
    return () => {
      this.clickListeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.itemsByExtension.clear();
    this.extensionInfoOverrides.clear();
    this.clickListeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('ChromeContextMenusRegistry has been disposed.');
    }
  }

  private getOrCreateExtensionMap(
    extensionId: string,
  ): Map<string, ChromeContextMenuItemRecord> {
    let map = this.itemsByExtension.get(extensionId);
    if (!map) {
      map = new Map();
      this.itemsByExtension.set(extensionId, map);
    }
    return map;
  }

  private resolveExtensionDisplayInfo(extensionId: string): ChromeContextMenuExtensionInfo {
    const override = this.extensionInfoOverrides.get(extensionId);
    if (override) return override;
    const fromProvider = this.getExtensionInfo?.(extensionId);
    if (fromProvider?.name) return fromProvider;
    return { name: extensionId };
  }

  private isDescendant(
    items: Map<string, ChromeContextMenuItemRecord>,
    ancestorId: ChromeContextMenuId,
    candidateId: ChromeContextMenuId,
  ): boolean {
    const ancestorKey = menuIdKey(ancestorId);
    let current = items.get(menuIdKey(candidateId));
    const visited = new Set<string>();
    while (current && current.parentId !== undefined) {
      const parentKey = menuIdKey(current.parentId);
      if (parentKey === ancestorKey) return true;
      if (visited.has(parentKey)) return false;
      visited.add(parentKey);
      current = items.get(parentKey);
    }
    return false;
  }

  /**
   * Chromium radio group semantics: contiguous sibling items of type `'radio'`
   * (sharing the same `parentId`) form a mutually exclusive radio group.
   * Any non-radio sibling (e.g. a `'separator'` or `'normal'` item) divides
   * separate radio groups.
   */
  private enforceContiguousRadioSelection(
    items: Map<string, ChromeContextMenuItemRecord>,
    selected: ChromeContextMenuItemRecord,
  ): void {
    const parentKey = selected.parentId !== undefined ? menuIdKey(selected.parentId) : null;
    const siblings = Array.from(items.values())
      .filter((item) => {
        const key = item.parentId !== undefined ? menuIdKey(item.parentId) : null;
        return key === parentKey;
      })
      .sort((a, b) => a.order - b.order);

    const idx = siblings.findIndex((s) => menuIdKey(s.id) === menuIdKey(selected.id));
    if (idx === -1) return;

    for (let i = idx - 1; i >= 0; i -= 1) {
      if (siblings[i].type !== 'radio') break;
      siblings[i].checked = false;
    }
    for (let i = idx + 1; i < siblings.length; i += 1) {
      if (siblings[i].type !== 'radio') break;
      siblings[i].checked = false;
    }
    selected.checked = true;
  }

  private buildMatchedTreeForExtension(
    extensionId: string,
    itemMap: Map<string, ChromeContextMenuItemRecord>,
    activeContexts: Set<ChromeContextMenuContextType>,
    isActionContext: boolean,
    params: ChromeContextMenuMatchParams,
  ): ResolvedChromeContextMenuItem[] {
    const sorted = Array.from(itemMap.values()).sort((a, b) => a.order - b.order);
    const childrenByParent = new Map<string | null, ChromeContextMenuItemRecord[]>();

    for (const item of sorted) {
      const parentKey = item.parentId !== undefined ? menuIdKey(item.parentId) : null;
      let bucket = childrenByParent.get(parentKey);
      if (!bucket) {
        bucket = [];
        childrenByParent.set(parentKey, bucket);
      }
      bucket.push(item);
    }

    const buildLevel = (parentKey: string | null): ResolvedChromeContextMenuItem[] => {
      const rawChildren = childrenByParent.get(parentKey) ?? [];
      const built: ResolvedChromeContextMenuItem[] = [];

      for (const item of rawChildren) {
        if (!item.visible) continue;
        if (!itemMatchesContext(item, activeContexts, isActionContext)) continue;
        if (!itemMatchesPatterns(item, params)) continue;

        const key = menuIdKey(item.id);
        const childItems = childrenByParent.has(key) ? buildLevel(key) : [];

        if (item.type === 'separator') {
          built.push({
            extensionId,
            menuItemId: item.id,
            ...(item.parentId !== undefined ? { parentMenuItemId: item.parentId } : {}),
            type: 'separator',
            label: '',
            enabled: false,
          });
          continue;
        }

        const hasSubmenu = childItems.length > 0;
        const resolvedItem: ResolvedChromeContextMenuItem = {
          extensionId,
          menuItemId: item.id,
          ...(item.parentId !== undefined ? { parentMenuItemId: item.parentId } : {}),
          type: hasSubmenu ? 'submenu' : item.type,
          label: formatMenuTitle(item.title, params.selectionText),
          enabled: item.enabled,
          ...((item.type === 'checkbox' || item.type === 'radio') ? { checked: item.checked } : {}),
          ...(hasSubmenu ? { submenu: childItems } : {}),
          ...(!hasSubmenu
            ? {
                click: () => this.invokeClick(extensionId, item.id, params),
              }
            : {}),
        };
        built.push(resolvedItem);
      }

      return trimSeparators(built);
    };

    return buildLevel(null);
  }
}
