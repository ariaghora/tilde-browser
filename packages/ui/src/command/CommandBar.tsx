import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import type {
  CommandBarSnapshot,
  CommandExecutionRequest,
  CommandOpenTarget,
  TildeCommandBridge,
  UrlSuggestion,
} from '../bridge-types';
import { getCommandBridge } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import { Favicon } from '../shared/Favicon';
import { compactDomain, displayTitle } from '../shared/format';
import { SheetSurface } from '../primitives';
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  formatLanguageName,
  isTranslationActiveState,
} from '../shared/translation';
import {
  ArrowUpRightIcon,
  ClipboardIcon,
  Code2Icon,
  Columns2Icon,
  CommandIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  HistoryIcon,
  KeyRoundIcon,
  LanguagesIcon,
  LayersIcon,
  LayoutGridIcon,
  Maximize2Icon,
  Minimize2Icon,
  MoonIcon,
  PanelBottomCloseIcon,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  PanelTopIcon,
  PencilIcon,
  PictureInPicture2Icon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  PrinterIcon,
  ProfileGlyph,
  RefreshCwIcon,
  ReloadIcon,
  RotateCwIcon,
  Rows2Icon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  StarIcon,
  Trash2Icon,
  TrashIcon,
  UsersIcon,
  XIcon,
} from '../shared/icons';
import { fuzzyMatch, looksLikeNavigableUrl, splitHighlightSegments } from './fuzzy';

type CommandGroupKey = 'open' | 'actions' | 'navigate';

interface CommandResultItem {
  id: string;
  group: CommandGroupKey;
  title: string;
  subtitle?: string;
  badge?: string;
  meta?: string;
  shortcut?: string;
  icon: ReactNode;
  matchIndices: number[];
  score: number;
  supportsOpenTargets?: boolean;
  request: CommandExecutionRequest;
}

interface CommandGroup {
  key: CommandGroupKey;
  label: string;
  items: CommandResultItem[];
}

export interface CommandBarProps {
  bridge?: TildeCommandBridge;
  /** True when rendered in `command.html` as its own transparent overlay document. */
  standalone?: boolean;
}

const EXIT_DURATION_MS = 70;

export function CommandBar({ bridge: propBridge, standalone = false }: CommandBarProps) {
  const bridge = propBridge ?? getCommandBridge();
  const [snapshot, setSnapshot] = useState<CommandBarSnapshot | null>(null);
  const [mounted, setMounted] = useState(false);
  const [visualState, setVisualState] = useState<'entering' | 'open' | 'closing'>('entering');
  const [query, setQuery] = useState('');
  const [commandsOnly, setCommandsOnly] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [remoteSuggestions, setRemoteSuggestions] = useState<UrlSuggestion[] | null>(null);
  const suggestionSeqRef = useRef(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    let alive = true;
    bridge
      .getState()
      .then((next) => {
        if (alive) {
          setSnapshot(next);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read command bar state', error);
      });
    const unsubscribe = bridge.onStateChange((next) => {
      if (alive) {
        setSnapshot(next);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [bridge]);

  const resolvedTheme = snapshot?.resolvedTheme ?? snapshot?.workspace?.resolvedTheme;
  useEffect(() => {
    if (!standalone && !resolvedTheme) {
      return undefined;
    }
    return syncDocumentTheme(resolvedTheme);
  }, [standalone, resolvedTheme]);

  const isOpen = Boolean(snapshot?.open);

  useEffect(() => {
    if (isOpen) {
      setMounted(true);
      setQuery(snapshot?.initialQuery ?? '');
      setCommandsOnly(Boolean(snapshot?.commandsOnly));
      setSelectedIndex(0);
      setVisualState('entering');
      const raf = window.requestAnimationFrame(() => {
        setVisualState('open');
      });
      return () => {
        window.cancelAnimationFrame(raf);
      };
    }
    if (!mounted) {
      return undefined;
    }
    setVisualState('closing');
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, EXIT_DURATION_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isOpen, snapshot?.initialQuery, snapshot?.commandsOnly, mounted]);

  useLayoutEffect(() => {
    if (!mounted || !isOpen) {
      return;
    }
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [mounted, isOpen]);

  // Global keyboard handler for standalone command.html so ⌘K / Esc always work
  // even if focus slips off the text field.
  useEffect(() => {
    if (!mounted || !isOpen) {
      return undefined;
    }
    const handleGlobalKeyDown = (event: KeyboardEvent): void => {
      const mod = event.metaKey || event.ctrlKey;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        bridge.close().catch((error) => {
          console.error('[tilde] command bar close failed', error);
        });
        return;
      }
      if (standalone && mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        event.stopPropagation();
        bridge.close().catch((error) => {
          console.error('[tilde] command bar toggle failed', error);
        });
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown, true);
    };
  }, [bridge, isOpen, mounted, standalone]);

  const effectiveCommandsOnly = commandsOnly || query.trimStart().startsWith('>');
  const normalizedQuery = effectiveCommandsOnly
    ? query.trimStart().replace(/^>\s*/, '').trim()
    : query.trim();

  useEffect(() => {
    if (!isOpen || effectiveCommandsOnly || !bridge.queryUrlSuggestions) {
      setRemoteSuggestions(null);
      return;
    }
    const seq = ++suggestionSeqRef.current;
    bridge
      .queryUrlSuggestions(normalizedQuery, snapshot?.workspace.activePaneId)
      .then((items) => {
        if (suggestionSeqRef.current === seq && Array.isArray(items)) {
          setRemoteSuggestions(items);
        }
      })
      .catch(() => {
        if (suggestionSeqRef.current === seq) {
          setRemoteSuggestions(null);
        }
      });
  }, [bridge, effectiveCommandsOnly, isOpen, normalizedQuery, snapshot?.workspace.activePaneId]);

  const groups = useMemo<CommandGroup[]>(() => {
    if (!snapshot) {
      return [];
    }
    const { workspace, history = [], bookmarks: snapBookmarks } = snapshot;
    const bookmarks = snapBookmarks ?? workspace.bookmarks ?? [];
    const floatingPanes = workspace.floatingPanes ?? [];
    const activeIsFloating = floatingPanes.some((pane) => pane.id === workspace.activePaneId);
    const activePane =
      workspace.panes.find((pane) => pane.id === workspace.activePaneId) ??
      floatingPanes.find((pane) => pane.id === workspace.activePaneId) ??
      null;
    const activeTab =
      workspace.tabs.find((tab) => tab.id === workspace.activeTabId || tab.isActive) ?? null;
    const activeIsZoomed = Boolean(
      activePane?.isZoomed ||
        (workspace.zoomedPaneId && workspace.zoomedPaneId === workspace.activePaneId),
    );
    const activeTabPinned = Boolean(activeTab?.pinned);
    const activeTranslation = activePane?.translation ?? null;
    const activeTranslationActive = isTranslationActiveState(activeTranslation?.status);
    const activeTranslationTarget = formatLanguageName(
      activeTranslation?.targetLanguage ||
        workspace.settings?.translationPreferredLanguage ||
        DEFAULT_TRANSLATION_LANGUAGE,
    );

    // 1. Open Panes & Tabs
    const openItems: CommandResultItem[] = [];
    if (!effectiveCommandsOnly) {
      for (const pane of floatingPanes) {
        const title = displayTitle(pane);
        const host = compactDomain(pane.url);
        const titleMatch = fuzzyMatch(normalizedQuery, title);
        const hostMatch = !titleMatch && host ? fuzzyMatch(normalizedQuery, host) : null;
        if (normalizedQuery && !titleMatch && !hostMatch) {
          continue;
        }
        openItems.push({
          id: `floating-pane-${pane.id}`,
          group: 'open',
          title,
          subtitle: host,
          badge: 'Floating',
          meta: pane.isActive ? 'Active' : undefined,
          icon: <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />,
          matchIndices: titleMatch?.indices ?? [],
          score: (titleMatch?.score ?? hostMatch?.score ?? 0) + (pane.isActive ? 6 : 4),
          supportsOpenTargets: true,
          request: { kind: 'pane', paneId: pane.id },
        });
      }

      for (const pane of workspace.panes) {
        const title = displayTitle(pane);
        const host = compactDomain(pane.url);
        const titleMatch = fuzzyMatch(normalizedQuery, title);
        const hostMatch = !titleMatch && host ? fuzzyMatch(normalizedQuery, host) : null;
        if (normalizedQuery && !titleMatch && !hostMatch) {
          continue;
        }
        openItems.push({
          id: `pane-${pane.id}`,
          group: 'open',
          title,
          subtitle: host,
          meta: pane.isActive ? 'Active pane' : 'Open pane',
          icon: <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />,
          matchIndices: titleMatch?.indices ?? [],
          score: (titleMatch?.score ?? hostMatch?.score ?? 0) + (pane.isActive ? 8 : 2),
          supportsOpenTargets: true,
          request: { kind: 'pane', paneId: pane.id },
        });
      }

      for (const tab of workspace.tabs) {
        if (tab.isActive) {
          continue;
        }
        const titleMatch = fuzzyMatch(normalizedQuery, tab.title);
        if (normalizedQuery && !titleMatch) {
          continue;
        }
        openItems.push({
          id: `tab-${tab.id}`,
          group: 'open',
          title: tab.title,
          meta: tab.paneCount > 1 ? `${tab.paneCount} panes` : 'Tab',
          icon: tab.faviconUrl ? (
            <Favicon faviconUrl={tab.faviconUrl} title={tab.title} size={16} />
          ) : (
            <LayersIcon size={16} />
          ),
          matchIndices: titleMatch?.indices ?? [],
          score: (titleMatch?.score ?? 0) + 1,
          request: { kind: 'tab', tabId: tab.id },
        });
      }

      if (normalizedQuery) {
        openItems.sort((a, b) => b.score - a.score);
      }
    }

    // 2. Actions
    const actionDefs: Array<{
      id?: string;
      actionId: string;
      input?: string;
      title: string;
      subtitle?: string;
      meta?: string;
      keywords: string;
      shortcut?: string;
      icon: ReactNode;
    }> = [
      {
        actionId: 'toggle-tab-bar',
        title: workspace.tabBarMode === 'hidden' ? 'Show Tab Bar' : 'Hide Tab Bar',
        keywords: 'tabs sidebar top bar view toggle',
        shortcut: '⌘/',
        icon: <PanelLeftCloseIcon size={16} />,
      },
      {
        actionId: 'toggle-tab-bar-orientation',
        title: workspace.tabBarMode === 'top' ? 'Move Tab Bar to Side' : 'Move Tab Bar to Top',
        keywords: 'sidebar top orientation tabs layout',
        shortcut: '⌥⌘/',
        icon: workspace.tabBarMode === 'top' ? <PanelLeftIcon size={16} /> : <PanelTopIcon size={16} />,
      },
      {
        actionId: activeIsFloating ? 'dock-active-pane' : 'float-active-pane',
        title: activeIsFloating ? 'Dock Floating Pane into Grid' : 'Float Active Pane',
        keywords: 'float detach island dock tile picture in picture',
        shortcut: '⌘⇧F',
        icon: activeIsFloating ? (
          <PanelBottomCloseIcon size={16} />
        ) : (
          <PictureInPicture2Icon size={16} />
        ),
      },
      {
        actionId: 'split-right',
        title: 'Split Pane Right',
        keywords: 'split horizontal column new pane',
        shortcut: '⌘D',
        icon: <Columns2Icon size={16} />,
      },
      {
        actionId: 'split-down',
        title: 'Split Pane Down',
        keywords: 'split vertical row below new pane',
        shortcut: '⇧⌘D',
        icon: <Rows2Icon size={16} />,
      },
      {
        actionId: 'toggle-pane-header-autohide',
        title: workspace.paneHeaderAutoHide ? 'Pin Pane Titlebars' : 'Auto-Hide Pane Titlebars',
        keywords: 'header titlebar chrome pin autohide',
        shortcut: '⇧⌘H',
        icon: workspace.paneHeaderAutoHide ? <PinIcon size={16} /> : <PinOffIcon size={16} />,
      },
      {
        actionId: 'new-tab',
        title: 'New Tab',
        keywords: 'create open blank tab',
        shortcut: '⌘T',
        icon: <PlusIcon size={16} />,
      },
      {
        actionId: 'new-window',
        title: 'New Window',
        keywords: 'create open window multi-window',
        shortcut: '⌘N',
        icon: <ExternalLinkIcon size={16} />,
      },
      {
        actionId: 'close-window',
        title: 'Close Window',
        keywords: 'dismiss close window',
        shortcut: '⇧⌘W',
        icon: <XIcon size={16} />,
      },
      {
        actionId: 'focus-url',
        title: 'Edit Active Pane URL',
        keywords: 'address location bar navigate url',
        shortcut: '⌘L',
        icon: <GlobeIcon size={16} />,
      },
      {
        actionId: 'reload-pane',
        title: 'Reload Active Pane',
        keywords: 'refresh page reload',
        shortcut: '⌘R',
        icon: <ReloadIcon size={16} />,
      },
      {
        actionId: 'hard-reload-pane',
        title: 'Hard Reload Pane',
        keywords: 'hard force reload refresh bypass cache',
        shortcut: '⇧⌘R',
        icon: <ReloadIcon size={16} />,
      },
      {
        actionId: 'devtools-companion-split',
        title:
          activePane?.devToolsOpen && activePane.devToolsMode === 'companion-split'
            ? 'Close Companion Split DevTools'
            : 'Inspect in Companion Split',
        keywords: 'devtools inspector inspect element companion split console debug dom',
        shortcut: '⌥⌘I',
        icon: <Code2Icon size={16} />,
      },
      {
        actionId: 'devtools-detached',
        title: 'Open Detached DevTools',
        keywords: 'devtools inspector detached window separate console debug',
        icon: <ExternalLinkIcon size={16} />,
      },
      {
        actionId: 'toggle-bookmark',
        title: activePane?.isBookmarked ? 'Remove Bookmark for Active Pane' : 'Bookmark Active Pane',
        keywords: 'bookmark star save favorite page',
        shortcut: '⌘B',
        icon: <StarIcon size={16} filled={Boolean(activePane?.isBookmarked)} />,
      },
      {
        actionId: 'reopen-closed',
        title: 'Reopen Last Closed Tab or Pane',
        keywords: 'reopen restore undo closed tab pane history',
        shortcut: '⇧⌘T',
        icon: <HistoryIcon size={16} />,
      },
      {
        actionId: 'close-pane',
        title: 'Close Active Pane',
        keywords: 'remove dismiss close',
        shortcut: '⌘W',
        icon: <XIcon size={16} />,
      },
      {
        actionId: 'open-settings',
        title: 'Open Settings',
        keywords:
          'settings preferences options configuration privacy search engine memory saver appearance',
        shortcut: '⌘,',
        icon: <SettingsIcon size={16} />,
      },
      {
        actionId: 'clear-current-site-data',
        title: 'Clear Data for Current Site',
        keywords:
          'clear site data cookies storage cache reset origin privacy clean current page',
        icon: <TrashIcon size={16} />,
      },
      {
        actionId: 'clear-browsing-data',
        title: 'Clear Browsing Data…',
        keywords:
          'clear browsing data history cookies cache downloads permissions privacy wipe clean delete',
        shortcut: '⇧⌘⌫',
        icon: <Trash2Icon size={16} />,
      },
      {
        actionId: 'toggle-zoom-pane',
        title: 'Toggle Zoom Pane',
        keywords: 'zoom maximize focus expand fullscreen unzoom restore pane layout',
        shortcut: '⇧⌘↵',
        icon: activeIsZoomed ? <Minimize2Icon size={16} /> : <Maximize2Icon size={16} />,
      },
      {
        actionId: 'equalize-splits',
        title: 'Equalize Split Sizes',
        keywords: 'equalize balance reset even splits panes grid layout sizes ratio',
        shortcut: '⇧⌘=',
        icon: <LayoutGridIcon size={16} />,
      },
      {
        actionId: 'rotate-split',
        title: 'Rotate Split Orientation',
        keywords:
          'rotate flip transpose split orientation horizontal vertical columns rows layout',
        shortcut: '⌥⌘R',
        icon: <RotateCwIcon size={16} />,
      },
      {
        actionId: 'duplicate-pane',
        title: 'Duplicate Active Pane',
        keywords: 'duplicate clone copy pane split current page',
        icon: <CopyIcon size={16} />,
      },
      {
        actionId: 'duplicate-tab',
        title: 'Duplicate Active Tab',
        keywords: 'duplicate clone copy tab workspace layout',
        icon: <LayersIcon size={16} />,
      },
      {
        actionId: 'rename-tab',
        title: 'Rename Active Tab',
        keywords: 'rename title label custom name tab reset',
        icon: <PencilIcon size={16} />,
      },
      {
        actionId: 'toggle-pin-tab',
        title: 'Pin / Unpin Active Tab',
        keywords: 'pin unpin tab sticky lock sidebar top bar',
        icon: activeTabPinned ? <PinOffIcon size={16} /> : <PinIcon size={16} />,
      },
      {
        actionId: 'print-pane',
        title: 'Print Page…',
        keywords: 'print pdf export page paper active pane',
        shortcut: '⌘P',
        icon: <PrinterIcon size={16} />,
      },
      {
        actionId: 'view-source',
        title: 'View Page Source',
        keywords: 'view source html code inspect markup page',
        shortcut: '⌥⌘U',
        icon: <Code2Icon size={16} />,
      },
      {
        actionId: 'copy-url',
        title: 'Copy Current URL',
        keywords: 'copy url link address clipboard share current page',
        shortcut: '⇧⌘C',
        icon: <ClipboardIcon size={16} />,
      },
      {
        actionId: 'sleep-pane',
        title: 'Sleep Active Pane',
        keywords: 'sleep discard suspend hibernate freeze memory saver active pane ram',
        icon: <MoonIcon size={16} />,
      },
      {
        actionId: 'sleep-inactive-panes',
        title: 'Sleep Inactive Panes Now',
        keywords:
          'sleep discard suspend hibernate freeze memory saver inactive background panes ram',
        icon: <MoonIcon size={16} />,
      },
      {
        actionId: 'switch-profile',
        title: 'Switch Profile…',
        keywords: 'profile switch account session workspace personal work isolated',
        icon: <UsersIcon size={16} />,
      },
      {
        actionId: 'new-profile-window',
        title: 'New Profile Window…',
        keywords: 'new profile window open account session isolated',
        icon: <ExternalLinkIcon size={16} />,
      },
      {
        actionId: 'manage-profiles',
        title: 'Manage Profiles…',
        keywords: 'manage profiles settings create rename delete account session',
        icon: <SettingsIcon size={16} />,
      },
      {
        actionId: 'open-passwords-settings',
        title: 'Manage Passwords',
        subtitle: 'Open saved passwords and autofill settings',
        keywords: 'manage passwords manager vault logins credentials autofill keychain settings',
        icon: <KeyRoundIcon size={16} />,
      },
      {
        actionId: 'generate-password',
        title: 'Generate & Copy Strong Password',
        subtitle: 'Generate a strong random password and copy it to the clipboard',
        keywords: 'generate password strong random secret credential copy clipboard',
        icon: <SparklesIcon size={16} />,
      },
      {
        actionId: 'translate-page',
        title: 'Translate Page',
        subtitle: activeTranslation?.detectedLanguage
          ? `Translate from ${formatLanguageName(activeTranslation.detectedLanguage)} to ${activeTranslationTarget}`
          : `Translate active pane to ${activeTranslationTarget}`,
        keywords: 'translate page language on-device convert foreign text',
        icon: <LanguagesIcon size={16} />,
      },
      {
        actionId: 'toggle-bilingual-translation',
        title: 'Toggle Bilingual Translation',
        subtitle:
          activeTranslationActive && activeTranslation?.mode === 'bilingual'
            ? 'Switch active pane to Replace mode'
            : 'Show translation alongside original text',
        keywords: 'translate bilingual dual side by side language mode replace',
        icon: <LanguagesIcon size={16} />,
      },
      {
        actionId: 'show-original-page',
        title: 'Show Original Page',
        subtitle: activeTranslationActive ? 'Restore untranslated page text' : undefined,
        keywords: 'translate revert show original restore untranslated page',
        icon: <LanguagesIcon size={16} />,
      },
      {
        actionId: 'check-for-updates',
        title: 'Check for Updates…',
        keywords: 'update upgrade version about software check',
        icon: <RefreshCwIcon size={16} />,
      },
      ...(workspace.updateStatus?.state === 'downloaded'
        ? [
            {
              actionId: 'install-update',
              title: 'Restart to Install Update',
              subtitle: workspace.updateStatus.availableVersion
                ? `Version ${workspace.updateStatus.availableVersion}`
                : undefined,
              keywords: 'update install restart upgrade relaunch version',
              icon: <DownloadIcon size={16} />,
            },
          ]
        : []),
    ];

    const workspaceProfiles = workspace.profiles ?? [];
    const activeProfileId = workspace.activeProfile?.id;
    for (const profile of workspaceProfiles) {
      if (profile.id === activeProfileId) {
        continue;
      }
      actionDefs.push({
        id: `action-switch-profile-${profile.id}`,
        actionId: 'switch-profile',
        input: profile.id,
        title: `Switch to Profile: ${profile.name}`,
        subtitle: profile.isDefault ? 'Default profile' : 'Isolated session',
        meta:
          profile.openWindowCount > 0
            ? `${profile.openWindowCount} ${profile.openWindowCount === 1 ? 'window' : 'windows'}`
            : undefined,
        keywords: `profile switch ${profile.name} account session`,
        icon: <ProfileGlyph icon={profile.icon} size={16} />,
      });
    }

    const actionItems: CommandResultItem[] = [];
    for (const def of actionDefs) {
      const titleMatch = fuzzyMatch(normalizedQuery, def.title);
      const keywordMatch = !titleMatch ? fuzzyMatch(normalizedQuery, def.keywords) : null;
      if (normalizedQuery && !titleMatch && !keywordMatch) {
        continue;
      }
      actionItems.push({
        id: def.id ?? `action-${def.actionId}`,
        group: 'actions',
        title: def.title,
        subtitle: def.subtitle,
        meta: def.meta,
        shortcut: def.shortcut,
        icon: def.icon,
        matchIndices: titleMatch?.indices ?? [],
        score: titleMatch?.score ?? (keywordMatch ? keywordMatch.score * 0.65 : 0),
        request: {
          kind: 'action',
          actionId: def.actionId,
          ...(def.input ? { input: def.input } : {}),
        },
      });
    }
    if (normalizedQuery) {
      actionItems.sort((a, b) => b.score - a.score);
    }

    // 3. Navigate / Search URL & History
    const navItems: CommandResultItem[] = [];
    if (!effectiveCommandsOnly) {
      if (normalizedQuery) {
        if (looksLikeNavigableUrl(normalizedQuery)) {
          navItems.push({
            id: `nav-url-${normalizedQuery}`,
            group: 'navigate',
            title: `Open ${normalizedQuery}`,
            meta: 'Navigate',
            icon: <ArrowUpRightIcon size={16} />,
            matchIndices: [],
            score: 100,
            supportsOpenTargets: true,
            request: { kind: 'navigate', input: normalizedQuery },
          });
        }
        navItems.push({
          id: `nav-search-${normalizedQuery}`,
          group: 'navigate',
          title: `Search the web for “${normalizedQuery}”`,
          meta: 'Search',
          icon: <SearchIcon size={16} />,
          matchIndices: [],
          score: 80,
          supportsOpenTargets: true,
          request: { kind: 'search', input: normalizedQuery },
        });
      }

      const seenNavUrls = new Set<string>();
      if (remoteSuggestions && remoteSuggestions.length > 0) {
        for (const item of remoteSuggestions) {
          if (item.kind !== 'bookmark' && item.kind !== 'history') {
            continue;
          }
          const urlKey = item.url.toLowerCase();
          if (seenNavUrls.has(urlKey)) {
            continue;
          }
          seenNavUrls.add(urlKey);
          const titleMatch = fuzzyMatch(normalizedQuery, item.title);
          navItems.push({
            id: `remote-${item.id}`,
            group: 'navigate',
            title: item.title,
            subtitle: compactDomain(item.url),
            meta: item.badge ?? (item.kind === 'bookmark' ? 'Bookmark' : 'History'),
            icon:
              item.kind === 'bookmark' ? (
                <StarIcon size={16} filled />
              ) : (
                <HistoryIcon size={16} />
              ),
            matchIndices: titleMatch?.indices ?? [],
            score: item.score ?? 0,
            supportsOpenTargets: true,
            request: { kind: 'navigate', input: item.url },
          });
          if (seenNavUrls.size >= 6) {
            break;
          }
        }
      } else {
        const bookmarkAndHistory: CommandResultItem[] = [];
        for (const bm of bookmarks) {
          const host = compactDomain(bm.url);
          const titleMatch = fuzzyMatch(normalizedQuery, bm.title);
          const urlMatch = !titleMatch ? fuzzyMatch(normalizedQuery, bm.url) : null;
          if (normalizedQuery && !titleMatch && !urlMatch) {
            continue;
          }
          const urlKey = bm.url.toLowerCase();
          if (seenNavUrls.has(urlKey)) continue;
          seenNavUrls.add(urlKey);
          bookmarkAndHistory.push({
            id: `bookmark-${bm.id}`,
            group: 'navigate',
            title: bm.title,
            subtitle: host,
            meta: bm.folder ? bm.folder : 'Bookmark',
            icon: <StarIcon size={16} filled />,
            matchIndices: titleMatch?.indices ?? [],
            score: (titleMatch?.score ?? (urlMatch ? urlMatch.score * 0.85 : 0)) + 20,
            supportsOpenTargets: true,
            request: { kind: 'navigate', input: bm.url },
          });
        }
        for (const entry of history) {
          const urlKey = entry.url.toLowerCase();
          if (seenNavUrls.has(urlKey)) continue;
          const host = compactDomain(entry.url);
          const titleMatch = fuzzyMatch(normalizedQuery, entry.title);
          const urlMatch = !titleMatch ? fuzzyMatch(normalizedQuery, entry.url) : null;
          if (normalizedQuery && !titleMatch && !urlMatch) {
            continue;
          }
          if (!normalizedQuery && bookmarkAndHistory.length >= 4) {
            break;
          }
          seenNavUrls.add(urlKey);
          bookmarkAndHistory.push({
            id: `history-${entry.url}`,
            group: 'navigate',
            title: entry.title,
            subtitle: host,
            meta: 'History',
            icon: <HistoryIcon size={16} />,
            matchIndices: titleMatch?.indices ?? [],
            score: titleMatch?.score ?? (urlMatch ? urlMatch.score * 0.85 : 0),
            supportsOpenTargets: true,
            request: { kind: 'navigate', input: entry.url },
          });
        }
        if (normalizedQuery) {
          bookmarkAndHistory.sort((a, b) => b.score - a.score);
        }
        navItems.push(...bookmarkAndHistory.slice(0, 6));
      }
    }

    const built: CommandGroup[] = [];
    if (openItems.length > 0) {
      built.push({
        key: 'open',
        label: 'Open Panes & Tabs',
        items: normalizedQuery ? openItems.slice(0, 6) : openItems.slice(0, 5),
      });
    }
    if (navItems.length > 0 && normalizedQuery) {
      built.push({
        key: 'navigate',
        label: 'Navigate & Search',
        items: navItems,
      });
    }
    if (actionItems.length > 0) {
      built.push({
        key: 'actions',
        label: 'Actions',
        items: effectiveCommandsOnly || normalizedQuery ? actionItems : actionItems.slice(0, 5),
      });
    }
    if (navItems.length > 0 && !normalizedQuery) {
      built.push({
        key: 'navigate',
        label: 'Recent History',
        items: navItems,
      });
    }

    return built;
  }, [snapshot, effectiveCommandsOnly, normalizedQuery, remoteSuggestions]);

  const flatItems = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  );

  const clampedIndex = flatItems.length > 0 ? Math.min(selectedIndex, flatItems.length - 1) : 0;

  useEffect(() => {
    setSelectedIndex(0);
  }, [normalizedQuery, effectiveCommandsOnly]);

  useEffect(() => {
    const el = itemRefs.current[clampedIndex];
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [clampedIndex]);

  const runItem = (item: CommandResultItem | undefined, target: CommandOpenTarget = 'current'): void => {
    if (!item) {
      if (normalizedQuery) {
        bridge
          .execute({
            kind: looksLikeNavigableUrl(normalizedQuery) ? 'navigate' : 'search',
            input: normalizedQuery,
            target,
          })
          .catch((error) => {
            console.error('[tilde] command execute failed', error);
          });
      }
      return;
    }
    bridge
      .execute({
        ...item.request,
        target: item.supportsOpenTargets ? target : 'current',
      })
      .catch((error) => {
        console.error('[tilde] command execute failed', error);
      });
  };

  const handleClose = (): void => {
    bridge.close().catch((error) => {
      console.error('[tilde] command close failed', error);
    });
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const mod = event.metaKey || event.ctrlKey;
    if (event.key === 'ArrowDown' || (event.ctrlKey && event.key.toLowerCase() === 'n')) {
      event.preventDefault();
      if (flatItems.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % flatItems.length);
      }
      return;
    }
    if (event.key === 'ArrowUp' || (event.ctrlKey && event.key.toLowerCase() === 'p')) {
      event.preventDefault();
      if (flatItems.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
      }
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      if (flatItems.length > 0) {
        setSelectedIndex((prev) =>
          event.shiftKey
            ? (prev - 1 + flatItems.length) % flatItems.length
            : (prev + 1) % flatItems.length,
        );
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      let target: CommandOpenTarget = 'current';
      if (event.altKey) {
        target = 'floating';
      } else if (mod) {
        target = 'split';
      }
      runItem(flatItems[clampedIndex], target);
      return;
    }
    if (event.key === 'Backspace' && !query && commandsOnly) {
      event.preventDefault();
      setCommandsOnly(false);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      handleClose();
      return;
    }
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      handleClose();
    }
  };

  if (!mounted || !snapshot) {
    return null;
  }

  let runningIndex = 0;

  return (
    <div
      className={`cmd-backdrop${visualState === 'open' ? ' is-open' : ''}${visualState === 'closing' ? ' is-closing' : ''}`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
    >
      <SheetSurface
        className="cmd-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Tilde Command Bar"
      >
        <div className="cmd-input-row">
          <span className="cmd-input-icon" aria-hidden="true">
            {effectiveCommandsOnly ? <CommandIcon size={16} /> : <SearchIcon size={16} />}
          </span>
          {effectiveCommandsOnly ? <span className="cmd-mode-chip">Commands</span> : null}
          <input
            ref={inputRef}
            className="cmd-input"
            type="text"
            value={query}
            placeholder={
              effectiveCommandsOnly
                ? 'Type a command…'
                : 'Search panes, tabs, commands, or enter URL…'
            }
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            role="combobox"
            aria-expanded="true"
            aria-controls="tilde-command-listbox"
            aria-activedescendant={flatItems[clampedIndex]?.id}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
          />
        </div>

        <div
          id="tilde-command-listbox"
          className="cmd-results"
          role="listbox"
          aria-label="Command bar results"
        >
          {groups.length === 0 ? (
            <div className="cmd-empty">No matching panes, tabs, or commands</div>
          ) : (
            groups.map((group) => (
              <div key={group.key} className="cmd-group" role="group" aria-label={group.label}>
                <div className="cmd-group-header">{group.label}</div>
                {group.items.map((item) => {
                  const index = runningIndex;
                  runningIndex += 1;
                  const isSelected = index === clampedIndex;
                  const segments = splitHighlightSegments(item.title, item.matchIndices);

                  return (
                    <button
                      key={item.id}
                      id={item.id}
                      ref={(node) => {
                        itemRefs.current[index] = node;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`cmd-item${isSelected ? ' is-selected' : ''}`}
                      onPointerEnter={() => setSelectedIndex(index)}
                      onClick={(event) => {
                        const target: CommandOpenTarget = event.altKey
                          ? 'floating'
                          : event.metaKey || event.ctrlKey
                            ? 'split'
                            : 'current';
                        runItem(item, target);
                      }}
                    >
                      <span className="cmd-item__icon" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="cmd-item__body">
                        <span className="cmd-item__title">
                          {segments.map((segment, segIdx) =>
                            segment.highlighted ? (
                              <mark key={segIdx} className="cmd-match">
                                {segment.text}
                              </mark>
                            ) : (
                              <span key={segIdx}>{segment.text}</span>
                            ),
                          )}
                        </span>
                        {item.subtitle ? (
                          <span className="cmd-item__subtitle">{item.subtitle}</span>
                        ) : null}
                      </span>
                      <span className="cmd-item__meta">
                        {item.badge ? <span className="cmd-item__badge">{item.badge}</span> : null}
                        {item.meta ? <span>{item.meta}</span> : null}
                        {item.shortcut ? <span className="cmd-shortcut">{item.shortcut}</span> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </SheetSurface>
    </div>
  );
}
