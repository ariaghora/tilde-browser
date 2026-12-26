import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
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
  ChevronsUpDownIcon,
  CommandIcon,
  GlobeIcon,
  LayersIcon,
  LockIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
  type IconProps,
} from '../shared/icons';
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
  Icon: ComponentType<IconProps>;
}

interface SearchEngineOption {
  id: SearchEnginePreset;
  label: string;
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
  { id: 'general', label: 'General', title: 'General', Icon: SlidersHorizontalIcon },
  { id: 'appearance', label: 'Appearance', title: 'Appearance', Icon: LayersIcon },
  { id: 'privacy', label: 'Privacy & Data', title: 'Privacy & Data', Icon: LockIcon },
  { id: 'permissions', label: 'Site Permissions', title: 'Site Permissions', Icon: GlobeIcon },
  { id: 'performance', label: 'Performance', title: 'Performance', Icon: BoltGaugeIcon },
  { id: 'shortcuts', label: 'Shortcuts', title: 'Shortcuts', Icon: CommandIcon },
];

const SEARCH_ENGINES: ReadonlyArray<SearchEngineOption> = [
  { id: 'google', label: 'Google' },
  { id: 'duckduckgo', label: 'DuckDuckGo' },
  { id: 'kagi', label: 'Kagi' },
  { id: 'brave', label: 'Brave' },
  { id: 'perplexity', label: 'Perplexity' },
  { id: 'custom', label: 'Custom…' },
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
      { id: 'nav-url', action: 'Focus address bar', keys: ['⌘L'] },
      { id: 'nav-back', action: 'Go back', keys: ['⌘[', '⌘←'] },
      { id: 'nav-forward', action: 'Go forward', keys: ['⌘]', '⌘→'] },
      { id: 'nav-reload', action: 'Reload active pane', keys: ['⌘R'] },
      { id: 'nav-hard-reload', action: 'Hard reload', keys: ['⇧⌘R'] },
      { id: 'nav-find', action: 'Find in page', keys: ['⌘F'] },
      { id: 'nav-zoom', action: 'Zoom in, out, or reset', keys: ['⌘+', '⌘-', '⌘0'] },
    ],
  },
  {
    id: 'tabs',
    title: 'Tabs',
    items: [
      { id: 'tab-bar-toggle', action: 'Show or hide tab bar', keys: ['⌘/'] },
      { id: 'tab-bar-orient', action: 'Switch top or side tab bar', keys: ['⌥⌘/'] },
      { id: 'tab-new', action: 'New tab', keys: ['⌘T'] },
      { id: 'tab-close', action: 'Close active pane or tab', keys: ['⌘W'] },
      { id: 'tab-reopen', action: 'Reopen last closed pane or tab', keys: ['⇧⌘T'] },
      { id: 'tab-cycle', action: 'Next or previous tab', keys: ['⌃⇥', '⌃⇧⇥'] },
    ],
  },
  {
    id: 'command',
    title: 'Command Bar & Tools',
    items: [
      { id: 'cmd-bar', action: 'Open Command Bar', keys: ['⌘K'] },
      { id: 'cmd-cleanup', action: 'Clear Browsing Data', keys: ['⇧⌘⌫'] },
      { id: 'cmd-settings', action: 'Open Settings', keys: ['⌘,'] },
      { id: 'cmd-devtools', action: 'Toggle DevTools', keys: ['⌥⌘I'] },
      { id: 'cmd-print', action: 'Print active pane', keys: ['⌘P'] },
    ],
  },
  {
    id: 'tiling',
    title: 'Tiling',
    items: [
      { id: 'tile-zoom', action: 'Zoom or unzoom active pane', keys: ['⇧⌘↵'] },
      { id: 'tile-equalize', action: 'Equalize split ratios', keys: ['⇧⌘='] },
      { id: 'tile-rotate', action: 'Rotate split orientation', keys: ['⌥⌘R'] },
      { id: 'tile-swap', action: 'Swap pane with neighbor', keys: ['⇧⌥⌘←/→/↑/↓'] },
      { id: 'tile-split', action: 'Split pane right or down', keys: ['⌘D', '⇧⌘D'] },
      { id: 'tile-float-drag', action: 'Detach pane as floating window', note: 'Hold Option while dragging a pane header', keys: ['⌥ + Drag'], isGesture: true },
      { id: 'tile-swap-drag', action: 'Swap panes on drop', note: 'Hold Shift while dragging a pane header', keys: ['⇧ + Drag'], isGesture: true },
    ],
  },
  {
    id: 'gestures',
    title: 'Trackpad Gestures',
    items: [
      { id: 'gesture-back', action: 'Navigate back', keys: ['Two-finger swipe right'], isGesture: true },
      { id: 'gesture-forward', action: 'Navigate forward', keys: ['Two-finger swipe left'], isGesture: true },
      { id: 'gesture-pinch', action: 'Smart zoom', keys: ['Two-finger pinch'], isGesture: true },
      { id: 'gesture-scroll', action: 'Scroll pane', keys: ['Two-finger scroll'], isGesture: true },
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
        const haystack = [group.title, item.action, item.note ?? '', ...item.keys]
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
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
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
      setClearedSiteNote(`Cleared data for ${currentSiteLabel || currentSiteOrigin}.`);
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
      setHostError(`${parsed.host} is already listed.`);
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
        <h3 className="tilde-settings-group-title">Search</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <label className="tilde-settings-row-label" htmlFor="tilde-search-engine-select">
              Search engine
            </label>
            <div className="tilde-settings-select-wrap">
              <select
                id="tilde-search-engine-select"
                className="tilde-settings-select"
                value={settings.searchEngine}
                onChange={(event) =>
                  handlePatch({ searchEngine: event.target.value as SearchEnginePreset })
                }
              >
                {SEARCH_ENGINES.map((engine) => (
                  <option key={engine.id} value={engine.id}>
                    {engine.label}
                  </option>
                ))}
              </select>
              <ChevronsUpDownIcon size={12} className="tilde-settings-select-chevron" />
            </div>
          </div>

          {settings.searchEngine === 'custom' ? (
            <div className="tilde-settings-row tilde-settings-row--stacked">
              <label className="tilde-settings-row-label" htmlFor="tilde-custom-search-url">
                Search URL template
              </label>
              <div className="tilde-settings-field-row">
                <div
                  className={`tilde-settings-input-wrap${
                    !customUrlValidation.valid ? ' is-invalid' : ''
                  }`}
                >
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
                  Saved search template.
                </p>
              ) : (
                <p className="tilde-settings-helper">
                  Use <code>%s</code> for the search query.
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
            <span className="tilde-settings-row-label">Restore session on startup</span>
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
            <div className="tilde-settings-field-row" style={{ justifyContent: 'space-between' }}>
              <label className="tilde-settings-row-label" htmlFor="tilde-new-pane-url">
                New pane URL
              </label>
              <div className="tilde-settings-row-control">
                <div
                  className={`tilde-settings-input-wrap tilde-settings-input-wrap--inline${
                    !newPaneUrlValidation.valid ? ' is-invalid' : ''
                  }`}
                >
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
                {newPaneUrlDirty ? (
                  <button
                    type="button"
                    className="tilde-settings-btn tilde-settings-btn--accent"
                    disabled={!newPaneUrlValidation.valid}
                    onClick={handleSaveNewPaneUrl}
                  >
                    Save
                  </button>
                ) : null}
              </div>
            </div>
            {!newPaneUrlValidation.valid ? (
              <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                {newPaneUrlValidation.error}
              </p>
            ) : newPaneUrlSaved ? (
              <p className="tilde-settings-helper tilde-settings-helper--positive">Saved.</p>
            ) : null}
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Open new-window links in</span>
            <div
              className="tilde-settings-segmented"
              role="radiogroup"
              aria-label="Open new-window links in"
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
          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Download folder</span>
              <span
                className="tilde-settings-row-desc tilde-settings-row-desc--mono"
                title={settings.downloadDir || '~/Downloads'}
              >
                {settings.downloadDir || '~/Downloads'}
              </span>
            </div>
            <button
              type="button"
              className="tilde-settings-btn"
              disabled={!onPickDownloadDir || pickingDir}
              onClick={() => void handlePickFolder()}
            >
              {pickingDir ? 'Choosing…' : 'Choose…'}
            </button>
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Ask where to save each file</span>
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
        <h3 className="tilde-settings-group-title">Workspace</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Tab bar</span>
            <div
              className="tilde-settings-segmented"
              role="radiogroup"
              aria-label="Default tab bar mode"
            >
              {(
                [
                  { id: 'top', label: 'Top' },
                  { id: 'side', label: 'Side' },
                  { id: 'hidden', label: 'Hidden' },
                ] as ReadonlyArray<{ id: TabBarMode; label: string }>
              ).map(({ id, label }) => {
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
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Auto-hide pane titlebars</span>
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
        <h3 className="tilde-settings-group-title">Display</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <label className="tilde-settings-row-label" htmlFor="tilde-default-zoom-range">
              Default page zoom
            </label>
            <div className="tilde-settings-zoom-controls">
              {zoomPercent !== 100 ? (
                <button
                  type="button"
                  className="tilde-settings-btn tilde-settings-btn--sm tilde-settings-btn--ghost"
                  onClick={() => handleSetZoomPercent(100)}
                >
                  Reset
                </button>
              ) : null}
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
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Reduced motion</span>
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
              Browsing data controls appear here.
            </div>
          )}
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Site Data &amp; Reset</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Current site</span>
              <span className="tilde-settings-row-desc" title={currentSiteOrigin ?? undefined}>
                {clearedSiteNote ??
                  (currentSiteOrigin
                    ? currentSiteLabel || currentSiteOrigin
                    : 'No active website pane')}
              </span>
            </div>
            <button
              type="button"
              className="tilde-settings-btn tilde-settings-btn--danger"
              disabled={!currentSiteOrigin || !onClearCurrentSiteData || clearingSite}
              onClick={() => void handleClearCurrentSite()}
            >
              {clearingSite ? 'Clearing…' : 'Clear Site Data'}
            </button>
          </div>

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Reset preferences</span>
              {resetDone ? (
                <span className="tilde-settings-inline-note">Settings restored to defaults.</span>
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
              Reset to Defaults…
            </button>
          </div>

          {confirmingReset ? (
            <div className="tilde-settings-confirm-bar" role="alert">
              <span>Reset all preferences to their default values?</span>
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
                  className="tilde-settings-btn tilde-settings-btn--sm tilde-settings-btn--danger-solid"
                  disabled={resetting}
                  onClick={() => void handleConfirmReset()}
                >
                  {resetting ? 'Resetting…' : 'Reset'}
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
            placeholder="Filter sites or permissions…"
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
          disabled={
            permissions.length === 0 ||
            !onClearAllPermissions ||
            clearingPerms ||
            confirmingClearPerms
          }
          onClick={() => setConfirmingClearPerms(true)}
        >
          Clear All…
        </button>
      </div>

      {confirmingClearPerms ? (
        <div
          className="tilde-settings-confirm-bar tilde-settings-confirm-bar--standalone"
          role="alert"
        >
          <span>
            Remove all {permissions.length} saved site{' '}
            {permissions.length === 1 ? 'permission' : 'permissions'}?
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
              className="tilde-settings-btn tilde-settings-btn--sm tilde-settings-btn--danger-solid"
              disabled={clearingPerms}
              onClick={() => void handleConfirmClearAllPermissions()}
            >
              {clearingPerms ? 'Clearing…' : 'Clear All'}
            </button>
          </div>
        </div>
      ) : null}

      {filteredPermissions.length === 0 ? (
        <div className="tilde-settings-empty">
          {permissions.length === 0
            ? 'No saved site permissions.'
            : `No permissions match “${permissionQuery.trim()}”.`}
        </div>
      ) : (
        <div className="tilde-settings-card" role="list" aria-label="Saved site permissions">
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
                    <span>{kindLabel}</span>
                    {updatedLabel ? <span>Updated {updatedLabel}</span> : null}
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
                        { id: 'allow', label: 'Allow' },
                        { id: 'deny', label: 'Deny' },
                        { id: 'ask', label: 'Ask' },
                      ] as ReadonlyArray<{
                        id: PermissionDecision;
                        label: string;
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
                          className={`tilde-settings-segment${active ? ' is-active' : ''}`}
                          onClick={() => handlePermissionDecision(entry, opt.id)}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    className="tilde-settings-btn tilde-settings-btn--sm tilde-settings-btn--ghost"
                    disabled={!onRevokeSitePermission && !onSetSitePermission}
                    title={`Revoke ${kindLabel.toLowerCase()} grant for ${entry.origin}`}
                    aria-label={`Revoke ${kindLabel} permission for ${entry.origin}`}
                    onClick={() => handleRevokePermission(entry)}
                  >
                    Revoke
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
              <span className="tilde-settings-row-label">Memory Saver</span>
              <span className="tilde-settings-row-desc">Sleep idle background panes</span>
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
            className={`tilde-settings-row${!settings.memorySaverEnabled ? ' is-dimmed' : ''}`}
          >
            <span className="tilde-settings-row-label">Sleep after</span>
            <div
              className="tilde-settings-segmented"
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
              <span className="tilde-settings-row-label">Inactive panes</span>
              {sleepDone ? (
                <span className="tilde-settings-inline-note">Inactive panes put to sleep.</span>
              ) : typeof sleepingPaneCount === 'number' && sleepingPaneCount > 0 ? (
                <span className="tilde-settings-row-desc">
                  {sleepingPaneCount} currently sleeping
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="tilde-settings-btn"
              disabled={!onSleepInactivePanesNow || sleepingNow}
              onClick={() => void handleSleepInactiveNow()}
            >
              {sleepingNow ? 'Sleeping…' : 'Sleep Now'}
            </button>
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Never Sleep These Sites</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--stacked">
            <form className="tilde-settings-field-row" onSubmit={handleAddNeverSleepHost}>
              <div className={`tilde-settings-input-wrap${hostError ? ' is-invalid' : ''}`}>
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
                className="tilde-settings-btn"
                disabled={!hostInput.trim()}
              >
                Add
              </button>
            </form>

            {hostError ? (
              <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                {hostError}
              </p>
            ) : null}

            {settings.memorySaverNeverSleepHosts.length > 0 ? (
              <div
                className="tilde-settings-host-chips"
                role="list"
                aria-label="Never-sleep hosts"
              >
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
            ) : null}
          </div>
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
            placeholder="Filter shortcuts…"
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
          No shortcuts match “{shortcutQuery.trim()}”.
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
        className="tilde-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <aside className="tilde-settings-rail">
          <div className="tilde-settings-rail-header">
            <h2 id={titleId} className="tilde-settings-brand-title">
              Settings
            </h2>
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
                    <span className="tilde-settings-nav-count">{badgeCount}</span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </aside>

        <section
          className="tilde-settings-main"
          role="tabpanel"
          id={`tilde-settings-panel-${currentSection}`}
          aria-labelledby={`tilde-settings-tab-${currentSection}`}
        >
          <header className="tilde-settings-header">
            <h2 className="tilde-settings-section-title">{activeSectionMeta.title}</h2>
            <button
              type="button"
              className="tilde-settings-close-btn"
              title="Close Settings (Esc)"
              aria-label="Close Settings"
              onClick={onClose}
            >
              <XIcon size={14} />
            </button>
          </header>

          <div className="tilde-settings-body">{renderSectionContent()}</div>
        </section>
      </div>
    </div>
  );
}
