import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  ComponentType,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from 'react';
import type {
  BlankLinkTarget,
  PermissionDecision,
  SearchEnginePreset,
  SitePermissionEntry,
  SitePermissionKind,
  TabBarMode,
  TildeSettings,
  TildeSettingsPatch,
} from '../bridge-types';
import {
  CheckIcon,
  CommandIcon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  LockIcon,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  PanelTopIcon,
  PlusIcon,
  ReloadIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
  type IconProps,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
import './settings-modal.css';

export type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'privacy'
  | 'permissions'
  | 'performance'
  | 'shortcuts';

export interface SettingsModalProps {
  open: boolean;
  settings: TildeSettings;
  /** Initial section when opening uncontrolled. Defaults to `'general'`. */
  initialSection?: SettingsSectionId;
  /** Controlled active section. When provided, `onSectionChange` drives navigation. */
  activeSection?: SettingsSectionId;
  onSectionChange?: (section: SettingsSectionId) => void;
  onClose: () => void;
  onUpdateSettings: (patch: TildeSettingsPatch) => Promise<void> | void;
  onResetSettings?: () => Promise<void> | void;
  onPickDownloadDir?: () => Promise<string | null | void> | void;
  /** Decoupled slot where `ClearBrowsingDataPanel` mounts inside Privacy & Data. */
  clearDataSlot?: ReactNode;
  /** Active pane origin for the quick "Clear Current Site Data" control. */
  currentSiteOrigin?: string | null;
  /** Optional friendly host/label for the active pane origin. */
  currentSiteLabel?: string | null;
  onClearCurrentSiteData?: (origin: string) => Promise<void> | void;
  /** Saved per-origin site permission grants. */
  permissions?: SitePermissionEntry[];
  onSetSitePermission?: (
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
  ) => Promise<void> | void;
  onRevokeSitePermission?: (
    origin: string,
    permission: SitePermissionKind,
  ) => Promise<void> | void;
  onClearAllPermissions?: () => Promise<void> | void;
  /** Trigger for Performance (Memory Saver) section. */
  onSleepInactivePanesNow?: () => Promise<void> | void;
  /** Optional count of currently sleeping panes for subtle status feedback. */
  sleepingPaneCount?: number;
}

interface NavSectionMeta {
  id: SettingsSectionId;
  label: string;
  title: string;
  description: string;
  Icon: ComponentType<IconProps>;
}

interface SearchEngineOption {
  id: SearchEnginePreset;
  label: string;
  hostHint: string;
}

interface ShortcutItem {
  id: string;
  action: string;
  note?: string;
  keys: string[];
  isGesture?: boolean;
}

interface ShortcutGroup {
  id: string;
  title: string;
  items: ShortcutItem[];
}

function BoltGaugeIcon({ size = 16, strokeWidth = 1.5, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M13 2 3 14h8l-1 8 11-12h-8z" />
    </svg>
  );
}

const NAV_SECTIONS: ReadonlyArray<NavSectionMeta> = [
  {
    id: 'general',
    label: 'General',
    title: 'General',
    description: 'Search engine, startup behavior, link routing, and downloads.',
    Icon: SlidersHorizontalIcon,
  },
  {
    id: 'appearance',
    label: 'Appearance',
    title: 'Appearance',
    description: 'Tab bar layout, Liquid Glass titlebars, default zoom, and motion.',
    Icon: LayersIcon,
  },
  {
    id: 'privacy',
    label: 'Privacy & Data',
    title: 'Privacy & Data',
    description: 'Clear browsing data, wipe the current site, or reset preferences.',
    Icon: LockIcon,
  },
  {
    id: 'permissions',
    label: 'Site Permissions',
    title: 'Site Permissions',
    description: 'Review and revoke per-origin camera, mic, location, and notification grants.',
    Icon: GlobeIcon,
  },
  {
    id: 'performance',
    label: 'Performance',
    title: 'Performance (Memory Saver)',
    description: 'Keep Tilde fast by discarding idle background panes while preserving layout.',
    Icon: BoltGaugeIcon,
  },
  {
    id: 'shortcuts',
    label: 'Shortcuts',
    title: 'Shortcuts & Gestures',
    description: 'Keyboard shortcuts and macOS trackpad gestures across Tilde.',
    Icon: CommandIcon,
  },
];

const SEARCH_ENGINES: ReadonlyArray<SearchEngineOption> = [
  { id: 'google', label: 'Google', hostHint: 'google.com' },
  { id: 'duckduckgo', label: 'DuckDuckGo', hostHint: 'duckduckgo.com' },
  { id: 'kagi', label: 'Kagi', hostHint: 'kagi.com' },
  { id: 'brave', label: 'Brave', hostHint: 'search.brave.com' },
  { id: 'perplexity', label: 'Perplexity', hostHint: 'perplexity.ai' },
  { id: 'custom', label: 'Custom', hostHint: 'URL with %s' },
];

const IDLE_TIMEOUT_OPTIONS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 5, label: '5m' },
  { minutes: 15, label: '15m' },
  { minutes: 30, label: '30m' },
  { minutes: 60, label: '60m' },
];

const PERMISSION_LABELS: Record<SitePermissionKind, string> = {
  camera: 'Camera',
  microphone: 'Microphone',
  notifications: 'Notifications',
  geolocation: 'Location',
  clipboard: 'Clipboard',
  media: 'Media',
};

const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    id: 'navigation',
    title: 'Navigation',
    items: [
      { id: 'nav-url', action: 'Focus address bar', note: 'Edit URL or search in the active pane', keys: ['⌘L'] },
      { id: 'nav-back', action: 'Go back', keys: ['⌘[', '⌘←'] },
      { id: 'nav-forward', action: 'Go forward', keys: ['⌘]', '⌘→'] },
      { id: 'nav-reload', action: 'Reload active pane', keys: ['⌘R'] },
      { id: 'nav-hard-reload', action: 'Hard reload (bypass cache)', keys: ['⇧⌘R'] },
      { id: 'nav-find', action: 'Find in page', keys: ['⌘F'] },
      { id: 'nav-zoom', action: 'Zoom in / out / reset', keys: ['⌘+', '⌘-', '⌘0'] },
    ],
  },
  {
    id: 'tabs',
    title: 'Tab Bars & Tabs',
    items: [
      { id: 'tab-bar-toggle', action: 'Toggle tab bar visibility', note: 'Show or hide the tab bar', keys: ['⌘/'] },
      { id: 'tab-bar-orient', action: 'Toggle Top / Side tab bar', note: 'Switch between horizontal and sidebar layout', keys: ['⌥⌘/'] },
      { id: 'tab-new', action: 'New workspace tab', keys: ['⌘T'] },
      { id: 'tab-close', action: 'Close active pane or tab', keys: ['⌘W'] },
      { id: 'tab-reopen', action: 'Reopen last closed pane or tab', keys: ['⇧⌘T'] },
      { id: 'tab-cycle', action: 'Switch next / previous tab', keys: ['⌃⇥', '⌃⇧⇥'] },
    ],
  },
  {
    id: 'command',
    title: 'Command Bar, Clean-up & Tools',
    items: [
      { id: 'cmd-bar', action: 'Open Command Bar', note: 'Jump to panes, tabs, history, or actions', keys: ['⌘K'] },
      { id: 'cmd-cleanup', action: 'Clear Browsing Data (Clean-up)', note: 'Open Privacy & Data clean-up menu', keys: ['⇧⌘⌫'] },
      { id: 'cmd-settings', action: 'Open Settings', keys: ['⌘,'] },
      { id: 'cmd-devtools', action: 'Toggle DevTools', note: 'Inspect active pane in companion split or window', keys: ['⌥⌘I'] },
      { id: 'cmd-print', action: 'Print active pane', keys: ['⌘P'] },
    ],
  },
  {
    id: 'tiling',
    title: 'Tiling Ergonomics',
    items: [
      { id: 'tile-zoom', action: 'Zoom / unzoom active pane', note: 'Temporarily expand the focused pane to fill the workspace', keys: ['⇧⌘↵'] },
      { id: 'tile-equalize', action: 'Equalize split ratios', note: 'Balance every split divider in the current tab', keys: ['⇧⌘='] },
      { id: 'tile-rotate', action: 'Rotate split orientation', note: 'Flip horizontal and vertical split direction', keys: ['⌥⌘R'] },
      { id: 'tile-swap', action: 'Swap pane with neighbor', note: 'Exchange active pane left, right, up, or down', keys: ['⇧⌥⌘←/→/↑/↓'] },
      { id: 'tile-split', action: 'Split pane right / down', keys: ['⌘D', '⇧⌘D'] },
      { id: 'tile-float-drag', action: 'Detach pane as floating island', note: 'Hold Option while dragging a pane header', keys: ['⌥ + Drag'], isGesture: true },
      { id: 'tile-swap-drag', action: 'Swap panes on drop', note: 'Hold Shift while dragging a pane header', keys: ['⇧ + Drag'], isGesture: true },
    ],
  },
  {
    id: 'gestures',
    title: 'Trackpad Gestures',
    items: [
      { id: 'gesture-back', action: 'Navigate back', note: 'Triggers Liquid Glass edge indicator', keys: ['Two-finger swipe right'], isGesture: true },
      { id: 'gesture-forward', action: 'Navigate forward', note: 'Triggers Liquid Glass edge indicator', keys: ['Two-finger swipe left'], isGesture: true },
      { id: 'gesture-pinch', action: 'Smart pinch zoom', keys: ['Two-finger pinch'], isGesture: true },
      { id: 'gesture-scroll', action: 'Inertial pane scrolling', keys: ['Two-finger scroll'], isGesture: true },
    ],
  },
];

const ZOOM_MIN_PCT = 75;
const ZOOM_MAX_PCT = 150;
const ZOOM_STEP_PCT = 5;

function clampZoomPercent(zoomFactor: number): number {
  const rawPct = Number.isFinite(zoomFactor) ? Math.round(zoomFactor * 100) : 100;
  return Math.max(ZOOM_MIN_PCT, Math.min(ZOOM_MAX_PCT, rawPct));
}

function validateCustomSearchUrl(value: string): { valid: boolean; error?: string; preview?: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: false, error: 'Enter a search URL template containing %s.' };
  }
  if (!trimmed.includes('%s')) {
    return { valid: false, error: 'Template must include %s where the search query goes.' };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { valid: false, error: 'Custom search URL must start with https:// or http://.' };
  }
  const sample = trimmed.replace(/%s/g, 'tilde');
  try {
    const parsed = new URL(sample);
    if (!parsed.hostname) {
      return { valid: false, error: 'Enter a valid domain name.' };
    }
    return { valid: true, preview: parsed.toString() };
  } catch {
    return { valid: false, error: 'Enter a valid URL (for example, https://kagi.com/search?q=%s).' };
  }
}

function validateNewPaneUrl(value: string): { valid: boolean; normalized: string; error?: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: true, normalized: 'about:blank' };
  }
  if (/^about:blank$/i.test(trimmed)) {
    return { valid: true, normalized: 'about:blank' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, normalized: trimmed, error: 'URL cannot contain spaces.' };
  }
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'about:') {
      return {
        valid: false,
        normalized: trimmed,
        error: 'Use about:blank, https://, or http://.',
      };
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
      return { valid: false, normalized: trimmed, error: 'Enter a valid host name.' };
    }
    return { valid: true, normalized: candidate };
  } catch {
    return { valid: false, normalized: trimmed, error: 'Enter about:blank or a valid URL.' };
  }
}

function normalizeHostEntry(raw: string): { valid: boolean; host: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, host: '', error: 'Enter a domain such as music.apple.com.' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, host: '', error: 'Hostnames cannot contain spaces.' };
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || !/^[a-z0-9.-]+$/i.test(host)) {
      return { valid: false, host: '', error: 'Enter a valid hostname (letters, numbers, dots, hyphens).' };
    }
    return { valid: true, host };
  } catch {
    return { valid: false, host: '', error: 'Enter a valid hostname such as meet.google.com.' };
  }
}

function formatPermissionUpdatedAt(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
    return '';
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
    }).format(new Date(updatedAt));
  } catch {
    return '';
  }
}

export function SettingsModal({
  open,
  settings,
  initialSection = 'general',
  activeSection,
  onSectionChange,
  onClose,
  onUpdateSettings,
  onResetSettings,
  onPickDownloadDir,
  clearDataSlot,
  currentSiteOrigin,
  currentSiteLabel,
  onClearCurrentSiteData,
  permissions = [],
  onSetSitePermission,
  onRevokeSitePermission,
  onClearAllPermissions,
  onSleepInactivePanesNow,
  sleepingPaneCount,
}: SettingsModalProps) {
  const [internalSection, setInternalSection] = useState<SettingsSectionId>(initialSection);
  const [customUrlDraft, setCustomUrlDraft] = useState(settings.customSearchUrl);
  const [customUrlSaved, setCustomUrlSaved] = useState(false);
  const [newPaneUrlDraft, setNewPaneUrlDraft] = useState(settings.newPaneUrl);
  const [newPaneUrlSaved, setNewPaneUrlSaved] = useState(false);
  const [pickingDir, setPickingDir] = useState(false);

  // Privacy & Data quick action states
  const [clearingSite, setClearingSite] = useState(false);
  const [clearedSiteNote, setClearedSiteNote] = useState<string | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetDone, setResetDone] = useState(false);

  // Site Permissions states
  const [permissionQuery, setPermissionQuery] = useState('');
  const [confirmingClearPerms, setConfirmingClearPerms] = useState(false);
  const [clearingPerms, setClearingPerms] = useState(false);

  // Performance (Memory Saver) states
  const [hostInput, setHostInput] = useState('');
  const [hostError, setHostError] = useState<string | null>(null);
  const [sleepingNow, setSleepingNow] = useState(false);
  const [sleepDone, setSleepDone] = useState(false);

  // Shortcuts search state
  const [shortcutQuery, setShortcutQuery] = useState('');

  const [lensRef, lens] = useLiquidGlassLens();
  const titleId = useId();
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const wasOpenRef = useRef(false);

  const currentSection = activeSection ?? internalSection;

  const selectSection = (next: SettingsSectionId): void => {
    if (activeSection === undefined) {
      setInternalSection(next);
    }
    onSectionChange?.(next);
  };

  // Sync section when modal opens and clear transient feedback
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      if (activeSection === undefined) {
        setInternalSection(initialSection);
      }
      setConfirmingReset(false);
      setConfirmingClearPerms(false);
      setClearedSiteNote(null);
      setResetDone(false);
      setSleepDone(false);
      setHostError(null);
    }
    wasOpenRef.current = open;
  }, [open, initialSection, activeSection]);

  useEffect(() => {
    setCustomUrlDraft(settings.customSearchUrl);
    setCustomUrlSaved(false);
  }, [settings.customSearchUrl]);

  useEffect(() => {
    setNewPaneUrlDraft(settings.newPaneUrl);
    setNewPaneUrlSaved(false);
  }, [settings.newPaneUrl]);

  // Escape key closes modal
  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, onClose]);

  const customUrlValidation = useMemo(
    () => validateCustomSearchUrl(customUrlDraft),
    [customUrlDraft],
  );
  const customUrlDirty = customUrlDraft.trim() !== settings.customSearchUrl.trim();

  const newPaneUrlValidation = useMemo(
    () => validateNewPaneUrl(newPaneUrlDraft),
    [newPaneUrlDraft],
  );
  const newPaneUrlDirty = newPaneUrlValidation.normalized !== settings.newPaneUrl.trim();

  const zoomPercent = clampZoomPercent(settings.defaultZoomLevel);

  const filteredPermissions = useMemo(() => {
    const query = permissionQuery.trim().toLowerCase();
    const sorted = [...permissions].sort((a, b) => {
      const originCmp = a.origin.localeCompare(b.origin);
      return originCmp !== 0 ? originCmp : a.permission.localeCompare(b.permission);
    });
    if (!query) {
      return sorted;
    }
    return sorted.filter((entry) => {
      const kindLabel = PERMISSION_LABELS[entry.permission]?.toLowerCase() ?? entry.permission;
      return (
        entry.origin.toLowerCase().includes(query) ||
        kindLabel.includes(query) ||
        entry.permission.toLowerCase().includes(query) ||
        entry.decision.toLowerCase().includes(query)
      );
    });
  }, [permissions, permissionQuery]);

  const filteredShortcutGroups = useMemo(() => {
    const query = shortcutQuery.trim().toLowerCase();
    if (!query) {
      return SHORTCUT_GROUPS;
    }
    return SHORTCUT_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        const haystack = [
          group.title,
          item.action,
          item.note ?? '',
          ...item.keys,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(query);
      }),
    })).filter((group) => group.items.length > 0);
  }, [shortcutQuery]);

  if (!open) {
    return null;
  }

  const activeSectionMeta =
    NAV_SECTIONS.find((section) => section.id === currentSection) ?? NAV_SECTIONS[0];

  const handlePatch = (patch: TildeSettingsPatch): void => {
    void Promise.resolve(onUpdateSettings(patch)).catch((error) => {
      console.error('[tilde] settings update failed', error);
    });
  };

  const handleNavKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return;
    }
    event.preventDefault();
    let nextIndex = index;
    if (event.key === 'ArrowDown') {
      nextIndex = (index + 1) % NAV_SECTIONS.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (index - 1 + NAV_SECTIONS.length) % NAV_SECTIONS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = NAV_SECTIONS.length - 1;
    }
    const nextSection = NAV_SECTIONS[nextIndex];
    if (nextSection) {
      selectSection(nextSection.id);
      navRefs.current[nextIndex]?.focus();
    }
  };

  const handleSaveCustomSearchUrl = (): void => {
    if (!customUrlValidation.valid) {
      return;
    }
    const trimmed = customUrlDraft.trim();
    handlePatch({ customSearchUrl: trimmed });
    setCustomUrlSaved(true);
  };

  const handleSaveNewPaneUrl = (): void => {
    if (!newPaneUrlValidation.valid) {
      return;
    }
    setNewPaneUrlDraft(newPaneUrlValidation.normalized);
    handlePatch({ newPaneUrl: newPaneUrlValidation.normalized });
    setNewPaneUrlSaved(true);
  };

  const handlePickFolder = async (): Promise<void> => {
    if (!onPickDownloadDir || pickingDir) {
      return;
    }
    setPickingDir(true);
    try {
      const picked = await onPickDownloadDir();
      if (typeof picked === 'string' && picked.trim().length > 0 && picked !== settings.downloadDir) {
        await onUpdateSettings({ downloadDir: picked });
      }
    } catch (error) {
      console.error('[tilde] download folder picker failed', error);
    } finally {
      setPickingDir(false);
    }
  };

  const handleSetZoomPercent = (nextPct: number): void => {
    const clamped = Math.max(ZOOM_MIN_PCT, Math.min(ZOOM_MAX_PCT, nextPct));
    const factor = Number((clamped / 100).toFixed(2));
    handlePatch({ defaultZoomLevel: factor });
  };

  const handleClearCurrentSite = async (): Promise<void> => {
    if (!currentSiteOrigin || !onClearCurrentSiteData || clearingSite) {
      return;
    }
    setClearingSite(true);
    setClearedSiteNote(null);
    try {
      await onClearCurrentSiteData(currentSiteOrigin);
      setClearedSiteNote(`Cleared data for ${currentSiteLabel || currentSiteOrigin}`);
    } catch (error) {
      console.error('[tilde] clear current site data failed', error);
    } finally {
      setClearingSite(false);
    }
  };

  const handleConfirmReset = async (): Promise<void> => {
    if (!onResetSettings || resetting) {
      return;
    }
    setResetting(true);
    try {
      await onResetSettings();
      setConfirmingReset(false);
      setResetDone(true);
    } catch (error) {
      console.error('[tilde] reset settings failed', error);
    } finally {
      setResetting(false);
    }
  };

  const handlePermissionDecision = (
    entry: SitePermissionEntry,
    decision: PermissionDecision,
  ): void => {
    if (!onSetSitePermission || entry.decision === decision) {
      return;
    }
    void Promise.resolve(
      onSetSitePermission(entry.origin, entry.permission, decision),
    ).catch((error) => {
      console.error('[tilde] update site permission failed', error);
    });
  };

  const handleRevokePermission = (entry: SitePermissionEntry): void => {
    const task = onRevokeSitePermission
      ? onRevokeSitePermission(entry.origin, entry.permission)
      : onSetSitePermission?.(entry.origin, entry.permission, 'ask');
    if (task) {
      void Promise.resolve(task).catch((error) => {
        console.error('[tilde] revoke site permission failed', error);
      });
    }
  };

  const handleConfirmClearAllPermissions = async (): Promise<void> => {
    if (!onClearAllPermissions || clearingPerms) {
      return;
    }
    setClearingPerms(true);
    try {
      await onClearAllPermissions();
      setConfirmingClearPerms(false);
    } catch (error) {
      console.error('[tilde] clear all site permissions failed', error);
    } finally {
      setClearingPerms(false);
    }
  };

  const handleAddNeverSleepHost = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const parsed = normalizeHostEntry(hostInput);
    if (!parsed.valid) {
      setHostError(parsed.error ?? 'Enter a valid host.');
      return;
    }
    const existing = settings.memorySaverNeverSleepHosts;
    if (existing.some((host) => host.toLowerCase() === parsed.host)) {
      setHostError(`${parsed.host} is already in the allowlist.`);
      return;
    }
    handlePatch({
      memorySaverNeverSleepHosts: [...existing, parsed.host],
    });
    setHostInput('');
    setHostError(null);
  };

  const handleRemoveNeverSleepHost = (hostToRemove: string): void => {
    handlePatch({
      memorySaverNeverSleepHosts: settings.memorySaverNeverSleepHosts.filter(
        (host) => host !== hostToRemove,
      ),
    });
  };

  const handleSleepInactiveNow = async (): Promise<void> => {
    if (!onSleepInactivePanesNow || sleepingNow) {
      return;
    }
    setSleepingNow(true);
    setSleepDone(false);
    try {
      await onSleepInactivePanesNow();
      setSleepDone(true);
    } catch (error) {
      console.error('[tilde] sleep inactive panes failed', error);
    } finally {
      setSleepingNow(false);
    }
  };

  const renderGeneralSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Default Search Engine</h3>
        <div className="tilde-settings-card tilde-settings-card--padded">
          <div
            className="tilde-settings-engine-grid"
            role="radiogroup"
            aria-label="Default search engine"
          >
            {SEARCH_ENGINES.map((engine) => {
              const active = settings.searchEngine === engine.id;
              return (
                <button
                  key={engine.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`tilde-settings-engine-card${active ? ' is-active' : ''}`}
                  onClick={() => handlePatch({ searchEngine: engine.id })}
                >
                  <span className="tilde-settings-engine-name">
                    <span>{engine.label}</span>
                    {active ? (
                      <CheckIcon size={13} className="tilde-settings-engine-check" />
                    ) : null}
                  </span>
                  <span className="tilde-settings-engine-host">{engine.hostHint}</span>
                </button>
              );
            })}
          </div>

          {settings.searchEngine === 'custom' ? (
            <div className="tilde-settings-group">
              <label className="tilde-settings-row-label" htmlFor="tilde-custom-search-url">
                Custom search URL template
              </label>
              <div className="tilde-settings-field-row">
                <div
                  className={`tilde-settings-input-wrap${
                    !customUrlValidation.valid ? ' is-invalid' : ''
                  }`}
                >
                  <SearchIcon size={13} className="tilde-settings-input-icon" />
                  <input
                    id="tilde-custom-search-url"
                    type="url"
                    className="tilde-settings-input tilde-settings-input--mono"
                    value={customUrlDraft}
                    placeholder="https://example.com/search?q=%s"
                    aria-invalid={!customUrlValidation.valid}
                    onChange={(event) => {
                      setCustomUrlDraft(event.target.value);
                      setCustomUrlSaved(false);
                    }}
                    onBlur={() => {
                      if (customUrlDirty && customUrlValidation.valid) {
                        handleSaveCustomSearchUrl();
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        handleSaveCustomSearchUrl();
                      }
                    }}
                  />
                </div>
                <button
                  type="button"
                  className="tilde-settings-btn tilde-settings-btn--accent"
                  disabled={!customUrlValidation.valid || !customUrlDirty}
                  onClick={handleSaveCustomSearchUrl}
                >
                  Save
                </button>
              </div>
              {!customUrlValidation.valid ? (
                <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                  {customUrlValidation.error}
                </p>
              ) : customUrlSaved ? (
                <p className="tilde-settings-helper tilde-settings-helper--positive">
                  Saved custom search template.
                </p>
              ) : (
                <p className="tilde-settings-helper">
                  Use <code>%s</code> where Tilde inserts your query.
                  {customUrlValidation.preview ? ` Preview: ${customUrlValidation.preview}` : ''}
                </p>
              )}
            </div>
          ) : null}
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Startup &amp; Panes</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Restore session on startup</span>
              <span className="tilde-settings-row-desc">
                Reopen your previous tabs, split layouts, and floating panes when Tilde launches.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.restoreSessionOnStartup}
              aria-label="Restore session on startup"
              className={`tilde-settings-switch${
                settings.restoreSessionOnStartup ? ' is-on' : ''
              }`}
              onClick={() =>
                handlePatch({ restoreSessionOnStartup: !settings.restoreSessionOnStartup })
              }
            >
              <span className="tilde-settings-switch-thumb" />
            </button>
          </div>

          <div className="tilde-settings-row tilde-settings-row--stacked">
            <div className="tilde-settings-row-info">
              <label className="tilde-settings-row-label" htmlFor="tilde-new-pane-url">
                Default new-pane URL
              </label>
              <span className="tilde-settings-row-desc">
                Loaded when you open a new tab or split an empty pane.
              </span>
            </div>
            <div className="tilde-settings-field-row">
              <div
                className={`tilde-settings-input-wrap${
                  !newPaneUrlValidation.valid ? ' is-invalid' : ''
                }`}
              >
                <GlobeIcon size={13} className="tilde-settings-input-icon" />
                <input
                  id="tilde-new-pane-url"
                  type="text"
                  className="tilde-settings-input tilde-settings-input--mono"
                  value={newPaneUrlDraft}
                  placeholder="about:blank"
                  aria-invalid={!newPaneUrlValidation.valid}
                  onChange={(event) => {
                    setNewPaneUrlDraft(event.target.value);
                    setNewPaneUrlSaved(false);
                  }}
                  onBlur={() => {
                    if (newPaneUrlDirty && newPaneUrlValidation.valid) {
                      handleSaveNewPaneUrl();
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      handleSaveNewPaneUrl();
                    }
                  }}
                />
                {newPaneUrlDraft && newPaneUrlDraft !== 'about:blank' ? (
                  <button
                    type="button"
                    className="tilde-settings-input-clear"
                    title="Reset to about:blank"
                    aria-label="Reset new-pane URL to about:blank"
                    onClick={() => {
                      setNewPaneUrlDraft('about:blank');
                      handlePatch({ newPaneUrl: 'about:blank' });
                      setNewPaneUrlSaved(true);
                    }}
                  >
                    <XIcon size={11} />
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                className="tilde-settings-btn tilde-settings-btn--accent"
                disabled={!newPaneUrlValidation.valid || !newPaneUrlDirty}
                onClick={handleSaveNewPaneUrl}
              >
                Save
              </button>
            </div>
            {!newPaneUrlValidation.valid ? (
              <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                {newPaneUrlValidation.error}
              </p>
            ) : newPaneUrlSaved ? (
              <p className="tilde-settings-helper tilde-settings-helper--positive">
                Default new-pane URL updated.
              </p>
            ) : null}
          </div>

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">
                Open <code>_blank</code> links in
              </span>
              <span className="tilde-settings-row-desc">
                Choose whether links targeting a new window split beside the pane or open a tab.
              </span>
            </div>
            <div
              className="tilde-settings-segmented"
              role="radiogroup"
              aria-label="Open _blank links in"
            >
              {(
                [
                  { id: 'split', label: 'Split' },
                  { id: 'tab', label: 'Tab' },
                ] as ReadonlyArray<{ id: BlankLinkTarget; label: string }>
              ).map((option) => {
                const active = settings.blankLinkTarget === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`tilde-settings-segment${active ? ' is-active' : ''}`}
                    onClick={() => handlePatch({ blankLinkTarget: option.id })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Downloads</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--stacked">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Download folder</span>
              <span className="tilde-settings-row-desc">
                Default destination where Tilde saves downloaded files.
              </span>
            </div>
            <div className="tilde-settings-field-row">
              <div className="tilde-settings-path-box" title={settings.downloadDir || 'System Downloads'}>
                <FolderIcon size={14} className="tilde-settings-input-icon" />
                <span className="tilde-settings-path-text">
                  {settings.downloadDir || '~/Downloads'}
                </span>
              </div>
              <button
                type="button"
                className="tilde-settings-btn"
                disabled={!onPickDownloadDir || pickingDir}
                onClick={() => void handlePickFolder()}
              >
                <FolderIcon size={13} />
                <span>{pickingDir ? 'Choosing…' : 'Choose Folder…'}</span>
              </button>
            </div>
          </div>

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Ask where to save each file</span>
              <span className="tilde-settings-row-desc">
                Show a save dialog before starting every download.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.askWhereToSave}
              aria-label="Ask where to save each file"
              className={`tilde-settings-switch${settings.askWhereToSave ? ' is-on' : ''}`}
              onClick={() => handlePatch({ askWhereToSave: !settings.askWhereToSave })}
            >
              <span className="tilde-settings-switch-thumb" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  const renderAppearanceSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Workspace Chrome</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--stacked">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Default tab bar mode</span>
              <span className="tilde-settings-row-desc">
                Preferred orientation for new windows. Toggle anytime with ⌘/ or ⌥⌘/.
              </span>
            </div>
            <div
              className="tilde-settings-segmented tilde-settings-segmented--full tilde-settings-segmented--cols-3"
              role="radiogroup"
              aria-label="Default tab bar mode"
            >
              {(
                [
                  { id: 'top', label: 'Top', Icon: PanelTopIcon },
                  { id: 'side', label: 'Side', Icon: PanelLeftIcon },
                  { id: 'hidden', label: 'Hidden', Icon: PanelLeftCloseIcon },
                ] as ReadonlyArray<{
                  id: TabBarMode;
                  label: string;
                  Icon: ComponentType<IconProps>;
                }>
              ).map(({ id, label, Icon }) => {
                const active = settings.defaultTabBarMode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`tilde-settings-segment${active ? ' is-active' : ''}`}
                    onClick={() => handlePatch({ defaultTabBarMode: id })}
                  >
                    <Icon size={14} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Auto-hide pane titlebars</span>
              <span className="tilde-settings-row-desc">
                Let pages extend edge-to-edge and float Liquid Glass titlebars on hover.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.paneHeaderAutoHide}
              aria-label="Auto-hide pane titlebars"
              className={`tilde-settings-switch${settings.paneHeaderAutoHide ? ' is-on' : ''}`}
              onClick={() => handlePatch({ paneHeaderAutoHide: !settings.paneHeaderAutoHide })}
            >
              <span className="tilde-settings-switch-thumb" />
            </button>
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Reading &amp; Motion</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--stacked">
            <div className="tilde-settings-field-row" style={{ justifyContent: 'space-between' }}>
              <div className="tilde-settings-row-info">
                <label className="tilde-settings-row-label" htmlFor="tilde-default-zoom-range">
                  Default page zoom
                </label>
                <span className="tilde-settings-row-desc">
                  Applied to newly opened pages between 75% and 150%.
                </span>
              </div>
              {zoomPercent !== 100 ? (
                <button
                  type="button"
                  className="tilde-settings-btn tilde-settings-btn--sm"
                  onClick={() => handleSetZoomPercent(100)}
                >
                  Reset 100%
                </button>
              ) : null}
            </div>

            <div className="tilde-settings-zoom-wrap">
              <div className="tilde-settings-zoom-controls">
                <button
                  type="button"
                  className="tilde-settings-zoom-stepper"
                  disabled={zoomPercent <= ZOOM_MIN_PCT}
                  aria-label="Decrease default page zoom"
                  onClick={() => handleSetZoomPercent(zoomPercent - ZOOM_STEP_PCT)}
                >
                  −
                </button>
                <input
                  id="tilde-default-zoom-range"
                  type="range"
                  className="tilde-settings-range"
                  min={ZOOM_MIN_PCT}
                  max={ZOOM_MAX_PCT}
                  step={ZOOM_STEP_PCT}
                  value={zoomPercent}
                  aria-valuetext={`${zoomPercent}%`}
                  onChange={(event) => handleSetZoomPercent(Number(event.target.value))}
                />
                <button
                  type="button"
                  className="tilde-settings-zoom-stepper"
                  disabled={zoomPercent >= ZOOM_MAX_PCT}
                  aria-label="Increase default page zoom"
                  onClick={() => handleSetZoomPercent(zoomPercent + ZOOM_STEP_PCT)}
                >
                  +
                </button>
                <span className="tilde-settings-zoom-value">{zoomPercent}%</span>
              </div>
              <div className="tilde-settings-zoom-ticks" aria-hidden="true">
                <span>75%</span>
                <span>100%</span>
                <span>125%</span>
                <span>150%</span>
              </div>
            </div>
          </div>

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Reduced motion</span>
              <span className="tilde-settings-row-desc">
                Minimize Liquid Glass transitions, spring animations, and hover movement.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.reducedMotion}
              aria-label="Reduced motion"
              className={`tilde-settings-switch${settings.reducedMotion ? ' is-on' : ''}`}
              onClick={() => handlePatch({ reducedMotion: !settings.reducedMotion })}
            >
              <span className="tilde-settings-switch-thumb" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  const renderPrivacySection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Clear Browsing Data</h3>
        <div className="tilde-settings-slot">
          {clearDataSlot ?? (
            <div className="tilde-settings-slot-fallback">
              Browsing data clean-up controls appear here.
            </div>
          )}
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Quick Actions</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Clear current site data</span>
              <span className="tilde-settings-row-desc">
                {currentSiteOrigin ? (
                  <>
                    Remove cookies, storage, and cache for{' '}
                    <span className="tilde-settings-origin-chip" title={currentSiteOrigin}>
                      {currentSiteLabel || currentSiteOrigin}
                    </span>
                  </>
                ) : (
                  'Focus a website pane to clear its cookies, storage, and cache.'
                )}
              </span>
              {clearedSiteNote ? (
                <span className="tilde-settings-status-pill" style={{ alignSelf: 'flex-start', marginTop: 6 }}>
                  <CheckIcon size={12} />
                  <span>{clearedSiteNote}</span>
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="tilde-settings-btn tilde-settings-btn--danger"
              disabled={!currentSiteOrigin || !onClearCurrentSiteData || clearingSite}
              onClick={() => void handleClearCurrentSite()}
            >
              <Trash2Icon size={13} />
              <span>{clearingSite ? 'Clearing…' : 'Clear Current Site Data'}</span>
            </button>
          </div>
        </div>

        <div className="tilde-settings-card tilde-settings-card--danger">
          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Reset all settings to defaults</span>
              <span className="tilde-settings-row-desc">
                Restore search, appearance, download, and Memory Saver preferences. Bookmarks and history stay intact.
              </span>
              {resetDone ? (
                <span className="tilde-settings-status-pill" style={{ alignSelf: 'flex-start', marginTop: 6 }}>
                  <CheckIcon size={12} />
                  <span>All settings restored to defaults.</span>
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="tilde-settings-btn tilde-settings-btn--danger"
              disabled={!onResetSettings || resetting || confirmingReset}
              onClick={() => {
                setResetDone(false);
                setConfirmingReset(true);
              }}
            >
              <ReloadIcon size={13} />
              <span>Reset All Settings to Defaults</span>
            </button>
          </div>

          {confirmingReset ? (
            <div className="tilde-settings-confirm-bar" role="alert">
              <span>Reset every Tilde preference back to factory defaults?</span>
              <div className="tilde-settings-confirm-actions">
                <button
                  type="button"
                  className="tilde-settings-btn tilde-settings-btn--sm"
                  disabled={resetting}
                  onClick={() => setConfirmingReset(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="tilde-settings-btn tilde-settings-btn--sm tilde-settings-btn--danger"
                  disabled={resetting}
                  onClick={() => void handleConfirmReset()}
                >
                  {resetting ? 'Resetting…' : 'Confirm Reset'}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );

  const renderPermissionsSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-toolbar">
        <div className="tilde-settings-input-wrap">
          <SearchIcon size={13} className="tilde-settings-input-icon" />
          <input
            type="search"
            className="tilde-settings-input"
            value={permissionQuery}
            placeholder="Search saved origins or permissions…"
            aria-label="Search site permissions"
            onChange={(event) => setPermissionQuery(event.target.value)}
          />
          {permissionQuery ? (
            <button
              type="button"
              className="tilde-settings-input-clear"
              aria-label="Clear permission search"
              onClick={() => setPermissionQuery('')}
            >
              <XIcon size={11} />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="tilde-settings-btn tilde-settings-btn--danger"
          disabled={permissions.length === 0 || !onClearAllPermissions || clearingPerms || confirmingClearPerms}
          onClick={() => setConfirmingClearPerms(true)}
        >
          <Trash2Icon size={13} />
          <span>Clear All Permissions</span>
        </button>
      </div>

      {confirmingClearPerms ? (
        <div className="tilde-settings-card tilde-settings-card--danger">
          <div className="tilde-settings-confirm-bar" role="alert" style={{ borderTop: 0 }}>
            <span>
              Remove all {permissions.length} saved site{' '}
              {permissions.length === 1 ? 'permission' : 'permissions'}? Sites will ask again next time.
            </span>
            <div className="tilde-settings-confirm-actions">
              <button
                type="button"
                className="tilde-settings-btn tilde-settings-btn--sm"
                disabled={clearingPerms}
                onClick={() => setConfirmingClearPerms(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="tilde-settings-btn tilde-settings-btn--sm tilde-settings-btn--danger"
                disabled={clearingPerms}
                onClick={() => void handleConfirmClearAllPermissions()}
              >
                {clearingPerms ? 'Clearing…' : 'Clear All'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {filteredPermissions.length === 0 ? (
        <div className="tilde-settings-empty">
          <div className="tilde-settings-empty-icon">
            <GlobeIcon size={18} />
          </div>
          <div className="tilde-settings-empty-title">
            {permissions.length === 0 ? 'No saved site permissions' : 'No matching permissions'}
          </div>
          <div className="tilde-settings-empty-desc">
            {permissions.length === 0
              ? 'When you allow or deny camera, microphone, location, or notification requests, your saved decisions appear here.'
              : `No saved permission entries match “${permissionQuery.trim()}”.`}
          </div>
        </div>
      ) : (
        <div className="tilde-settings-perm-list" role="list" aria-label="Saved site permissions">
          {filteredPermissions.map((entry) => {
            const key = `${entry.origin}::${entry.permission}`;
            const kindLabel = PERMISSION_LABELS[entry.permission] ?? entry.permission;
            const updatedLabel = formatPermissionUpdatedAt(entry.updatedAt);
            return (
              <div key={key} className="tilde-settings-perm-row" role="listitem">
                <div className="tilde-settings-perm-info">
                  <span className="tilde-settings-perm-origin" title={entry.origin}>
                    {entry.origin}
                  </span>
                  <div className="tilde-settings-perm-meta">
                    <span className="tilde-settings-perm-kind">{kindLabel}</span>
                    {updatedLabel ? (
                      <span className="tilde-settings-perm-date">Updated {updatedLabel}</span>
                    ) : null}
                  </div>
                </div>

                <div className="tilde-settings-perm-actions">
                  <div
                    className="tilde-settings-segmented"
                    role="radiogroup"
                    aria-label={`${kindLabel} permission for ${entry.origin}`}
                  >
                    {(
                      [
                        { id: 'allow', label: 'Allow', tone: 'is-positive' },
                        { id: 'deny', label: 'Deny', tone: 'is-danger' },
                        { id: 'ask', label: 'Ask', tone: '' },
                      ] as ReadonlyArray<{
                        id: PermissionDecision;
                        label: string;
                        tone: string;
                      }>
                    ).map((opt) => {
                      const active = entry.decision === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={!onSetSitePermission}
                          className={`tilde-settings-segment${active ? ` is-active ${opt.tone}` : ''}`}
                          onClick={() => handlePermissionDecision(entry, opt.id)}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    className="tilde-settings-btn tilde-settings-btn--sm"
                    disabled={!onRevokeSitePermission && !onSetSitePermission}
                    title={`Revoke ${kindLabel.toLowerCase()} grant for ${entry.origin}`}
                    aria-label={`Revoke ${kindLabel} permission for ${entry.origin}`}
                    onClick={() => handleRevokePermission(entry)}
                  >
                    <Trash2Icon size={12} />
                    <span>Revoke</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderPerformanceSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Memory Saver</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Enable Memory Saver</span>
              <span className="tilde-settings-row-desc">
                Automatically put idle background panes to sleep and wake them seamlessly on click.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.memorySaverEnabled}
              aria-label="Enable Memory Saver"
              className={`tilde-settings-switch${settings.memorySaverEnabled ? ' is-on' : ''}`}
              onClick={() => handlePatch({ memorySaverEnabled: !settings.memorySaverEnabled })}
            >
              <span className="tilde-settings-switch-thumb" />
            </button>
          </div>

          <div
            className={`tilde-settings-row tilde-settings-row--stacked${
              !settings.memorySaverEnabled ? ' is-dimmed' : ''
            }`}
          >
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Idle timeout</span>
              <span className="tilde-settings-row-desc">
                Sleep inactive non-audible panes after they sit unused for this duration.
              </span>
            </div>
            <div
              className="tilde-settings-segmented tilde-settings-segmented--full tilde-settings-segmented--cols-4"
              role="radiogroup"
              aria-label="Memory Saver idle timeout"
            >
              {IDLE_TIMEOUT_OPTIONS.map((option) => {
                const active = settings.memorySaverIdleMinutes === option.minutes;
                return (
                  <button
                    key={option.minutes}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={!settings.memorySaverEnabled}
                    className={`tilde-settings-segment${active ? ' is-active' : ''}`}
                    onClick={() => handlePatch({ memorySaverIdleMinutes: option.minutes })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Reclaim memory right now</span>
              <span className="tilde-settings-row-desc">
                Put all inactive background panes to sleep immediately, respecting your allowlist.
                {typeof sleepingPaneCount === 'number' && sleepingPaneCount > 0
                  ? ` (${sleepingPaneCount} currently sleeping)`
                  : ''}
              </span>
              {sleepDone ? (
                <span className="tilde-settings-status-pill" style={{ alignSelf: 'flex-start', marginTop: 6 }}>
                  <CheckIcon size={12} />
                  <span>Inactive panes put to sleep.</span>
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="tilde-settings-btn tilde-settings-btn--accent"
              disabled={!onSleepInactivePanesNow || sleepingNow}
              onClick={() => void handleSleepInactiveNow()}
            >
              <BoltGaugeIcon size={13} />
              <span>{sleepingNow ? 'Sleeping…' : 'Sleep Inactive Panes Now'}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Never-Sleep Host Allowlist</h3>
        <div className="tilde-settings-card tilde-settings-card--padded">
          <div className="tilde-settings-row-info">
            <span className="tilde-settings-row-label">Always keep these hosts awake</span>
            <span className="tilde-settings-row-desc">
              Panes visiting matching domains stay active even when idle (e.g. music, chat, or dashboards).
            </span>
          </div>

          <form className="tilde-settings-field-row" onSubmit={handleAddNeverSleepHost}>
            <div className={`tilde-settings-input-wrap${hostError ? ' is-invalid' : ''}`}>
              <GlobeIcon size={13} className="tilde-settings-input-icon" />
              <input
                type="text"
                className="tilde-settings-input tilde-settings-input--mono"
                value={hostInput}
                placeholder="meet.google.com"
                aria-label="Add host to never-sleep allowlist"
                aria-invalid={Boolean(hostError)}
                onChange={(event) => {
                  setHostInput(event.target.value);
                  if (hostError) setHostError(null);
                }}
              />
            </div>
            <button
              type="submit"
              className="tilde-settings-btn tilde-settings-btn--accent"
              disabled={!hostInput.trim()}
            >
              <PlusIcon size={13} />
              <span>Add Host</span>
            </button>
          </form>

          {hostError ? (
            <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
              {hostError}
            </p>
          ) : null}

          {settings.memorySaverNeverSleepHosts.length === 0 ? (
            <p className="tilde-settings-helper">
              No hosts pinned yet. Add a domain above to exempt it from Memory Saver.
            </p>
          ) : (
            <div className="tilde-settings-host-chips" role="list" aria-label="Never-sleep hosts">
              {settings.memorySaverNeverSleepHosts.map((host) => (
                <span key={host} className="tilde-settings-host-chip" role="listitem">
                  <span>{host}</span>
                  <button
                    type="button"
                    className="tilde-settings-host-chip-remove"
                    aria-label={`Remove ${host} from allowlist`}
                    title={`Remove ${host}`}
                    onClick={() => handleRemoveNeverSleepHost(host)}
                  >
                    <XIcon size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  const renderShortcutsSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-toolbar">
        <div className="tilde-settings-input-wrap">
          <SearchIcon size={13} className="tilde-settings-input-icon" />
          <input
            type="search"
            className="tilde-settings-input"
            value={shortcutQuery}
            placeholder="Filter shortcuts, actions, or gestures (e.g. ⌘K, split, swipe)…"
            aria-label="Filter shortcuts and gestures"
            onChange={(event) => setShortcutQuery(event.target.value)}
          />
          {shortcutQuery ? (
            <button
              type="button"
              className="tilde-settings-input-clear"
              aria-label="Clear shortcut filter"
              onClick={() => setShortcutQuery('')}
            >
              <XIcon size={11} />
            </button>
          ) : null}
        </div>
      </div>

      {filteredShortcutGroups.length === 0 ? (
        <div className="tilde-settings-empty">
          <div className="tilde-settings-empty-icon">
            <CommandIcon size={18} />
          </div>
          <div className="tilde-settings-empty-title">No matching shortcuts</div>
          <div className="tilde-settings-empty-desc">
            No keyboard shortcuts or gestures match “{shortcutQuery.trim()}”.
          </div>
        </div>
      ) : (
        filteredShortcutGroups.map((group) => (
          <div key={group.id} className="tilde-settings-group">
            <h3 className="tilde-settings-group-title">{group.title}</h3>
            <div className="tilde-settings-card" role="table" aria-label={group.title}>
              {group.items.map((item) => (
                <div key={item.id} className="tilde-settings-shortcut-row" role="row">
                  <div className="tilde-settings-shortcut-text" role="cell">
                    <span className="tilde-settings-shortcut-action">{item.action}</span>
                    {item.note ? (
                      <span className="tilde-settings-shortcut-note">{item.note}</span>
                    ) : null}
                  </div>
                  <div className="tilde-settings-shortcut-keys" role="cell">
                    {item.keys.map((keyCombo, keyIdx) => (
                      <span
                        key={keyCombo}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      >
                        {keyIdx > 0 ? <span className="tilde-settings-kbd-sep">or</span> : null}
                        <kbd
                          className={`tilde-settings-kbd${
                            item.isGesture ? ' tilde-settings-kbd--gesture' : ''
                          }`}
                        >
                          {keyCombo}
                        </kbd>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );

  const renderSectionContent = () => {
    switch (currentSection) {
      case 'general':
        return renderGeneralSection();
      case 'appearance':
        return renderAppearanceSection();
      case 'privacy':
        return renderPrivacySection();
      case 'permissions':
        return renderPermissionsSection();
      case 'performance':
        return renderPerformanceSection();
      case 'shortcuts':
        return renderShortcutsSection();
    }
  };

  return (
    <div
      className={`tilde-settings-backdrop${settings.reducedMotion ? ' is-reduced-motion' : ''}`}
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={lensRef}
        className={`tilde-settings-dialog${lens ? ' has-lens' : ''}`}
        style={lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onPointerDown={(event) => event.stopPropagation()}
        onPointerMove={trackGlassPointer}
      >
        {lens ? <LiquidGlassLensFilter lens={lens} /> : null}

        <aside className="tilde-settings-rail">
          <div className="tilde-settings-rail-header">
            <div className="tilde-settings-brand">
              <span className="tilde-settings-brand-mark" aria-hidden="true">
                ~
              </span>
              <div className="tilde-settings-brand-text">
                <h2 id={titleId} className="tilde-settings-brand-title">
                  Settings
                </h2>
                <span className="tilde-settings-brand-sub">Tilde Preferences</span>
              </div>
            </div>
          </div>

          <nav
            className="tilde-settings-nav"
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="vertical"
          >
            {NAV_SECTIONS.map((section, index) => {
              const active = section.id === currentSection;
              const SectionIcon = section.Icon;
              const badgeCount =
                section.id === 'permissions' && permissions.length > 0
                  ? permissions.length
                  : null;
              return (
                <button
                  key={section.id}
                  ref={(node) => {
                    navRefs.current[index] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`tilde-settings-tab-${section.id}`}
                  aria-selected={active}
                  aria-controls={`tilde-settings-panel-${section.id}`}
                  tabIndex={active ? 0 : -1}
                  className={`tilde-settings-nav-item${active ? ' is-active' : ''}`}
                  onClick={() => selectSection(section.id)}
                  onKeyDown={(event) => handleNavKeyDown(event, index)}
                >
                  <span className="tilde-settings-nav-icon">
                    <SectionIcon size={15} />
                  </span>
                  <span className="tilde-settings-nav-label">{section.label}</span>
                  {badgeCount !== null ? (
                    <span className="tilde-settings-nav-badge">{badgeCount}</span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div className="tilde-settings-rail-footer">
            <span>Close</span>
            <kbd className="tilde-settings-kbd">Esc</kbd>
          </div>
        </aside>

        <section
          className="tilde-settings-main"
          role="tabpanel"
          id={`tilde-settings-panel-${currentSection}`}
          aria-labelledby={`tilde-settings-tab-${currentSection}`}
        >
          <header className="tilde-settings-header">
            <div className="tilde-settings-header-text">
              <h2 className="tilde-settings-section-title">{activeSectionMeta.title}</h2>
              <p className="tilde-settings-section-desc">{activeSectionMeta.description}</p>
            </div>
            <button
              type="button"
              className="tilde-settings-close-btn"
              title="Close Settings (Esc)"
              aria-label="Close Settings"
              onClick={onClose}
            >
              <XIcon size={15} />
            </button>
          </header>

          <div className="tilde-settings-body">{renderSectionContent()}</div>
        </section>
      </div>
    </div>
  );
}
