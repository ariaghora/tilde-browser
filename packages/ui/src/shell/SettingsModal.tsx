import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  ComponentType,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from 'react';
import type {
  BlankLinkTarget,
  CreateProfileInput,
  GeneratedPasswordResult,
  GeneratePasswordOptions,
  NeverSaveOriginEntry,
  PasswordCopyResult,
  PasswordEntrySummary,
  PasswordExportResult,
  PasswordImportResult,
  PasswordRevealResult,
  PermissionDecision,
  ProfileAvatarIcon,
  ProfileSummary,
  SavePasswordInput,
  SearchEnginePreset,
  SitePermissionEntry,
  SitePermissionKind,
  TabBarMode,
  ThemePreference,
  TildeSettings,
  TildeSettingsPatch,
  TranslationDisplayMode,
  TranslationLanguageOption,
  UpdatePasswordInput,
  UpdateProfileInput,
  UpdateStateKind,
  UpdateStatusSnapshot,
} from '../bridge-types';
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  formatLanguageName,
  formatLanguageOptionLabel,
  mergeTranslationLanguages,
  normalizePreferredLanguageTag,
} from '../shared/translation';
import {
  BookOpenIcon,
  BriefcaseIcon,
  CheckIcon,
  CircleUserIcon,
  Code2Icon,
  CommandIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  InfoIcon,
  KeyRoundIcon,
  LayersIcon,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  UploadIcon,
  UsersIcon,
  XIcon,
  type IconProps,
} from '../shared/icons';
import { formatBytes } from '../shared/format';
import {
  Button,
  IconButton,
  SegmentedControl,
  Select,
  SheetSurface,
  Switch,
  TextField,
} from '../primitives';
import './settings-modal.css';

export type SettingsSectionId =
  | 'general'
  | 'profiles'
  | 'appearance'
  | 'privacy'
  | 'passwords'
  | 'permissions'
  | 'performance'
  | 'shortcuts'
  | 'about';

export interface SettingsModalProps {
  open: boolean;
  settings: TildeSettings;
  /** Live tab bar mode of the current window (may differ from stored default after shortcut toggles). */
  currentTabBarMode?: TabBarMode;
  /** Live pane-header auto-hide state of the current window (may differ after ⇧⌘H). */
  currentPaneHeaderAutoHide?: boolean;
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
  /** Saved browser profiles (Personal + isolated custom profiles). */
  profiles?: ProfileSummary[];
  /** Currently active profile ID for this window, if known. */
  activeProfileId?: string | null;
  onCreateProfile?: (input: CreateProfileInput) => Promise<ProfileSummary | void> | void;
  onUpdateProfile?: (
    profileId: string,
    patch: UpdateProfileInput,
  ) => Promise<ProfileSummary | void> | void;
  onDeleteProfile?: (profileId: string) => Promise<boolean | void> | void;
  onOpenProfileWindow?: (profileId: string) => Promise<void> | void;
  /** Application auto-update status snapshot shown in About. */
  updateStatus?: UpdateStatusSnapshot | null;
  onCheckForUpdates?: () => Promise<UpdateStatusSnapshot | void> | void;
  onQuitAndInstallUpdate?: () => Promise<boolean | void> | void;
  onCancelUpdateDownload?: () => Promise<boolean | void> | void;
  /** Saved passwords for the active profile (metadata only; secrets fetched on demand). */
  passwords?: PasswordEntrySummary[];
  /** Origins excluded from password save prompts for the active profile. */
  neverSavePasswordOrigins?: NeverSaveOriginEntry[];
  /** Optional display name of the active profile for the Passwords vault header. */
  activeProfileName?: string | null;
  onSavePassword?: (input: SavePasswordInput) => Promise<PasswordEntrySummary | void> | void;
  onUpdatePassword?: (
    id: string,
    patch: UpdatePasswordInput,
  ) => Promise<PasswordEntrySummary | null | void> | void;
  onDeletePassword?: (id: string) => Promise<boolean | void> | void;
  onRevealPassword?: (id: string) => Promise<PasswordRevealResult | void> | void;
  onCopyPassword?: (id: string) => Promise<PasswordCopyResult | void> | void;
  onGeneratePassword?: (
    options?: GeneratePasswordOptions,
  ) => Promise<GeneratedPasswordResult | void> | void;
  onRemoveNeverSavePasswordOrigin?: (origin: string) => Promise<boolean | void> | void;
  onImportPasswordsCsv?: () => Promise<PasswordImportResult | void> | void;
  onExportPasswordsCsv?: () => Promise<PasswordExportResult | void> | void;
  /** Supported on-device translation languages for the Preferred Language selector. */
  translationLanguages?: TranslationLanguageOption[];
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
  { id: 'profiles', label: 'Profiles', title: 'Profiles', Icon: UsersIcon },
  { id: 'appearance', label: 'Appearance', title: 'Appearance', Icon: LayersIcon },
  { id: 'privacy', label: 'Privacy & Data', title: 'Privacy & Data', Icon: LockIcon },
  { id: 'passwords', label: 'Passwords', title: 'Passwords', Icon: KeyRoundIcon },
  { id: 'permissions', label: 'Site Permissions', title: 'Site Permissions', Icon: GlobeIcon },
  { id: 'performance', label: 'Performance', title: 'Performance', Icon: BoltGaugeIcon },
  { id: 'shortcuts', label: 'Shortcuts', title: 'Shortcuts', Icon: CommandIcon },
  { id: 'about', label: 'About', title: 'About Tilde', Icon: InfoIcon },
];

interface ProfileIconOption {
  id: ProfileAvatarIcon;
  label: string;
  Icon: ComponentType<IconProps>;
}

const PROFILE_ICON_OPTIONS: ReadonlyArray<ProfileIconOption> = [
  { id: 'user', label: 'Personal', Icon: CircleUserIcon },
  { id: 'briefcase', label: 'Work', Icon: BriefcaseIcon },
  { id: 'code', label: 'Code', Icon: Code2Icon },
  { id: 'book', label: 'Reading', Icon: BookOpenIcon },
  { id: 'globe', label: 'Web', Icon: GlobeIcon },
  { id: 'sparkles', label: 'Creative', Icon: SparklesIcon },
];

function renderProfileAvatarIcon(icon: ProfileAvatarIcon, size = 16): ReactNode {
  const match = PROFILE_ICON_OPTIONS.find((option) => option.id === icon) ?? PROFILE_ICON_OPTIONS[0];
  const AvatarIcon = match.Icon;
  return <AvatarIcon size={size} />;
}

function formatWindowCount(count: number): string {
  if (count <= 0) {
    return 'No open windows';
  }
  return `${count} ${count === 1 ? 'window' : 'windows'}`;
}

function formatTabCount(count: number): string {
  const safe = Math.max(0, count);
  return `${safe} ${safe === 1 ? 'tab' : 'tabs'}`;
}

function formatUpdateCheckedAt(checkedAt: number | null | undefined): string | null {
  if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt)) {
    return null;
  }
  const diffMs = Date.now() - checkedAt;
  if (diffMs < 60_000) {
    return 'Last checked just now';
  }
  const date = new Date(checkedAt);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    const timeStr = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return `Last checked today at ${timeStr}`;
  }
  const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `Last checked ${dateStr}`;
}

function formatVersionTag(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) {
    return null;
  }
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

function formatDownloadSpeed(bytesPerSecond: number | null | undefined): string | null {
  if (
    typeof bytesPerSecond !== 'number' ||
    !Number.isFinite(bytesPerSecond) ||
    bytesPerSecond <= 0
  ) {
    return null;
  }
  return `${formatBytes(bytesPerSecond)}/s`;
}

function formatEtaRemaining(etaSeconds: number | null | undefined): string | null {
  if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return null;
  }
  if (etaSeconds < 1) {
    return '< 1s remaining';
  }
  const rounded = Math.round(etaSeconds);
  if (rounded < 60) {
    return `~${rounded}s remaining`;
  }
  if (rounded < 3600) {
    const mins = Math.floor(rounded / 60);
    const secs = rounded % 60;
    return secs > 0 ? `~${mins}m ${secs}s remaining` : `~${mins}m remaining`;
  }
  const hrs = Math.floor(rounded / 3600);
  const mins = Math.round((rounded % 3600) / 60);
  return mins > 0 ? `~${hrs}h ${mins}m remaining` : `~${hrs}h remaining`;
}

function formatElapsedDuration(elapsedSeconds: number): string {
  const safe = Math.max(0, Math.floor(elapsedSeconds));
  if (safe < 60) {
    return `${safe}s elapsed`;
  }
  if (safe < 3600) {
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return secs > 0 ? `${mins}m ${secs}s elapsed` : `${mins}m elapsed`;
  }
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  return mins > 0 ? `${hrs}h ${mins}m elapsed` : `${hrs}h elapsed`;
}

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
      { id: 'tab-jump', action: 'Jump to tab 1–8, or last tab', keys: ['⌘1–⌘8', '⌘9'] },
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
      { id: 'tile-focus', action: 'Focus pane in direction', keys: ['⌥⌘ Arrows'] },
      { id: 'tile-swap', action: 'Swap pane with neighbor', keys: ['⇧⌥⌘ Arrows'] },
      { id: 'tile-split', action: 'Split pane right or down', keys: ['⌘D', '⇧⌘D'] },
      { id: 'tile-float-drag', action: 'Detach pane as floating window', note: 'Hold Option while dragging a pane header', keys: ['⌥ Drag'], isGesture: true },
      { id: 'tile-swap-drag', action: 'Swap panes on drop', note: 'Hold Shift while dragging a pane header', keys: ['⇧ Drag'], isGesture: true },
    ],
  },
  {
    id: 'gestures',
    title: 'Trackpad Gestures',
    items: [
      { id: 'gesture-back', action: 'Navigate back', keys: ['2-finger swipe right'], isGesture: true },
      { id: 'gesture-forward', action: 'Navigate forward', keys: ['2-finger swipe left'], isGesture: true },
      { id: 'gesture-pinch', action: 'Smart zoom', keys: ['2-finger pinch'], isGesture: true },
      { id: 'gesture-scroll', action: 'Scroll pane', keys: ['2-finger scroll'], isGesture: true },
    ],
  },
];

const ZOOM_MIN_PCT = 75;
const ZOOM_MAX_PCT = 150;
const ZOOM_PRESET_PERCENTS: ReadonlyArray<number> = [75, 85, 90, 100, 110, 115, 125, 150];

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

function normalizePasswordOriginInput(raw: string): { origin: string | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { origin: null, error: 'Enter a website address (for example, github.com).' };
  }
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { origin: null, error: 'Website must use http:// or https://.' };
    }
    if (!parsed.hostname) {
      return { origin: null, error: 'Enter a valid website hostname.' };
    }
    return { origin: parsed.origin };
  } catch {
    return { origin: null, error: 'Enter a valid website address.' };
  }
}

export function SettingsModal({
  open,
  settings,
  currentTabBarMode,
  currentPaneHeaderAutoHide,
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
  profiles = [],
  activeProfileId = null,
  onCreateProfile,
  onUpdateProfile,
  onDeleteProfile,
  onOpenProfileWindow,
  updateStatus = null,
  onCheckForUpdates,
  onQuitAndInstallUpdate,
  onCancelUpdateDownload,
  passwords = [],
  neverSavePasswordOrigins = [],
  activeProfileName = null,
  onSavePassword,
  onUpdatePassword,
  onDeletePassword,
  onRevealPassword,
  onCopyPassword,
  onGeneratePassword,
  onRemoveNeverSavePasswordOrigin,
  onImportPasswordsCsv,
  onExportPasswordsCsv,
  translationLanguages = [],
}: SettingsModalProps) {
  const [internalSection, setInternalSection] = useState<SettingsSectionId>(initialSection);
  const [customUrlDraft, setCustomUrlDraft] = useState(settings.customSearchUrl);
  const [customUrlSaved, setCustomUrlSaved] = useState(false);
  const [newPaneUrlDraft, setNewPaneUrlDraft] = useState(settings.newPaneUrl);
  const [newPaneUrlSaved, setNewPaneUrlSaved] = useState(false);
  const [pickingDir, setPickingDir] = useState(false);

  // Privacy & Data quick action states
  const [confirmingClearSite, setConfirmingClearSite] = useState(false);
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

  // Profiles management states
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [editProfileName, setEditProfileName] = useState('');
  const [editProfileIcon, setEditProfileIcon] = useState<ProfileAvatarIcon>('user');
  const [editProfileError, setEditProfileError] = useState<string | null>(null);
  const [savingProfileId, setSavingProfileId] = useState<string | null>(null);
  const [deletingProfileId, setDeletingProfileId] = useState<string | null>(null);
  const [deletingProfileBusy, setDeletingProfileBusy] = useState(false);
  const [openingProfileId, setOpeningProfileId] = useState<string | null>(null);
  const [profileActionError, setProfileActionError] = useState<string | null>(null);
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileIcon, setNewProfileIcon] = useState<ProfileAvatarIcon>('briefcase');
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [createProfileError, setCreateProfileError] = useState<string | null>(null);
  const [createProfileNote, setCreateProfileNote] = useState<string | null>(null);

  // Software Updates action states
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [restartingForUpdate, setRestartingForUpdate] = useState(false);
  const [cancellingUpdate, setCancellingUpdate] = useState(false);
  const [updateTickMs, setUpdateTickMs] = useState<number>(() => Date.now());

  // Password Manager states
  const [passwordQuery, setPasswordQuery] = useState('');
  const [showAddPasswordForm, setShowAddPasswordForm] = useState(false);
  const [addPasswordOrigin, setAddPasswordOrigin] = useState('');
  const [addPasswordUsername, setAddPasswordUsername] = useState('');
  const [addPasswordValue, setAddPasswordValue] = useState('');
  const [addPasswordVisible, setAddPasswordVisible] = useState(false);
  const [addingPassword, setAddingPassword] = useState(false);
  const [addPasswordError, setAddPasswordError] = useState<string | null>(null);
  const [editingPasswordId, setEditingPasswordId] = useState<string | null>(null);
  const [editPasswordOrigin, setEditPasswordOrigin] = useState('');
  const [editPasswordUsername, setEditPasswordUsername] = useState('');
  const [editPasswordValue, setEditPasswordValue] = useState('');
  const [editPasswordVisible, setEditPasswordVisible] = useState(false);
  const [savingPasswordId, setSavingPasswordId] = useState<string | null>(null);
  const [editPasswordError, setEditPasswordError] = useState<string | null>(null);
  const [deletingPasswordId, setDeletingPasswordId] = useState<string | null>(null);
  const [deletingPasswordBusy, setDeletingPasswordBusy] = useState(false);
  const [revealedPasswords, setRevealedPasswords] = useState<Record<string, string>>({});
  const [revealingPasswordId, setRevealingPasswordId] = useState<string | null>(null);
  const [copyingPasswordId, setCopyingPasswordId] = useState<string | null>(null);
  const [copiedFeedbackKey, setCopiedFeedbackKey] = useState<string | null>(null);
  const [passwordActionError, setPasswordActionError] = useState<string | null>(null);
  const [passwordTransferBusy, setPasswordTransferBusy] = useState<'import' | 'export' | null>(null);
  const [passwordTransferFeedback, setPasswordTransferFeedback] = useState<{
    tone: 'positive' | 'error' | 'neutral';
    text: string;
  } | null>(null);
  const [removingNeverSaveOrigin, setRemovingNeverSaveOrigin] = useState<string | null>(null);

  const titleId = useId();
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const wasOpenRef = useRef(false);
  const updateFallbackStartedAtRef = useRef<number | null>(null);
  const copiedFeedbackTimerRef = useRef<number | null>(null);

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
      setConfirmingClearSite(false);
      setConfirmingReset(false);
      setConfirmingClearPerms(false);
      setClearedSiteNote(null);
      setResetDone(false);
      setSleepDone(false);
      setHostError(null);
      setEditingProfileId(null);
      setEditProfileError(null);
      setDeletingProfileId(null);
      setProfileActionError(null);
      setNewProfileName('');
      setNewProfileIcon('briefcase');
      setCreateProfileError(null);
      setCreateProfileNote(null);
      setCheckingUpdate(false);
      setRestartingForUpdate(false);
      setCancellingUpdate(false);
      setShowAddPasswordForm(false);
      setAddPasswordOrigin('');
      setAddPasswordUsername('');
      setAddPasswordValue('');
      setAddPasswordVisible(false);
      setAddPasswordError(null);
      setEditingPasswordId(null);
      setEditPasswordError(null);
      setDeletingPasswordId(null);
      setRevealedPasswords({});
      setPasswordActionError(null);
      setPasswordTransferFeedback(null);
    }
    if (!open && wasOpenRef.current) {
      setRevealedPasswords({});
    }
    wasOpenRef.current = open;
  }, [open, initialSection, activeSection]);

  useEffect(() => {
    if (currentSection !== 'passwords') {
      setRevealedPasswords({});
    }
  }, [currentSection]);

  useEffect(() => {
    return () => {
      if (copiedFeedbackTimerRef.current !== null) {
        window.clearTimeout(copiedFeedbackTimerRef.current);
      }
    };
  }, []);

  const flashCopiedFeedback = (key: string): void => {
    setCopiedFeedbackKey(key);
    if (copiedFeedbackTimerRef.current !== null) {
      window.clearTimeout(copiedFeedbackTimerRef.current);
    }
    copiedFeedbackTimerRef.current = window.setTimeout(() => {
      setCopiedFeedbackKey(null);
      copiedFeedbackTimerRef.current = null;
    }, 1800);
  };

  const resolvedActiveProfileName = useMemo(() => {
    const match = profiles.find((profile) => profile.id === activeProfileId);
    return match?.name?.trim() || activeProfileName?.trim() || 'Personal';
  }, [profiles, activeProfileId, activeProfileName]);

  const filteredPasswords = useMemo(() => {
    const needle = passwordQuery.trim().toLowerCase();
    const sorted = [...passwords].sort((a, b) => {
      const hostCmp = a.hostname.localeCompare(b.hostname);
      if (hostCmp !== 0) return hostCmp;
      return a.username.localeCompare(b.username);
    });
    if (!needle) {
      return sorted;
    }
    return sorted.filter(
      (entry) =>
        entry.hostname.toLowerCase().includes(needle) ||
        entry.origin.toLowerCase().includes(needle) ||
        entry.username.toLowerCase().includes(needle) ||
        (entry.displayName?.toLowerCase().includes(needle) ?? false),
    );
  }, [passwords, passwordQuery]);

  const handleAddPasswordSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!onSavePassword || addingPassword) {
      return;
    }
    const normalized = normalizePasswordOriginInput(addPasswordOrigin);
    if (!normalized.origin) {
      setAddPasswordError(normalized.error ?? 'Enter a valid website address.');
      return;
    }
    if (!addPasswordValue) {
      setAddPasswordError('Enter a password to save.');
      return;
    }
    setAddingPassword(true);
    setAddPasswordError(null);
    setPasswordActionError(null);
    try {
      await onSavePassword({
        origin: normalized.origin,
        username: addPasswordUsername.trim(),
        password: addPasswordValue,
      });
      setAddPasswordOrigin('');
      setAddPasswordUsername('');
      setAddPasswordValue('');
      setAddPasswordVisible(false);
      setShowAddPasswordForm(false);
    } catch (error) {
      setAddPasswordError(error instanceof Error ? error.message : 'Could not save password.');
    } finally {
      setAddingPassword(false);
    }
  };

  const handleStartEditPassword = (entry: PasswordEntrySummary): void => {
    setShowAddPasswordForm(false);
    setDeletingPasswordId(null);
    setPasswordActionError(null);
    setEditingPasswordId(entry.id);
    setEditPasswordOrigin(entry.origin);
    setEditPasswordUsername(entry.username);
    setEditPasswordValue('');
    setEditPasswordVisible(false);
    setEditPasswordError(null);
  };

  const handleSaveEditPassword = async (
    event: FormEvent<HTMLFormElement>,
    entry: PasswordEntrySummary,
  ): Promise<void> => {
    event.preventDefault();
    if (!onUpdatePassword || savingPasswordId !== null) {
      return;
    }
    const normalized = normalizePasswordOriginInput(editPasswordOrigin);
    if (!normalized.origin) {
      setEditPasswordError(normalized.error ?? 'Enter a valid website address.');
      return;
    }
    setSavingPasswordId(entry.id);
    setEditPasswordError(null);
    setPasswordActionError(null);
    try {
      const patch: UpdatePasswordInput = {
        origin: normalized.origin,
        username: editPasswordUsername.trim(),
      };
      if (editPasswordValue) {
        patch.password = editPasswordValue;
      }
      await onUpdatePassword(entry.id, patch);
      setEditingPasswordId(null);
      setEditPasswordValue('');
      setEditPasswordVisible(false);
      setRevealedPasswords((prev) => {
        if (!(entry.id in prev)) return prev;
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
    } catch (error) {
      setEditPasswordError(error instanceof Error ? error.message : 'Could not update password.');
    } finally {
      setSavingPasswordId(null);
    }
  };

  const handleConfirmDeletePassword = async (entry: PasswordEntrySummary): Promise<void> => {
    if (!onDeletePassword || deletingPasswordBusy) {
      return;
    }
    setDeletingPasswordBusy(true);
    setPasswordActionError(null);
    try {
      await onDeletePassword(entry.id);
      setDeletingPasswordId(null);
      setRevealedPasswords((prev) => {
        if (!(entry.id in prev)) return prev;
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
    } catch (error) {
      setPasswordActionError(error instanceof Error ? error.message : 'Could not delete password.');
    } finally {
      setDeletingPasswordBusy(false);
    }
  };

  const handleCopyUsername = async (entry: PasswordEntrySummary): Promise<void> => {
    if (!entry.username) {
      return;
    }
    setPasswordActionError(null);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(entry.username);
      }
      flashCopiedFeedback(`user:${entry.id}`);
    } catch (error) {
      setPasswordActionError(error instanceof Error ? error.message : 'Could not copy username.');
    }
  };

  const handleCopyPassword = async (entry: PasswordEntrySummary): Promise<void> => {
    if (!onCopyPassword || copyingPasswordId !== null) {
      return;
    }
    setCopyingPasswordId(entry.id);
    setPasswordActionError(null);
    try {
      const result = await onCopyPassword(entry.id);
      if (result && !result.ok) {
        if (!result.cancelled) {
          setPasswordActionError(result.error || 'Could not copy password.');
        }
        return;
      }
      flashCopiedFeedback(`pass:${entry.id}`);
    } catch (error) {
      setPasswordActionError(error instanceof Error ? error.message : 'Could not copy password.');
    } finally {
      setCopyingPasswordId(null);
    }
  };

  const handleToggleRevealPassword = async (entry: PasswordEntrySummary): Promise<void> => {
    if (entry.id in revealedPasswords) {
      setRevealedPasswords((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      return;
    }
    if (!onRevealPassword || revealingPasswordId !== null) {
      return;
    }
    setRevealingPasswordId(entry.id);
    setPasswordActionError(null);
    try {
      const result = await onRevealPassword(entry.id);
      if (result && result.ok && typeof result.password === 'string') {
        setRevealedPasswords((prev) => ({ ...prev, [entry.id]: result.password! }));
      } else if (result && !result.ok && !result.cancelled) {
        setPasswordActionError(result.error || 'Could not reveal password.');
      }
    } catch (error) {
      setPasswordActionError(error instanceof Error ? error.message : 'Could not reveal password.');
    } finally {
      setRevealingPasswordId(null);
    }
  };

  const handleGenerateIntoDraft = async (target: 'add' | 'edit'): Promise<void> => {
    if (!onGeneratePassword) {
      return;
    }
    try {
      const result = await onGeneratePassword();
      if (result?.password) {
        if (target === 'add') {
          setAddPasswordValue(result.password);
          setAddPasswordVisible(true);
          setAddPasswordError(null);
        } else {
          setEditPasswordValue(result.password);
          setEditPasswordVisible(true);
          setEditPasswordError(null);
        }
      }
    } catch (error) {
      setPasswordActionError(
        error instanceof Error ? error.message : 'Could not generate a password.',
      );
    }
  };

  const handleImportPasswordsCsv = async (): Promise<void> => {
    if (!onImportPasswordsCsv || passwordTransferBusy !== null) {
      return;
    }
    setPasswordTransferBusy('import');
    setPasswordTransferFeedback(null);
    setPasswordActionError(null);
    try {
      const result = await onImportPasswordsCsv();
      if (!result || result.cancelled) {
        return;
      }
      if (!result.ok) {
        setPasswordTransferFeedback({
          tone: 'error',
          text: result.error || 'Could not import passwords from CSV.',
        });
        return;
      }
      const parts: string[] = [];
      if (result.importedCount > 0) {
        parts.push(`Imported ${result.importedCount}`);
      }
      if (result.updatedCount > 0) {
        parts.push(`updated ${result.updatedCount}`);
      }
      if (result.skippedCount > 0) {
        parts.push(`skipped ${result.skippedCount}`);
      }
      setPasswordTransferFeedback({
        tone: 'positive',
        text: parts.length > 0 ? `${parts.join(', ')} from CSV.` : 'No new passwords found in CSV.',
      });
    } catch (error) {
      setPasswordTransferFeedback({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not import passwords from CSV.',
      });
    } finally {
      setPasswordTransferBusy(null);
    }
  };

  const handleExportPasswordsCsv = async (): Promise<void> => {
    if (!onExportPasswordsCsv || passwordTransferBusy !== null) {
      return;
    }
    setPasswordTransferBusy('export');
    setPasswordTransferFeedback(null);
    setPasswordActionError(null);
    try {
      const result = await onExportPasswordsCsv();
      if (!result || result.cancelled) {
        return;
      }
      if (!result.ok) {
        setPasswordTransferFeedback({
          tone: 'error',
          text: result.error || 'Could not export passwords to CSV.',
        });
        return;
      }
      const count = result.exportedCount;
      setPasswordTransferFeedback({
        tone: 'positive',
        text: `Exported ${count} ${count === 1 ? 'password' : 'passwords'} to CSV.`,
      });
    } catch (error) {
      setPasswordTransferFeedback({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not export passwords to CSV.',
      });
    } finally {
      setPasswordTransferBusy(null);
    }
  };

  const handleRemoveNeverSaveOrigin = async (origin: string): Promise<void> => {
    if (!onRemoveNeverSavePasswordOrigin || removingNeverSaveOrigin !== null) {
      return;
    }
    setRemovingNeverSaveOrigin(origin);
    setPasswordActionError(null);
    try {
      await onRemoveNeverSavePasswordOrigin(origin);
    } catch (error) {
      setPasswordActionError(
        error instanceof Error ? error.message : 'Could not remove site from Never Saved list.',
      );
    } finally {
      setRemovingNeverSaveOrigin(null);
    }
  };

  const updateSupported = Boolean(updateStatus?.supported) && updateStatus?.state !== 'disabled';
  const rawUpdateState: UpdateStateKind = !updateSupported
    ? 'disabled'
    : updateStatus?.state ?? 'idle';
  const updateEffectiveState: UpdateStateKind =
    checkingUpdate &&
    (rawUpdateState === 'idle' || rawUpdateState === 'up-to-date' || rawUpdateState === 'error')
      ? 'checking'
      : rawUpdateState;
  const isUpdateTransferActive =
    updateEffectiveState === 'available' || updateEffectiveState === 'verifying';
  const updateProgressStartedAt = updateStatus?.downloadProgress?.startedAt;

  useEffect(() => {
    if (!isUpdateTransferActive) {
      updateFallbackStartedAtRef.current = null;
      setCancellingUpdate(false);
      return;
    }
    if (updateFallbackStartedAtRef.current === null) {
      updateFallbackStartedAtRef.current =
        typeof updateProgressStartedAt === 'number' && Number.isFinite(updateProgressStartedAt)
          ? updateProgressStartedAt
          : Date.now();
    }
    if (!open) {
      return;
    }
    setUpdateTickMs(Date.now());
    const timer = window.setInterval(() => {
      setUpdateTickMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, isUpdateTransferActive, updateProgressStartedAt]);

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
        if (editingProfileId !== null) {
          setEditingProfileId(null);
          setEditProfileError(null);
          return;
        }
        if (deletingProfileId !== null) {
          setDeletingProfileId(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, onClose, editingProfileId, deletingProfileId]);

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
  const zoomOptions = useMemo(() => {
    const values = ZOOM_PRESET_PERCENTS.includes(zoomPercent)
      ? [...ZOOM_PRESET_PERCENTS]
      : [...ZOOM_PRESET_PERCENTS, zoomPercent].sort((a, b) => a - b);
    return values.map((pct) => ({
      value: String(pct),
      label: `${pct}%`,
    }));
  }, [zoomPercent]);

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
      const decisionLabel = entry.decision === 'deny' ? 'block' : entry.decision;
      return (
        entry.origin.toLowerCase().includes(query) ||
        kindLabel.includes(query) ||
        entry.permission.toLowerCase().includes(query) ||
        entry.decision.toLowerCase().includes(query) ||
        decisionLabel.includes(query)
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

  const shortcutColumns = useMemo(() => {
    const left: ShortcutGroup[] = [];
    const right: ShortcutGroup[] = [];
    let leftWeight = 0;
    let rightWeight = 0;
    for (const group of filteredShortcutGroups) {
      const weight = group.items.length + 1;
      if (leftWeight <= rightWeight) {
        left.push(group);
        leftWeight += weight;
      } else {
        right.push(group);
        rightWeight += weight;
      }
    }
    return [left, right] as const;
  }, [filteredShortcutGroups]);

  const orderedProfiles = useMemo(() => {
    return [...profiles].sort((a, b) => {
      if (a.isDefault !== b.isDefault) {
        return a.isDefault ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
  }, [profiles]);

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
      setConfirmingClearSite(false);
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
    if (entry.decision === decision) {
      return;
    }
    const task = onSetSitePermission
      ? onSetSitePermission(entry.origin, entry.permission, decision)
      : decision === 'ask'
        ? onRevokeSitePermission?.(entry.origin, entry.permission)
        : undefined;
    if (task) {
      void Promise.resolve(task).catch((error) => {
        console.error('[tilde] update site permission failed', error);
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

  const preferredTranslationLanguage = normalizePreferredLanguageTag(
    settings.translationPreferredLanguage,
    DEFAULT_TRANSLATION_LANGUAGE,
  );
  const defaultTranslationMode: TranslationDisplayMode =
    settings.translationDefaultMode === 'bilingual' ? 'bilingual' : 'replace';
  const neverTranslateSites = settings.translationNeverTranslateSites ?? [];
  const neverTranslateLanguages = settings.translationNeverTranslateLanguages ?? [];

  const translationLanguageOptions = useMemo(
    () => mergeTranslationLanguages(translationLanguages, [preferredTranslationLanguage]),
    [translationLanguages, preferredTranslationLanguage],
  );

  const handleRemoveNeverTranslateSite = (siteToRemove: string): void => {
    handlePatch({
      translationNeverTranslateSites: neverTranslateSites.filter((site) => site !== siteToRemove),
    });
  };

  const handleRemoveNeverTranslateLanguage = (codeToRemove: string): void => {
    handlePatch({
      translationNeverTranslateLanguages: neverTranslateLanguages.filter(
        (code) => code !== codeToRemove,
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

  const handleStartEditProfile = (profile: ProfileSummary): void => {
    setDeletingProfileId(null);
    setProfileActionError(null);
    setEditingProfileId(profile.id);
    setEditProfileName(profile.name);
    setEditProfileIcon(profile.icon);
    setEditProfileError(null);
  };

  const handleCancelEditProfile = (): void => {
    setEditingProfileId(null);
    setEditProfileError(null);
  };

  const handleSaveEditProfile = async (
    event: FormEvent<HTMLFormElement>,
    profile: ProfileSummary,
  ): Promise<void> => {
    event.preventDefault();
    if (!onUpdateProfile || savingProfileId !== null) {
      return;
    }
    const trimmed = editProfileName.trim();
    if (!trimmed) {
      setEditProfileError('Enter a profile name.');
      return;
    }
    const duplicate = profiles.some(
      (entry) => entry.id !== profile.id && entry.name.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      setEditProfileError(`A profile named “${trimmed}” already exists.`);
      return;
    }
    if (trimmed === profile.name && editProfileIcon === profile.icon) {
      setEditingProfileId(null);
      setEditProfileError(null);
      return;
    }
    setSavingProfileId(profile.id);
    setEditProfileError(null);
    try {
      await onUpdateProfile(profile.id, { name: trimmed, icon: editProfileIcon });
      setEditingProfileId(null);
    } catch (error) {
      setEditProfileError(
        error instanceof Error ? error.message : 'Could not update profile.',
      );
    } finally {
      setSavingProfileId(null);
    }
  };

  const handleOpenProfile = async (profileId: string): Promise<void> => {
    if (!onOpenProfileWindow || openingProfileId !== null) {
      return;
    }
    setOpeningProfileId(profileId);
    setProfileActionError(null);
    try {
      await onOpenProfileWindow(profileId);
    } catch (error) {
      setProfileActionError(
        error instanceof Error ? error.message : 'Could not open profile window.',
      );
    } finally {
      setOpeningProfileId(null);
    }
  };

  const handleConfirmDeleteProfile = async (profile: ProfileSummary): Promise<void> => {
    if (profile.isDefault || !onDeleteProfile || deletingProfileBusy) {
      return;
    }
    setDeletingProfileBusy(true);
    setProfileActionError(null);
    try {
      await onDeleteProfile(profile.id);
      setDeletingProfileId(null);
      if (editingProfileId === profile.id) {
        setEditingProfileId(null);
      }
    } catch (error) {
      setProfileActionError(
        error instanceof Error ? error.message : 'Could not delete profile.',
      );
    } finally {
      setDeletingProfileBusy(false);
    }
  };

  const handleCreateProfileSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!onCreateProfile || creatingProfile) {
      return;
    }
    const trimmed = newProfileName.trim();
    if (!trimmed) {
      setCreateProfileError('Enter a profile name.');
      return;
    }
    const duplicate = profiles.some(
      (entry) => entry.name.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      setCreateProfileError(`A profile named “${trimmed}” already exists.`);
      return;
    }
    setCreatingProfile(true);
    setCreateProfileError(null);
    setCreateProfileNote(null);
    try {
      await onCreateProfile({
        name: trimmed,
        icon: newProfileIcon,
        openWindow: true,
      });
      setNewProfileName('');
      setNewProfileIcon('briefcase');
      setCreateProfileNote(`Created “${trimmed}” and opened a window.`);
    } catch (error) {
      setCreateProfileError(
        error instanceof Error ? error.message : 'Could not create profile.',
      );
    } finally {
      setCreatingProfile(false);
    }
  };

  const handleCheckForUpdates = async (): Promise<void> => {
    if (!onCheckForUpdates || checkingUpdate) {
      return;
    }
    setCheckingUpdate(true);
    try {
      await onCheckForUpdates();
    } catch (error) {
      console.error('[tilde] check for updates failed', error);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleQuitAndInstallUpdate = async (): Promise<void> => {
    if (!onQuitAndInstallUpdate || restartingForUpdate) {
      return;
    }
    setRestartingForUpdate(true);
    try {
      const installed = await onQuitAndInstallUpdate();
      if (installed === false) {
        setRestartingForUpdate(false);
      }
    } catch (error) {
      console.error('[tilde] quit and install update failed', error);
      setRestartingForUpdate(false);
    } finally {
      setRestartingForUpdate(false);
    }
  };

  const handleCancelUpdateDownload = async (): Promise<void> => {
    if (!onCancelUpdateDownload || cancellingUpdate) {
      return;
    }
    setCancellingUpdate(true);
    try {
      await onCancelUpdateDownload();
    } catch (error) {
      console.error('[tilde] cancel update download failed', error);
    } finally {
      setCancellingUpdate(false);
    }
  };

  const handleIconPickerKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    value: ProfileAvatarIcon,
    onChange: (next: ProfileAvatarIcon) => void,
    disabled: boolean,
  ): void => {
    if (disabled) {
      return;
    }
    if (
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowLeft' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const currentIndex = PROFILE_ICON_OPTIONS.findIndex((option) => option.id === value);
    let nextIndex = currentIndex < 0 ? 0 : currentIndex;
    if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = PROFILE_ICON_OPTIONS.length - 1;
    } else if (event.key === 'ArrowRight') {
      nextIndex = (nextIndex + 1) % PROFILE_ICON_OPTIONS.length;
    } else {
      nextIndex = (nextIndex - 1 + PROFILE_ICON_OPTIONS.length) % PROFILE_ICON_OPTIONS.length;
    }
    const nextOption = PROFILE_ICON_OPTIONS[nextIndex];
    if (nextOption) {
      onChange(nextOption.id);
      const target = event.currentTarget.querySelector<HTMLButtonElement>(
        `[data-profile-icon="${nextOption.id}"]`,
      );
      target?.focus();
    }
  };

  const renderProfileIconPicker = (
    value: ProfileAvatarIcon,
    onChange: (next: ProfileAvatarIcon) => void,
    ariaLabel: string,
    disabled = false,
  ) => (
    <div
      className="tilde-settings-icon-picker"
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={(event) => handleIconPickerKeyDown(event, value, onChange, disabled)}
    >
      {PROFILE_ICON_OPTIONS.map((option) => {
        const selected = option.id === value;
        const OptionIcon = option.Icon;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            title={option.label}
            data-profile-icon={option.id}
            data-selected={selected ? 'true' : undefined}
            tabIndex={selected ? 0 : -1}
            disabled={disabled}
            className={`tilde-settings-icon-option${selected ? ' is-selected' : ''}`}
            onClick={() => {
              if (!disabled) {
                onChange(option.id);
              }
            }}
          >
            <OptionIcon size={16} />
          </button>
        );
      })}
    </div>
  );

  const renderProfilesSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Saved Profiles</h3>
        {orderedProfiles.length === 0 ? (
          <div className="tilde-settings-empty">No profiles available.</div>
        ) : (
          <div className="tilde-settings-card" role="list" aria-label="Saved profiles">
            {orderedProfiles.map((profile) => {
              const isActive = activeProfileId === profile.id;
              const isEditing = editingProfileId === profile.id;
              const isConfirmingDelete = deletingProfileId === profile.id && !profile.isDefault;
              const isSaving = savingProfileId === profile.id;
              const isOpening = openingProfileId === profile.id;

              return (
                <div key={profile.id} className="tilde-settings-profile-item" role="listitem">
                  {isEditing ? (
                    <form
                      className="tilde-settings-profile-editor"
                      onSubmit={(event) => void handleSaveEditProfile(event, profile)}
                    >
                      <div className="tilde-settings-profile-editor-fields">
                        <TextField
                          type="text"
                          value={editProfileName}
                          maxLength={48}
                          autoFocus
                          invalid={Boolean(editProfileError)}
                          placeholder="Profile name"
                          aria-label={`Rename ${profile.name}`}
                          disabled={isSaving}
                          onValueChange={(value) => {
                            setEditProfileName(value);
                            if (editProfileError) setEditProfileError(null);
                          }}
                        />
                        {renderProfileIconPicker(
                          editProfileIcon,
                          setEditProfileIcon,
                          `Choose icon for ${profile.name}`,
                          isSaving,
                        )}
                      </div>
                      <div className="tilde-settings-profile-editor-footer">
                        {editProfileError ? (
                          <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                            {editProfileError}
                          </p>
                        ) : (
                          <span className="tilde-settings-helper">
                            Choose a name and icon for this profile.
                          </span>
                        )}
                        <div className="tilde-settings-confirm-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={isSaving}
                            onClick={handleCancelEditProfile}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="submit"
                            variant="default"
                            size="sm"
                            disabled={isSaving || !editProfileName.trim()}
                          >
                            {isSaving ? 'Saving…' : 'Save'}
                          </Button>
                        </div>
                      </div>
                    </form>
                  ) : (
                    <div className="tilde-settings-profile-row">
                      <span
                        className={`tilde-settings-profile-avatar${isActive ? ' is-active' : ''}`}
                        aria-hidden="true"
                      >
                        {renderProfileAvatarIcon(profile.icon, 16)}
                      </span>

                      <div className="tilde-settings-profile-info">
                        <div className="tilde-settings-profile-heading">
                          <span className="tilde-settings-profile-name" title={profile.name}>
                            {profile.name}
                          </span>
                          {profile.isDefault ? (
                            <span className="tilde-settings-profile-tag">Default</span>
                          ) : null}
                          {isActive ? (
                            <span className="tilde-settings-profile-tag tilde-settings-profile-tag--active">
                              Active
                            </span>
                          ) : null}
                        </div>
                        <div className="tilde-settings-profile-meta">
                          <span>{formatWindowCount(profile.openWindowCount)}</span>
                          <span>{formatTabCount(profile.tabCount)}</span>
                        </div>
                      </div>

                      <div className="tilde-settings-profile-actions">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!onOpenProfileWindow || isOpening}
                          onClick={() => void handleOpenProfile(profile.id)}
                        >
                          {isOpening ? 'Opening…' : 'Open Window'}
                        </Button>
                        <Button
                          variant="quiet"
                          size="sm"
                          disabled={!onUpdateProfile || savingProfileId !== null || deletingProfileBusy}
                          onClick={() => handleStartEditProfile(profile)}
                        >
                          Rename
                        </Button>
                        {!profile.isDefault ? (
                          <Button
                            variant="destructive"
                            emphasis="quiet"
                            size="sm"
                            disabled={
                              !onDeleteProfile || deletingProfileBusy || isConfirmingDelete
                            }
                            onClick={() => {
                              setEditingProfileId(null);
                              setEditProfileError(null);
                              setProfileActionError(null);
                              setDeletingProfileId(profile.id);
                            }}
                          >
                            Delete…
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  )}

                  {isConfirmingDelete ? (
                    <div className="tilde-settings-confirm-bar" role="alert">
                      <span>
                        Delete “{profile.name}”? Cookies, logins, history, bookmarks, permissions,
                        and extensions for this profile will be permanently deleted.
                      </span>
                      <div className="tilde-settings-confirm-actions">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={deletingProfileBusy}
                          onClick={() => setDeletingProfileId(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="destructive"
                          emphasis="solid"
                          size="sm"
                          disabled={deletingProfileBusy}
                          onClick={() => void handleConfirmDeleteProfile(profile)}
                        >
                          {deletingProfileBusy ? 'Deleting…' : 'Delete Profile'}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        {profileActionError ? (
          <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
            {profileActionError}
          </p>
        ) : null}
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Create Profile</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--stacked">
            <form
              className="tilde-settings-profile-form"
              onSubmit={(event) => void handleCreateProfileSubmit(event)}
            >
              <div className="tilde-settings-profile-form-row">
                <label className="tilde-settings-row-label" htmlFor="tilde-new-profile-name">
                  Name
                </label>
                <TextField
                  id="tilde-new-profile-name"
                  type="text"
                  value={newProfileName}
                  maxLength={48}
                  invalid={Boolean(createProfileError)}
                  placeholder="Work"
                  disabled={!onCreateProfile || creatingProfile}
                  onValueChange={(value) => {
                    setNewProfileName(value);
                    if (createProfileError) setCreateProfileError(null);
                    if (createProfileNote) setCreateProfileNote(null);
                  }}
                />
              </div>

              <div className="tilde-settings-profile-form-row">
                <span className="tilde-settings-row-label">Icon</span>
                {renderProfileIconPicker(
                  newProfileIcon,
                  (next) => {
                    setNewProfileIcon(next);
                    if (createProfileNote) setCreateProfileNote(null);
                  },
                  'New profile icon',
                  !onCreateProfile || creatingProfile,
                )}
              </div>

              <div className="tilde-settings-profile-form-footer">
                <div className="tilde-settings-profile-form-feedback">
                  {createProfileError ? (
                    <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                      {createProfileError}
                    </p>
                  ) : createProfileNote ? (
                    <p className="tilde-settings-helper tilde-settings-helper--positive">
                      {createProfileNote}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="submit"
                  variant="default"
                  disabled={!onCreateProfile || creatingProfile || !newProfileName.trim()}
                >
                  {creatingProfile ? 'Creating…' : 'Create & Open Window'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      </div>

      <p className="tilde-settings-profiles-note">
        Each profile keeps separate cookies, logins, history, bookmarks, permissions, and
        extensions.
      </p>
    </div>
  );

  const renderGeneralSection = () => (
    <div className="tilde-settings-stack">
      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Search</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <label className="tilde-settings-row-label" htmlFor="tilde-search-engine-select">
              Search engine
            </label>
            <Select
              id="tilde-search-engine-select"
              className="tilde-settings-select"
              value={settings.searchEngine}
              options={SEARCH_ENGINES.map((engine) => ({
                value: engine.id,
                label: engine.label,
              }))}
              onValueChange={(value) => handlePatch({ searchEngine: value as SearchEnginePreset })}
            />
          </div>

          {settings.searchEngine === 'custom' ? (
            <div className="tilde-settings-row tilde-settings-row--stacked">
              <label className="tilde-settings-row-label" htmlFor="tilde-custom-search-url">
                Search URL template
              </label>
              <div className="tilde-settings-field-row">
                <TextField
                  id="tilde-custom-search-url"
                  type="url"
                  monospace
                  invalid={!customUrlValidation.valid}
                  value={customUrlDraft}
                  placeholder="https://example.com/search?q=%s"
                  onValueChange={(value) => {
                    setCustomUrlDraft(value);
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
                <Button
                  variant="default"
                  disabled={!customUrlValidation.valid || !customUrlDirty}
                  onClick={handleSaveCustomSearchUrl}
                >
                  Save
                </Button>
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
            <Switch
              checked={settings.restoreSessionOnStartup}
              aria-label="Restore session on startup"
              onCheckedChange={(checked) =>
                handlePatch({ restoreSessionOnStartup: checked })
              }
            />
          </div>

          <div className="tilde-settings-row tilde-settings-row--stacked">
            <div className="tilde-settings-field-row tilde-settings-field-row--between">
              <label className="tilde-settings-row-label" htmlFor="tilde-new-pane-url">
                New pane URL
              </label>
              <div className="tilde-settings-row-control">
                <TextField
                  id="tilde-new-pane-url"
                  type="text"
                  monospace
                  invalid={!newPaneUrlValidation.valid}
                  value={newPaneUrlDraft}
                  placeholder="about:blank"
                  className="tilde-settings-input-inline"
                  wrapperClassName="tilde-settings-input-inline"
                  onValueChange={(value) => {
                    setNewPaneUrlDraft(value);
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
                  trailing={
                    newPaneUrlDraft && newPaneUrlDraft !== 'about:blank' ? (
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
                        <XIcon size={12} />
                      </button>
                    ) : undefined
                  }
                />
                {newPaneUrlDirty ? (
                  <Button
                    variant="default"
                    disabled={!newPaneUrlValidation.valid}
                    onClick={handleSaveNewPaneUrl}
                  >
                    Save
                  </Button>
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
            <SegmentedControl<BlankLinkTarget>
              value={settings.blankLinkTarget}
              aria-label="Open new-window links in"
              onValueChange={(value) => handlePatch({ blankLinkTarget: value })}
              options={[
                { value: 'split', label: 'Split' },
                { value: 'tab', label: 'Tab' },
              ]}
            />
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Downloads</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--desc">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Download folder</span>
              <span
                className="tilde-settings-row-desc tilde-settings-row-desc--mono"
                title={settings.downloadDir || '~/Downloads'}
              >
                {settings.downloadDir || '~/Downloads'}
              </span>
            </div>
            <Button
              variant="secondary"
              disabled={!onPickDownloadDir || pickingDir}
              onClick={() => void handlePickFolder()}
            >
              {pickingDir ? 'Choosing…' : 'Choose…'}
            </Button>
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Ask where to save each file</span>
            <Switch
              checked={settings.askWhereToSave}
              aria-label="Ask where to save each file"
              onCheckedChange={(checked) => handlePatch({ askWhereToSave: checked })}
            />
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Translation</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <label
              className="tilde-settings-row-label"
              htmlFor="tilde-translation-language-select"
            >
              Preferred language
            </label>
            <Select
              id="tilde-translation-language-select"
              className="tilde-settings-select"
              value={preferredTranslationLanguage}
              options={translationLanguageOptions.map((option) => ({
                value: option.code,
                label: formatLanguageOptionLabel(option),
              }))}
              onValueChange={(value) => handlePatch({ translationPreferredLanguage: value })}
            />
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Default mode</span>
            <SegmentedControl<TranslationDisplayMode>
              value={defaultTranslationMode}
              aria-label="Default translation mode"
              onValueChange={(value) => handlePatch({ translationDefaultMode: value })}
              options={[
                { value: 'replace', label: 'Replace' },
                { value: 'bilingual', label: 'Bilingual' },
              ]}
            />
          </div>

          <div className="tilde-settings-row tilde-settings-row--stacked">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Never translate</span>
              <span className="tilde-settings-row-desc">
                Sites and languages excluded from automatic translation offers.
              </span>
            </div>

            {neverTranslateSites.length === 0 && neverTranslateLanguages.length === 0 ? (
              <p className="tilde-settings-helper">No excluded sites or languages.</p>
            ) : (
              <div className="tilde-settings-translation-lists">
                {neverTranslateSites.length > 0 ? (
                  <div className="tilde-settings-translation-sublist">
                    <span className="tilde-settings-translation-sublabel">Sites</span>
                    <div
                      className="tilde-settings-host-chips"
                      role="list"
                      aria-label="Never-translated sites"
                    >
                      {neverTranslateSites.map((site) => (
                        <span key={site} className="tilde-settings-host-chip" role="listitem">
                          <span>{site}</span>
                          <button
                            type="button"
                            className="tilde-settings-host-chip-remove"
                            aria-label={`Remove ${site} from never-translated sites`}
                            title={`Remove ${site}`}
                            onClick={() => handleRemoveNeverTranslateSite(site)}
                          >
                            <XIcon size={12} />
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {neverTranslateLanguages.length > 0 ? (
                  <div className="tilde-settings-translation-sublist">
                    <span className="tilde-settings-translation-sublabel">Languages</span>
                    <div
                      className="tilde-settings-host-chips"
                      role="list"
                      aria-label="Never-translated languages"
                    >
                      {neverTranslateLanguages.map((code) => {
                        const label = formatLanguageName(code, translationLanguageOptions);
                        return (
                          <span
                            key={code}
                            className="tilde-settings-host-chip tilde-settings-lang-chip"
                            role="listitem"
                          >
                            <span>{label}</span>
                            <button
                              type="button"
                              className="tilde-settings-host-chip-remove"
                              aria-label={`Remove ${label} from never-translated languages`}
                              title={`Remove ${label}`}
                              onClick={() => handleRemoveNeverTranslateLanguage(code)}
                            >
                              <XIcon size={12} />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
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
            <span className="tilde-settings-row-label">Theme</span>
            <SegmentedControl<ThemePreference>
              value={settings.theme ?? 'system'}
              aria-label="Theme"
              onValueChange={(value) => handlePatch({ theme: value })}
              options={[
                { value: 'system', label: 'System' },
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
              ]}
            />
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Tab bar</span>
            <SegmentedControl<TabBarMode>
              value={currentTabBarMode ?? settings.defaultTabBarMode}
              allowReselect
              aria-label="Default tab bar mode"
              onValueChange={(value) => handlePatch({ defaultTabBarMode: value })}
              options={[
                { value: 'top', label: 'Top' },
                { value: 'side', label: 'Side' },
                { value: 'hidden', label: 'Hidden' },
              ]}
            />
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Auto-hide pane titlebars</span>
            <Switch
              checked={currentPaneHeaderAutoHide ?? settings.paneHeaderAutoHide}
              aria-label="Auto-hide pane titlebars"
              onCheckedChange={(checked) => handlePatch({ paneHeaderAutoHide: checked })}
            />
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Display</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row">
            <label className="tilde-settings-row-label" htmlFor="tilde-default-zoom-select">
              Default page zoom
            </label>
            <Select
              id="tilde-default-zoom-select"
              className="tilde-settings-select tilde-settings-zoom-select"
              value={String(zoomPercent)}
              options={zoomOptions}
              onValueChange={(value) => handleSetZoomPercent(Number(value))}
            />
          </div>

          <div className="tilde-settings-row">
            <span className="tilde-settings-row-label">Reduced motion</span>
            <Switch
              checked={settings.reducedMotion}
              aria-label="Reduced motion"
              onCheckedChange={(checked) => handlePatch({ reducedMotion: checked })}
            />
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
          <div className="tilde-settings-row tilde-settings-row--desc">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Current site</span>
              <span className="tilde-settings-row-desc" title={currentSiteOrigin ?? undefined}>
                {clearedSiteNote ??
                  (currentSiteOrigin
                    ? currentSiteLabel || currentSiteOrigin
                    : 'No active website pane')}
              </span>
            </div>
            <Button
              variant="secondary"
              disabled={
                !currentSiteOrigin || !onClearCurrentSiteData || clearingSite || confirmingClearSite
              }
              onClick={() => {
                setClearedSiteNote(null);
                setConfirmingReset(false);
                setConfirmingClearSite(true);
              }}
            >
              {clearingSite ? 'Clearing…' : 'Clear Site Data…'}
            </Button>
          </div>

          {confirmingClearSite && currentSiteOrigin ? (
            <div className="tilde-settings-confirm-bar" role="alert">
              <span>Clear cookies and site data for {currentSiteLabel || currentSiteOrigin}?</span>
              <div className="tilde-settings-confirm-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={clearingSite}
                  onClick={() => setConfirmingClearSite(false)}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  emphasis="solid"
                  size="sm"
                  disabled={clearingSite}
                  onClick={() => void handleClearCurrentSite()}
                >
                  {clearingSite ? 'Clearing…' : 'Clear Site Data'}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="tilde-settings-row">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Reset preferences</span>
              {resetDone ? (
                <span className="tilde-settings-inline-note">Settings restored to defaults.</span>
              ) : null}
            </div>
            <Button
              variant="secondary"
              disabled={!onResetSettings || resetting || confirmingReset}
              onClick={() => {
                setResetDone(false);
                setConfirmingClearSite(false);
                setConfirmingReset(true);
              }}
            >
              Reset to Defaults…
            </Button>
          </div>

          {confirmingReset ? (
            <div className="tilde-settings-confirm-bar" role="alert">
              <span>Reset all preferences to their default values?</span>
              <div className="tilde-settings-confirm-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={resetting}
                  onClick={() => setConfirmingReset(false)}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  emphasis="solid"
                  size="sm"
                  disabled={resetting}
                  onClick={() => void handleConfirmReset()}
                >
                  {resetting ? 'Resetting…' : 'Reset'}
                </Button>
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
        <TextField
          type="search"
          value={permissionQuery}
          placeholder="Filter sites or permissions…"
          aria-label="Search site permissions"
          leading={<SearchIcon size={14} />}
          trailing={
            permissionQuery ? (
              <button
                type="button"
                className="tilde-settings-input-clear"
                aria-label="Clear permission search"
                onClick={() => setPermissionQuery('')}
              >
                <XIcon size={12} />
              </button>
            ) : undefined
          }
          onValueChange={setPermissionQuery}
        />
        <Button
          variant="secondary"
          disabled={
            permissions.length === 0 ||
            !onClearAllPermissions ||
            clearingPerms ||
            confirmingClearPerms
          }
          onClick={() => setConfirmingClearPerms(true)}
        >
          Clear All…
        </Button>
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
            <Button
              variant="secondary"
              size="sm"
              disabled={clearingPerms}
              onClick={() => setConfirmingClearPerms(false)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              emphasis="solid"
              size="sm"
              disabled={clearingPerms}
              onClick={() => void handleConfirmClearAllPermissions()}
            >
              {clearingPerms ? 'Clearing…' : 'Clear All'}
            </Button>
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
            return (
              <div key={key} className="tilde-settings-perm-row" role="listitem">
                <div className="tilde-settings-perm-info">
                  <span className="tilde-settings-perm-origin" title={entry.origin}>
                    {entry.origin}
                  </span>
                  <div className="tilde-settings-perm-meta">
                    <span>{kindLabel}</span>
                  </div>
                </div>

                <div className="tilde-settings-perm-actions">
                  <SegmentedControl<PermissionDecision>
                    value={entry.decision}
                    disabled={!onSetSitePermission && !onRevokeSitePermission}
                    aria-label={`${kindLabel} permission for ${entry.origin}`}
                    onValueChange={(decision) => handlePermissionDecision(entry, decision)}
                    options={[
                      { value: 'allow', label: 'Allow' },
                      { value: 'deny', label: 'Block' },
                      { value: 'ask', label: 'Ask' },
                    ]}
                  />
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
          <div className="tilde-settings-row tilde-settings-row--desc">
            <div className="tilde-settings-row-info">
              <span className="tilde-settings-row-label">Sleep inactive panes</span>
              <span className="tilde-settings-row-desc">Free memory from idle background panes</span>
            </div>
            <Switch
              checked={settings.memorySaverEnabled}
              aria-label="Sleep inactive panes"
              onCheckedChange={(checked) => handlePatch({ memorySaverEnabled: checked })}
            />
          </div>

          <div
            className={`tilde-settings-row${!settings.memorySaverEnabled ? ' is-dimmed' : ''}`}
          >
            <span className="tilde-settings-row-label">Sleep after</span>
            <SegmentedControl
              value={String(settings.memorySaverIdleMinutes)}
              disabled={!settings.memorySaverEnabled}
              aria-label="Memory Saver idle timeout"
              onValueChange={(value) => handlePatch({ memorySaverIdleMinutes: Number(value) })}
              options={IDLE_TIMEOUT_OPTIONS.map((option) => ({
                value: String(option.minutes),
                label: option.label,
              }))}
            />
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
            <Button
              variant="secondary"
              disabled={!onSleepInactivePanesNow || sleepingNow}
              onClick={() => void handleSleepInactiveNow()}
            >
              {sleepingNow ? 'Sleeping…' : 'Sleep Now'}
            </Button>
          </div>
        </div>
      </div>

      <div className="tilde-settings-group">
        <h3 className="tilde-settings-group-title">Never Sleep These Sites</h3>
        <div className="tilde-settings-card">
          <div className="tilde-settings-row tilde-settings-row--stacked">
            <form className="tilde-settings-field-row" onSubmit={handleAddNeverSleepHost}>
              <TextField
                type="text"
                monospace
                invalid={Boolean(hostError)}
                value={hostInput}
                placeholder="meet.google.com"
                aria-label="Add host to never-sleep allowlist"
                onValueChange={(value) => {
                  setHostInput(value);
                  if (hostError) setHostError(null);
                }}
              />
              <Button
                type="submit"
                variant="secondary"
                disabled={!hostInput.trim()}
              >
                Add
              </Button>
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
                      <XIcon size={12} />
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
        <TextField
          type="search"
          value={shortcutQuery}
          placeholder="Filter shortcuts…"
          aria-label="Filter shortcuts and gestures"
          leading={<SearchIcon size={14} />}
          trailing={
            shortcutQuery ? (
              <button
                type="button"
                className="tilde-settings-input-clear"
                aria-label="Clear shortcut filter"
                onClick={() => setShortcutQuery('')}
              >
                <XIcon size={12} />
              </button>
            ) : undefined
          }
          onValueChange={setShortcutQuery}
        />
      </div>

      {filteredShortcutGroups.length === 0 ? (
        <div className="tilde-settings-empty">
          No shortcuts match “{shortcutQuery.trim()}”.
        </div>
      ) : (
        <div
          className={`tilde-settings-shortcuts-grid${
            filteredShortcutGroups.length === 1 ? ' is-single' : ''
          }`}
        >
          {shortcutColumns.map((column, colIdx) =>
            column.length > 0 ? (
              <div key={colIdx} className="tilde-settings-shortcuts-col">
                {column.map((group) => (
                  <div key={group.id} className="tilde-settings-group">
                    <h3 className="tilde-settings-group-title">{group.title}</h3>
                    <div className="tilde-settings-card" role="table" aria-label={group.title}>
                      {group.items.map((item) => (
                        <div key={item.id} className="tilde-settings-shortcut-row" role="row">
                          <span
                            className="tilde-settings-shortcut-action"
                            role="cell"
                            title={item.note}
                          >
                            {item.action}
                          </span>
                          <span
                            className={`tilde-settings-shortcut-keys${
                              item.isGesture ? ' is-gesture' : ''
                            }`}
                            role="cell"
                          >
                            {item.keys.join(', ')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : null,
          )}
        </div>
      )}
    </div>
  );

  const updateDownloadProgress = updateStatus?.downloadProgress ?? null;
  const hasDeterminatePercent =
    updateDownloadProgress !== null &&
    typeof updateDownloadProgress.percent === 'number' &&
    Number.isFinite(updateDownloadProgress.percent);
  const updateDeterminatePercent = hasDeterminatePercent
    ? Math.max(0, Math.min(100, Math.round(updateDownloadProgress.percent as number)))
    : null;
  const updateProgressWidthPct = hasDeterminatePercent
    ? Math.max(0, Math.min(100, updateDownloadProgress.percent as number))
    : null;

  const renderAboutSection = () => {
    const currentVersion = updateStatus?.currentVersion ?? '0.1.0';
    const isSupported = updateSupported;
    const effectiveState = updateEffectiveState;
    const checkedAtLabel = formatUpdateCheckedAt(updateStatus?.checkedAt);
    const releaseNotes = updateStatus?.releaseNotes?.trim() || null;
    const availableVersionTag = formatVersionTag(updateStatus?.availableVersion);

    const downloadedBytes =
      updateDownloadProgress !== null &&
      typeof updateDownloadProgress.downloadedBytes === 'number' &&
      Number.isFinite(updateDownloadProgress.downloadedBytes) &&
      updateDownloadProgress.downloadedBytes > 0
        ? updateDownloadProgress.downloadedBytes
        : 0;
    const totalBytes =
      updateDownloadProgress !== null &&
      typeof updateDownloadProgress.totalBytes === 'number' &&
      Number.isFinite(updateDownloadProgress.totalBytes) &&
      updateDownloadProgress.totalBytes > 0
        ? updateDownloadProgress.totalBytes
        : null;

    const effectiveStartedAt =
      typeof updateProgressStartedAt === 'number' && Number.isFinite(updateProgressStartedAt)
        ? updateProgressStartedAt
        : (updateFallbackStartedAtRef.current ?? updateTickMs);
    const elapsedSeconds = Math.max(0, Math.floor((updateTickMs - effectiveStartedAt) / 1000));
    const elapsedLabel = formatElapsedDuration(elapsedSeconds);
    const speedLabel = formatDownloadSpeed(updateDownloadProgress?.bytesPerSecond);
    const etaLabel = formatEtaRemaining(updateDownloadProgress?.etaSeconds);

    let statusLabel = 'Tilde is up to date';
    let statusDetail: string | null = checkedAtLabel;
    let statusError: string | null = null;

    switch (effectiveState) {
      case 'checking':
        statusLabel = 'Checking for updates…';
        statusDetail = null;
        break;
      case 'available':
        statusLabel = availableVersionTag
          ? `Downloading Tilde ${availableVersionTag}…`
          : 'Downloading update…';
        statusDetail = null;
        break;
      case 'verifying':
        statusLabel = availableVersionTag
          ? `Verifying Tilde ${availableVersionTag}…`
          : 'Verifying update…';
        statusDetail = null;
        break;
      case 'downloaded':
        statusLabel = availableVersionTag
          ? `Tilde ${availableVersionTag} is ready to install`
          : 'Tilde is ready to install';
        statusDetail = null;
        break;
      case 'error':
        statusLabel = 'Unable to check for updates';
        statusDetail = null;
        statusError = updateStatus?.errorMessage?.trim() || null;
        break;
      case 'disabled':
        statusLabel = 'Automatic updates are available in packaged builds of Tilde.';
        statusDetail = null;
        break;
      case 'idle':
      case 'up-to-date':
      default:
        statusLabel = 'Tilde is up to date';
        statusDetail = checkedAtLabel;
        break;
    }

    const checkDisabled =
      !onCheckForUpdates ||
      !isSupported ||
      effectiveState === 'checking' ||
      effectiveState === 'available' ||
      effectiveState === 'verifying' ||
      checkingUpdate;

    const downloadPrimaryMeta =
      updateDeterminatePercent !== null && totalBytes !== null
        ? `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)} (${updateDeterminatePercent}%)`
        : updateDeterminatePercent !== null
          ? `${updateDeterminatePercent}% downloaded`
          : downloadedBytes > 0
            ? `${formatBytes(downloadedBytes)} downloaded`
            : 'Connecting to GitHub Releases…';

    const downloadSecondaryMetaItems: string[] = [];
    if (updateDeterminatePercent !== null) {
      if (speedLabel) {
        downloadSecondaryMetaItems.push(speedLabel);
      }
      if (etaLabel) {
        downloadSecondaryMetaItems.push(etaLabel);
      }
      if (downloadSecondaryMetaItems.length === 0) {
        downloadSecondaryMetaItems.push('Calculating…');
      }
    } else {
      if (speedLabel) {
        downloadSecondaryMetaItems.push(speedLabel);
      }
      downloadSecondaryMetaItems.push(elapsedLabel);
    }

    return (
      <div className="tilde-settings-stack">
        <div className="tilde-settings-group">
          <h3 className="tilde-settings-group-title">Tilde</h3>
          <div className="tilde-settings-card">
            <div className="tilde-settings-row tilde-settings-row--desc">
              <div className="tilde-settings-row-info">
                <span className="tilde-settings-about-name">Tilde</span>
                <span className="tilde-settings-row-desc">macOS tiling browser</span>
              </div>
              <span className="tilde-settings-about-version">{`v${currentVersion}`}</span>
            </div>
          </div>
        </div>

        <div className="tilde-settings-group">
          <h3 className="tilde-settings-group-title">Software Updates</h3>
          <div className="tilde-settings-card">
            {effectiveState === 'available' || effectiveState === 'verifying' ? (
              <div className="tilde-settings-row tilde-settings-row--stacked tilde-settings-about-update-row">
                <div className="tilde-settings-about-update-header">
                  <span className="tilde-settings-about-title-line">
                    {effectiveState === 'verifying' ? (
                      <span className="tilde-settings-update-spinner" aria-hidden="true" />
                    ) : null}
                    <span className="tilde-settings-row-label">{statusLabel}</span>
                  </span>
                  <div className="tilde-settings-row-control">
                    {effectiveState === 'verifying' ? (
                      <Button variant="secondary" disabled>
                        Verifying…
                      </Button>
                    ) : onCancelUpdateDownload ? (
                      <Button
                        variant="secondary"
                        disabled={cancellingUpdate}
                        onClick={() => void handleCancelUpdateDownload()}
                      >
                        {cancellingUpdate ? 'Cancelling…' : 'Cancel'}
                      </Button>
                    ) : (
                      <Button variant="secondary" disabled>
                        Downloading…
                      </Button>
                    )}
                  </div>
                </div>

                <div
                  className="tilde-settings-update-progress"
                  role="progressbar"
                  aria-label={statusLabel}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={
                    effectiveState === 'available' && updateDeterminatePercent !== null
                      ? updateDeterminatePercent
                      : undefined
                  }
                >
                  <div
                    className={`tilde-settings-update-progress-fill${
                      effectiveState === 'available' && updateProgressWidthPct !== null
                        ? ''
                        : ' is-indeterminate'
                    }`}
                    style={
                      effectiveState === 'available' && updateProgressWidthPct !== null
                        ? { width: `${updateProgressWidthPct}%` }
                        : undefined
                    }
                  />
                </div>

                <div className="tilde-settings-update-meta" aria-live="polite">
                  <span className="tilde-settings-update-meta-primary">
                    {effectiveState === 'verifying'
                      ? 'Checking code signature and preparing installer…'
                      : downloadPrimaryMeta}
                  </span>
                  <span className="tilde-settings-update-meta-secondary">
                    {effectiveState === 'verifying' ? (
                      <span>{elapsedLabel}</span>
                    ) : (
                      downloadSecondaryMetaItems.map((item, idx) => <span key={idx}>{item}</span>)
                    )}
                  </span>
                </div>
              </div>
            ) : (
              <div className="tilde-settings-row tilde-settings-row--desc tilde-settings-about-status-row">
                <div className="tilde-settings-row-info">
                  <span className="tilde-settings-about-title-line">
                    {effectiveState === 'checking' ? (
                      <span className="tilde-settings-update-spinner" aria-hidden="true" />
                    ) : null}
                    <span
                      className={`tilde-settings-row-label${
                        effectiveState === 'disabled' ? ' tilde-settings-about-status--muted' : ''
                      }`}
                    >
                      {statusLabel}
                    </span>
                  </span>
                  {statusDetail ? (
                    <span className="tilde-settings-row-desc">{statusDetail}</span>
                  ) : null}
                  {effectiveState === 'downloaded' && releaseNotes ? (
                    <p className="tilde-settings-about-notes">{releaseNotes}</p>
                  ) : null}
                  {statusError ? (
                    <span className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                      {statusError}
                    </span>
                  ) : null}
                </div>

                <div className="tilde-settings-row-control">
                  {effectiveState === 'downloaded' ? (
                    <Button
                      variant="default"
                      disabled={!onQuitAndInstallUpdate || restartingForUpdate}
                      onClick={() => void handleQuitAndInstallUpdate()}
                    >
                      {restartingForUpdate ? 'Restarting…' : 'Restart to Update'}
                    </Button>
                  ) : effectiveState === 'error' ? (
                    <Button
                      variant="secondary"
                      disabled={!onCheckForUpdates || checkingUpdate}
                      onClick={() => void handleCheckForUpdates()}
                    >
                      Try Again
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      disabled={checkDisabled}
                      onClick={() => void handleCheckForUpdates()}
                    >
                      {effectiveState === 'checking' ? 'Checking…' : 'Check for Updates'}
                    </Button>
                  )}
                </div>
              </div>
            )}

            <div className="tilde-settings-row">
              <span className="tilde-settings-row-label">Automatically check for updates</span>
              <Switch
                checked={settings.autoCheckUpdates ?? true}
                aria-label="Automatically check for updates"
                onCheckedChange={(checked) => handlePatch({ autoCheckUpdates: checked })}
              />
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderPasswordsSection = () => {
    const passwordManagerEnabled = settings.passwordManagerEnabled ?? true;
    const autoOfferSave = settings.passwordManagerAutoOfferSave ?? true;
    const requireTouchId = settings.passwordManagerRequireTouchId ?? true;

    return (
      <div className="tilde-settings-stack">
        <div className="tilde-settings-group">
          <h3 className="tilde-settings-group-title">Autofill &amp; Storage</h3>
          <div className="tilde-settings-card">
            <div className="tilde-settings-row tilde-settings-row--desc">
              <div className="tilde-settings-row-info">
                <span className="tilde-settings-row-label">Enable Tilde Password Manager</span>
                <span className="tilde-settings-row-desc">
                  Turn off if you use a password manager extension like 1Password, Bitwarden, or
                  KeePassXC.
                </span>
              </div>
              <Switch
                checked={passwordManagerEnabled}
                aria-label="Enable Tilde Password Manager"
                onCheckedChange={(checked) => handlePatch({ passwordManagerEnabled: checked })}
              />
            </div>

            <div className={`tilde-settings-row${!passwordManagerEnabled ? ' is-dimmed' : ''}`}>
              <span className="tilde-settings-row-label">Offer to save passwords</span>
              <Switch
                checked={autoOfferSave}
                disabled={!passwordManagerEnabled}
                aria-label="Offer to save passwords"
                onCheckedChange={(checked) => handlePatch({ passwordManagerAutoOfferSave: checked })}
              />
            </div>

            <div
              className={`tilde-settings-row tilde-settings-row--desc${
                !passwordManagerEnabled ? ' is-dimmed' : ''
              }`}
            >
              <div className="tilde-settings-row-info">
                <span className="tilde-settings-row-label">
                  Require Touch ID to reveal or autofill
                </span>
                <span className="tilde-settings-row-desc">
                  Verify with Touch ID or your Mac password before revealing, copying, or
                  autofilling saved credentials.
                </span>
              </div>
              <Switch
                checked={requireTouchId}
                disabled={!passwordManagerEnabled}
                aria-label="Require Touch ID to reveal or autofill"
                onCheckedChange={(checked) =>
                  handlePatch({ passwordManagerRequireTouchId: checked })
                }
              />
            </div>
          </div>
        </div>

        <div className="tilde-settings-group">
          <div className="tilde-settings-pw-group-header">
            <h3 className="tilde-settings-group-title">Saved Passwords</h3>
            <span
              className="tilde-settings-profile-tag tilde-settings-profile-tag--active"
              title={`Active profile vault: ${resolvedActiveProfileName}`}
            >
              {resolvedActiveProfileName}
            </span>
          </div>

          <div className="tilde-settings-pw-toolbar">
            <TextField
              wrapperClassName="tilde-settings-pw-search"
              leading={<SearchIcon size={14} />}
              type="search"
              value={passwordQuery}
              placeholder="Search websites or usernames…"
              aria-label="Search saved passwords"
              onValueChange={setPasswordQuery}
            />
            <div className="tilde-settings-pw-toolbar-actions">
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<PlusIcon size={14} />}
                disabled={!onSavePassword}
                onClick={() => {
                  setEditingPasswordId(null);
                  setDeletingPasswordId(null);
                  setAddPasswordError(null);
                  setPasswordActionError(null);
                  setShowAddPasswordForm((prev) => !prev);
                }}
              >
                Add Password
              </Button>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<UploadIcon size={14} />}
                disabled={!onImportPasswordsCsv || passwordTransferBusy !== null}
                onClick={() => void handleImportPasswordsCsv()}
              >
                {passwordTransferBusy === 'import' ? 'Importing…' : 'Import CSV…'}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<DownloadIcon size={14} />}
                disabled={
                  !onExportPasswordsCsv || passwordTransferBusy !== null || passwords.length === 0
                }
                onClick={() => void handleExportPasswordsCsv()}
              >
                {passwordTransferBusy === 'export' ? 'Exporting…' : 'Export CSV…'}
              </Button>
            </div>
          </div>

          {passwordTransferFeedback ? (
            <p
              className={`tilde-settings-helper${
                passwordTransferFeedback.tone === 'error'
                  ? ' tilde-settings-helper--error'
                  : passwordTransferFeedback.tone === 'positive'
                    ? ' tilde-settings-helper--positive'
                    : ''
              }`}
              role={passwordTransferFeedback.tone === 'error' ? 'alert' : 'status'}
            >
              {passwordTransferFeedback.text}
            </p>
          ) : null}

          {showAddPasswordForm ? (
            <div className="tilde-settings-card">
              <form
                className="tilde-settings-pw-form"
                onSubmit={(event) => void handleAddPasswordSubmit(event)}
              >
                <div className="tilde-settings-pw-form-grid">
                  <div className="tilde-settings-pw-form-field">
                    <label className="tilde-settings-pw-field-label" htmlFor="tilde-pw-add-origin">
                      Website
                    </label>
                    <TextField
                      id="tilde-pw-add-origin"
                      type="text"
                      autoFocus
                      value={addPasswordOrigin}
                      placeholder="https://example.com"
                      disabled={addingPassword}
                      onValueChange={(value) => {
                        setAddPasswordOrigin(value);
                        if (addPasswordError) setAddPasswordError(null);
                      }}
                    />
                  </div>
                  <div className="tilde-settings-pw-form-field">
                    <label className="tilde-settings-pw-field-label" htmlFor="tilde-pw-add-user">
                      Username
                    </label>
                    <TextField
                      id="tilde-pw-add-user"
                      type="text"
                      value={addPasswordUsername}
                      placeholder="name@example.com"
                      disabled={addingPassword}
                      onValueChange={setAddPasswordUsername}
                    />
                  </div>
                  <div className="tilde-settings-pw-form-field tilde-settings-pw-form-field--full">
                    <label className="tilde-settings-pw-field-label" htmlFor="tilde-pw-add-pass">
                      Password
                    </label>
                    <div className="tilde-settings-pw-secret-row">
                      <TextField
                        id="tilde-pw-add-pass"
                        type={addPasswordVisible ? 'text' : 'password'}
                        monospace={addPasswordVisible}
                        value={addPasswordValue}
                        placeholder="Enter password"
                        autoComplete="new-password"
                        disabled={addingPassword}
                        onValueChange={(value) => {
                          setAddPasswordValue(value);
                          if (addPasswordError) setAddPasswordError(null);
                        }}
                      />
                      <IconButton
                        label={addPasswordVisible ? 'Hide Password' : 'Show Password'}
                        disabled={addingPassword}
                        onClick={() => setAddPasswordVisible((prev) => !prev)}
                      >
                        {addPasswordVisible ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
                      </IconButton>
                      {onGeneratePassword ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<SparklesIcon size={13} />}
                          disabled={addingPassword}
                          onClick={() => void handleGenerateIntoDraft('add')}
                        >
                          Generate
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
                <div className="tilde-settings-pw-form-footer">
                  {addPasswordError ? (
                    <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
                      {addPasswordError}
                    </p>
                  ) : (
                    <span className="tilde-settings-helper">
                      Saved securely in the {resolvedActiveProfileName} profile vault.
                    </span>
                  )}
                  <div className="tilde-settings-confirm-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={addingPassword}
                      onClick={() => {
                        setShowAddPasswordForm(false);
                        setAddPasswordError(null);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      variant="default"
                      size="sm"
                      disabled={addingPassword || !addPasswordOrigin.trim() || !addPasswordValue}
                    >
                      {addingPassword ? 'Saving…' : 'Save Password'}
                    </Button>
                  </div>
                </div>
              </form>
            </div>
          ) : null}

          {filteredPasswords.length === 0 ? (
            <div className="tilde-settings-empty">
              {passwords.length === 0
                ? `No passwords saved in ${resolvedActiveProfileName}.`
                : 'No saved passwords match your search.'}
            </div>
          ) : (
            <div className="tilde-settings-card" role="list" aria-label="Saved passwords">
              {filteredPasswords.map((entry) => {
                const isEditing = editingPasswordId === entry.id;
                const isConfirmingDelete = deletingPasswordId === entry.id;
                const isSaving = savingPasswordId === entry.id;
                const revealedSecret = revealedPasswords[entry.id];
                const isRevealed = typeof revealedSecret === 'string';
                const isRevealing = revealingPasswordId === entry.id;
                const isCopying = copyingPasswordId === entry.id;
                const userCopied = copiedFeedbackKey === `user:${entry.id}`;
                const passCopied = copiedFeedbackKey === `pass:${entry.id}`;

                return (
                  <div key={entry.id} className="tilde-settings-pw-item" role="listitem">
                    {isEditing ? (
                      <form
                        className="tilde-settings-pw-form"
                        onSubmit={(event) => void handleSaveEditPassword(event, entry)}
                      >
                        <div className="tilde-settings-pw-form-grid">
                          <div className="tilde-settings-pw-form-field">
                            <label
                              className="tilde-settings-pw-field-label"
                              htmlFor={`tilde-pw-edit-origin-${entry.id}`}
                            >
                              Website
                            </label>
                            <TextField
                              id={`tilde-pw-edit-origin-${entry.id}`}
                              type="text"
                              autoFocus
                              value={editPasswordOrigin}
                              disabled={isSaving}
                              onValueChange={(value) => {
                                setEditPasswordOrigin(value);
                                if (editPasswordError) setEditPasswordError(null);
                              }}
                            />
                          </div>
                          <div className="tilde-settings-pw-form-field">
                            <label
                              className="tilde-settings-pw-field-label"
                              htmlFor={`tilde-pw-edit-user-${entry.id}`}
                            >
                              Username
                            </label>
                            <TextField
                              id={`tilde-pw-edit-user-${entry.id}`}
                              type="text"
                              value={editPasswordUsername}
                              disabled={isSaving}
                              onValueChange={setEditPasswordUsername}
                            />
                          </div>
                          <div className="tilde-settings-pw-form-field tilde-settings-pw-form-field--full">
                            <label
                              className="tilde-settings-pw-field-label"
                              htmlFor={`tilde-pw-edit-pass-${entry.id}`}
                            >
                              New Password
                            </label>
                            <div className="tilde-settings-pw-secret-row">
                              <TextField
                                id={`tilde-pw-edit-pass-${entry.id}`}
                                type={editPasswordVisible ? 'text' : 'password'}
                                monospace={editPasswordVisible}
                                value={editPasswordValue}
                                placeholder="Leave blank to keep existing password"
                                autoComplete="new-password"
                                disabled={isSaving}
                                onValueChange={setEditPasswordValue}
                              />
                              <IconButton
                                label={editPasswordVisible ? 'Hide Password' : 'Show Password'}
                                disabled={isSaving}
                                onClick={() => setEditPasswordVisible((prev) => !prev)}
                              >
                                {editPasswordVisible ? (
                                  <EyeOffIcon size={14} />
                                ) : (
                                  <EyeIcon size={14} />
                                )}
                              </IconButton>
                              {onGeneratePassword ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  leadingIcon={<SparklesIcon size={13} />}
                                  disabled={isSaving}
                                  onClick={() => void handleGenerateIntoDraft('edit')}
                                >
                                  Generate
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        </div>
                        <div className="tilde-settings-pw-form-footer">
                          {editPasswordError ? (
                            <p
                              className="tilde-settings-helper tilde-settings-helper--error"
                              role="alert"
                            >
                              {editPasswordError}
                            </p>
                          ) : (
                            <span className="tilde-settings-helper">
                              Update saved credentials for {entry.hostname}.
                            </span>
                          )}
                          <div className="tilde-settings-confirm-actions">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={isSaving}
                              onClick={() => {
                                setEditingPasswordId(null);
                                setEditPasswordError(null);
                              }}
                            >
                              Cancel
                            </Button>
                            <Button
                              type="submit"
                              variant="default"
                              size="sm"
                              disabled={isSaving || !editPasswordOrigin.trim()}
                            >
                              {isSaving ? 'Saving…' : 'Save'}
                            </Button>
                          </div>
                        </div>
                      </form>
                    ) : (
                      <div className="tilde-settings-pw-row">
                        <span className="tilde-settings-pw-icon" aria-hidden="true">
                          <KeyRoundIcon size={15} />
                        </span>
                        <div className="tilde-settings-pw-info">
                          <span className="tilde-settings-pw-host" title={entry.origin}>
                            {entry.hostname}
                          </span>
                          <span className="tilde-settings-pw-user" title={entry.username}>
                            {entry.username || 'No username'}
                          </span>
                        </div>
                        <div className="tilde-settings-pw-actions">
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={!entry.username}
                            leadingIcon={
                              userCopied ? <CheckIcon size={13} /> : <CopyIcon size={13} />
                            }
                            onClick={() => void handleCopyUsername(entry)}
                          >
                            {userCopied ? 'Copied' : 'Copy Username'}
                          </Button>
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={!onCopyPassword || isCopying}
                            leadingIcon={
                              passCopied ? <CheckIcon size={13} /> : <KeyRoundIcon size={13} />
                            }
                            onClick={() => void handleCopyPassword(entry)}
                          >
                            {passCopied ? 'Copied' : 'Copy Password'}
                          </Button>
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={!onRevealPassword || isRevealing}
                            leadingIcon={
                              isRevealed ? <EyeOffIcon size={13} /> : <EyeIcon size={13} />
                            }
                            onClick={() => void handleToggleRevealPassword(entry)}
                          >
                            {isRevealing ? 'Verifying…' : isRevealed ? 'Hide' : 'Reveal'}
                          </Button>
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={
                              !onUpdatePassword || savingPasswordId !== null || deletingPasswordBusy
                            }
                            onClick={() => handleStartEditPassword(entry)}
                          >
                            Edit
                          </Button>
                          <Button
                            variant="destructive"
                            emphasis="quiet"
                            size="sm"
                            disabled={
                              !onDeletePassword || deletingPasswordBusy || isConfirmingDelete
                            }
                            onClick={() => {
                              setEditingPasswordId(null);
                              setShowAddPasswordForm(false);
                              setPasswordActionError(null);
                              setDeletingPasswordId(entry.id);
                            }}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>
                    )}

                    {isRevealed && !isEditing ? (
                      <div className="tilde-settings-pw-revealed">
                        <span className="tilde-settings-pw-revealed-label">Password</span>
                        <code className="tilde-settings-pw-revealed-value">{revealedSecret}</code>
                      </div>
                    ) : null}

                    {isConfirmingDelete ? (
                      <div className="tilde-settings-confirm-bar" role="alert">
                        <span>
                          Delete saved password for “{entry.hostname}”
                          {entry.username ? ` (${entry.username})` : ''}?
                        </span>
                        <div className="tilde-settings-confirm-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={deletingPasswordBusy}
                            onClick={() => setDeletingPasswordId(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="destructive"
                            emphasis="solid"
                            size="sm"
                            disabled={deletingPasswordBusy}
                            onClick={() => void handleConfirmDeletePassword(entry)}
                          >
                            {deletingPasswordBusy ? 'Deleting…' : 'Delete'}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          {passwordActionError ? (
            <p className="tilde-settings-helper tilde-settings-helper--error" role="alert">
              {passwordActionError}
            </p>
          ) : null}
        </div>

        {neverSavePasswordOrigins.length > 0 ? (
          <div className="tilde-settings-group">
            <h3 className="tilde-settings-group-title">Never Saved Sites</h3>
            <div className="tilde-settings-card" role="list" aria-label="Never saved sites">
              {neverSavePasswordOrigins.map((entry) => (
                <div key={entry.origin} className="tilde-settings-pw-never-row" role="listitem">
                  <div className="tilde-settings-row-info">
                    <span className="tilde-settings-row-label">{entry.hostname}</span>
                    <span className="tilde-settings-row-desc tilde-settings-row-desc--mono">
                      {entry.origin}
                    </span>
                  </div>
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={
                      !onRemoveNeverSavePasswordOrigin || removingNeverSaveOrigin === entry.origin
                    }
                    onClick={() => void handleRemoveNeverSaveOrigin(entry.origin)}
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const renderSectionContent = () => {
    switch (currentSection) {
      case 'general':
        return renderGeneralSection();
      case 'profiles':
        return renderProfilesSection();
      case 'appearance':
        return renderAppearanceSection();
      case 'privacy':
        return renderPrivacySection();
      case 'passwords':
        return renderPasswordsSection();
      case 'permissions':
        return renderPermissionsSection();
      case 'performance':
        return renderPerformanceSection();
      case 'shortcuts':
        return renderShortcutsSection();
      case 'about':
        return renderAboutSection();
    }
  };

  return (
    <div
      className={`tilde-scrim tilde-settings-backdrop${settings.reducedMotion ? ' is-reduced-motion' : ''}`}
      data-reduced-motion={settings.reducedMotion ? 'true' : undefined}
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <SheetSurface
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
              const showUpdateBadge =
                section.id === 'about' && updateEffectiveState === 'downloaded';
              const showUpdatePercent =
                section.id === 'about' &&
                updateEffectiveState === 'available' &&
                updateDeterminatePercent !== null;
              const showUpdateActivity =
                section.id === 'about' &&
                (updateEffectiveState === 'available' || updateEffectiveState === 'verifying');
              const badgeCount =
                section.id === 'permissions' && permissions.length > 0
                  ? permissions.length
                  : section.id === 'profiles' && profiles.length > 0
                    ? profiles.length
                    : section.id === 'passwords' && passwords.length > 0
                      ? passwords.length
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
                    <SectionIcon size={16} />
                  </span>
                  <span className="tilde-settings-nav-label">{section.label}</span>
                  {showUpdateBadge ? (
                    <span className="tilde-settings-nav-pill">Update</span>
                  ) : showUpdatePercent ? (
                    <span
                      className="tilde-settings-nav-progress"
                      aria-label={`Downloading update ${updateDeterminatePercent}%`}
                    >
                      {`${updateDeterminatePercent}%`}
                    </span>
                  ) : showUpdateActivity ? (
                    <span className="tilde-settings-nav-spinner" aria-hidden="true" />
                  ) : badgeCount !== null ? (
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
            <IconButton
              label="Close Settings"
              title="Close Settings (Esc)"
              onClick={onClose}
            >
              <XIcon size={14} />
            </IconButton>
          </header>

          <div className="tilde-settings-body">{renderSectionContent()}</div>
        </section>
      </SheetSurface>
    </div>
  );
}
