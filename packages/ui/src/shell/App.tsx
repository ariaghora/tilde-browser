import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ClearBrowsingDataRequest,
  ClearBrowsingDataResult,
  CreateProfileInput,
  GeneratePasswordOptions,
  NeverSaveOriginEntry,
  PasswordEntrySummary,
  PermissionDecision,
  ProfileSummary,
  SavePasswordInput,
  SitePermissionEntry,
  SitePermissionKind,
  TildeSettingsPatch,
  TranslationLanguageOption,
  UpdatePasswordInput,
  UpdateProfileInput,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, hasInjectedShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import '../command/command.css';
import { CommandBar } from '../command/CommandBar';
import { TopTabBar } from './TopTabBar';
import { SideTabBar } from './SideTabBar';
import { PaneIsland } from './PaneIsland';
import { FloatingPaneIsland } from './FloatingPaneIsland';
import { Gutter } from './Gutter';
import { FindInPageBar, findBarStyleForPane } from './FindInPageBar';
import { SettingsModal, type SettingsSectionId } from './SettingsModal';
import { ClearBrowsingDataPanel } from './ClearBrowsingDataPanel';
import { TopPopoverHost } from './TopPopoverHost';

const SETTINGS_SECTIONS: ReadonlySet<SettingsSectionId> = new Set<SettingsSectionId>([
  'general',
  'profiles',
  'appearance',
  'privacy',
  'passwords',
  'permissions',
  'performance',
  'shortcuts',
  'about',
]);

function normalizeSettingsSection(section?: string | null): SettingsSectionId {
  if (section && SETTINGS_SECTIONS.has(section as SettingsSectionId)) {
    return section as SettingsSectionId;
  }
  return 'general';
}

function resolveActiveSite(
  state: WorkspaceSnapshot | null,
): { paneId: string | null; origin: string | null; host: string | null } {
  if (!state?.activePaneId) {
    return { paneId: null, origin: null, host: null };
  }
  const pane =
    state.panes.find((entry) => entry.id === state.activePaneId) ??
    (state.floatingPanes ?? []).find((entry) => entry.id === state.activePaneId) ??
    null;
  if (!pane?.url) {
    return { paneId: pane?.id ?? null, origin: null, host: null };
  }
  try {
    const parsed = new URL(pane.url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { paneId: pane.id, origin: parsed.origin, host: parsed.host };
    }
  } catch {
    // Internal or non-standard URL
  }
  return { paneId: pane.id, origin: null, host: null };
}

function countSleepingPanes(state: WorkspaceSnapshot | null): number {
  if (!state) {
    return 0;
  }
  const fromTabs = state.tabs.reduce((total, tab) => total + (tab.sleepingPaneCount ?? 0), 0);
  const fromPanes = state.panes.filter((pane) => Boolean(pane.isSleeping)).length;
  return Math.max(fromTabs, fromPanes);
}

export function App() {
  const bridge = getShellBridge();
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [editingPaneId, setEditingPaneId] = useState<string | null>(null);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [mockPermissions, setMockPermissions] = useState<SitePermissionEntry[]>([]);
  const [mockProfiles, setMockProfiles] = useState<ProfileSummary[]>([]);
  const [mockPasswords, setMockPasswords] = useState<PasswordEntrySummary[]>([]);
  const [mockNeverSaveOrigins, setMockNeverSaveOrigins] = useState<NeverSaveOriginEntry[]>([]);
  const [mockTranslationLanguages, setMockTranslationLanguages] = useState<TranslationLanguageOption[]>([]);
  const [mockSettingsSection, setMockSettingsSection] = useState<SettingsSectionId>('general');
  const [mockClearBusy, setMockClearBusy] = useState(false);
  const [mockClearResult, setMockClearResult] = useState<ClearBrowsingDataResult | null>(null);
  const lastFocusRequest = useRef<string | number | undefined>(undefined);
  const focusRequestSeen = useRef(false);
  const lastTabRenameRequest = useRef<string | number | undefined>(undefined);
  const tabRenameRequestSeen = useRef(false);
  const mockMode = !hasInjectedShellBridge();
  const reducedMotion = Boolean(state?.settings?.reducedMotion);
  const resolvedTheme = state?.resolvedTheme;

  useLayoutEffect(() => {
    tagDocumentRuntime();
  }, []);

  useEffect(() => {
    let alive = true;
    const shellBridge = getShellBridge();
    shellBridge
      .getState()
      .then((next) => {
        if (alive) {
          setState(next);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read workspace state', error);
      });
    const unsubscribe = shellBridge.onStateChange((next) => {
      if (alive) {
        setState(next);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    return syncDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    if (reducedMotion) {
      document.documentElement.dataset.reducedMotion = 'true';
    } else {
      delete document.documentElement.dataset.reducedMotion;
    }
    return () => {
      delete document.documentElement.dataset.reducedMotion;
    };
  }, [reducedMotion]);

  const refreshMockPermissions = useCallback(async (): Promise<void> => {
    if (!mockMode || !bridge.listSitePermissions) {
      return;
    }
    try {
      const entries = await bridge.listSitePermissions();
      setMockPermissions(Array.isArray(entries) ? entries : []);
    } catch (error) {
      console.error('[tilde] failed to list site permissions', error);
    }
  }, [bridge, mockMode]);

  const refreshMockProfiles = useCallback(async (): Promise<void> => {
    if (!mockMode || !bridge.listProfiles) {
      return;
    }
    try {
      const entries = await bridge.listProfiles();
      if (Array.isArray(entries)) {
        setMockProfiles(entries);
      }
    } catch (error) {
      console.error('[tilde] failed to list profiles', error);
    }
  }, [bridge, mockMode]);

  const refreshMockPasswords = useCallback(async (): Promise<void> => {
    if (!mockMode) {
      return;
    }
    try {
      const [entries, neverOrigins] = await Promise.all([
        bridge.listPasswords ? bridge.listPasswords() : Promise.resolve(null),
        bridge.listNeverSavePasswordOrigins
          ? bridge.listNeverSavePasswordOrigins()
          : Promise.resolve(null),
      ]);
      if (Array.isArray(entries)) {
        setMockPasswords(entries);
      }
      if (Array.isArray(neverOrigins)) {
        setMockNeverSaveOrigins(neverOrigins);
      }
    } catch (error) {
      console.error('[tilde] failed to list mock passwords', error);
    }
  }, [bridge, mockMode]);

  const refreshMockTranslationLanguages = useCallback(async (): Promise<void> => {
    if (!mockMode || !bridge.listTranslationLanguages) {
      return;
    }
    try {
      const items = await bridge.listTranslationLanguages();
      if (Array.isArray(items) && items.length > 0) {
        setMockTranslationLanguages(items);
      }
    } catch (error) {
      console.error('[tilde] failed to list mock translation languages', error);
    }
  }, [bridge, mockMode]);

  useEffect(() => {
    if (!mockMode || !state?.settingsOpen) {
      return;
    }
    if (state.settingsSection) {
      setMockSettingsSection(normalizeSettingsSection(state.settingsSection));
    }
    void refreshMockPermissions();
    void refreshMockProfiles();
    void refreshMockPasswords();
    void refreshMockTranslationLanguages();
  }, [
    mockMode,
    state?.settingsOpen,
    state?.settingsSection,
    state?.activeProfile?.id,
    refreshMockPermissions,
    refreshMockProfiles,
    refreshMockPasswords,
    refreshMockTranslationLanguages,
  ]);

  const urlFocusRequestId = state?.urlFocusRequestId;
  const activePaneId = state?.activePaneId;
  const tabRenameRequestId = state?.tabRenameRequestId;
  const tabRenameTargetId = state?.tabRenameTargetId;
  const activeTabId = state?.activeTabId;
  const autoHideElectron = !mockMode && Boolean(state?.paneHeaderAutoHide);
  const activeIsFloating = Boolean(
    activePaneId && (state?.floatingPanes ?? []).some((pane) => pane.id === activePaneId),
  );

  useEffect(() => {
    if (autoHideElectron && editingPaneId !== null) {
      setEditingPaneId(null);
    }
  }, [autoHideElectron, editingPaneId]);

  useEffect(() => {
    if (urlFocusRequestId === undefined) {
      return;
    }
    const shouldEditInChrome = !autoHideElectron && (!activeIsFloating || mockMode);
    if (!focusRequestSeen.current) {
      focusRequestSeen.current = true;
      lastFocusRequest.current = urlFocusRequestId;
      if (activePaneId && shouldEditInChrome) {
        setEditingPaneId(activePaneId);
      }
      return;
    }
    if (urlFocusRequestId !== lastFocusRequest.current) {
      lastFocusRequest.current = urlFocusRequestId;
      if (activePaneId && shouldEditInChrome) {
        setEditingPaneId(activePaneId);
      }
    }
  }, [urlFocusRequestId, activePaneId, autoHideElectron, activeIsFloating, mockMode]);

  useEffect(() => {
    if (!editingPaneId || !state) {
      return;
    }
    const exists =
      state.panes.some((pane) => pane.id === editingPaneId) ||
      (state.floatingPanes ?? []).some((pane) => pane.id === editingPaneId);
    if (!exists) {
      setEditingPaneId(null);
    }
  }, [editingPaneId, state]);

  useEffect(() => {
    if (tabRenameRequestId === undefined) {
      return;
    }
    const targetTabId = tabRenameTargetId || activeTabId;
    if (!tabRenameRequestSeen.current) {
      tabRenameRequestSeen.current = true;
      lastTabRenameRequest.current = tabRenameRequestId;
      if (targetTabId) {
        setRenamingTabId(targetTabId);
      }
      return;
    }
    if (tabRenameRequestId !== lastTabRenameRequest.current) {
      lastTabRenameRequest.current = tabRenameRequestId;
      if (targetTabId) {
        setRenamingTabId(targetTabId);
      }
    }
  }, [tabRenameRequestId, tabRenameTargetId, activeTabId]);

  useEffect(() => {
    if (!renamingTabId || !state) {
      return;
    }
    if (!state.tabs.some((tab) => tab.id === renamingTabId)) {
      setRenamingTabId(null);
    }
  }, [renamingTabId, state]);

  // Wake Tilde's docking overlay when an external URL is dragged onto shell chrome
  // (tab bar, pane headers, gutters, or window edge insets). Ignores internal tab drags.
  useEffect(() => {
    const isExternalUrlDrag = (dt: DataTransfer | null): boolean => {
      if (!dt || !dt.types) return false;
      const types = Array.from(dt.types);
      if (types.includes('text/tilde-tab-id')) return false;
      return types.includes('text/uri-list') || types.includes('URL') || types.includes('text/x-moz-url');
    };
    const resolveDropEffect = (dt: DataTransfer | null, altKey: boolean): 'copy' | 'link' | 'move' => {
      const allowed = dt?.effectAllowed ?? 'all';
      const unrestricted =
        !allowed || allowed === 'all' || allowed === 'uninitialized' || allowed === 'none';
      const allowsCopy =
        unrestricted ||
        allowed === 'copy' ||
        allowed === 'copyLink' ||
        allowed === 'copyMove';
      const allowsLink =
        unrestricted ||
        allowed === 'link' ||
        allowed === 'copyLink' ||
        allowed === 'linkMove';
      if (altKey && allowsCopy) return 'copy';
      if (allowsLink) return 'link';
      if (allowsCopy) return 'copy';
      return 'move';
    };
    const handleShellDrag = (event: DragEvent): void => {
      if (!isExternalUrlDrag(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = resolveDropEffect(event.dataTransfer, event.altKey);
      }
      invoke(
        bridge.startLinkDrag?.({
          pointerX: event.clientX,
          pointerY: event.clientY,
          altPressed: event.altKey,
          isExternal: true,
        }),
      );
    };
    const handleShellDrop = (event: DragEvent): void => {
      if (!isExternalUrlDrag(event.dataTransfer)) return;
      event.preventDefault();
      const uriList = event.dataTransfer?.getData('text/uri-list') || '';
      const plainText = event.dataTransfer?.getData('text/plain') || '';
      invoke(
        bridge.endLinkDrag?.(true, {
          uriList,
          plainText,
          pointerX: event.clientX,
          pointerY: event.clientY,
          altPressed: event.altKey,
        }),
      );
    };
    window.addEventListener('dragenter', handleShellDrag, false);
    window.addEventListener('dragover', handleShellDrag, false);
    window.addEventListener('drop', handleShellDrop, false);
    return () => {
      window.removeEventListener('dragenter', handleShellDrag, false);
      window.removeEventListener('dragover', handleShellDrag, false);
      window.removeEventListener('drop', handleShellDrop, false);
    };
  }, [bridge]);

  const handleStartUrlEdit = (paneId: string): void => {
    setEditingPaneId(paneId);
  };

  const handleStopUrlEdit = (): void => {
    setEditingPaneId(null);
  };

  const activeSite = useMemo(() => resolveActiveSite(state), [state]);

  const handleCloseSettings = useCallback((): void => {
    invoke(bridge.closeSettings?.());
  }, [bridge]);

  const handleUpdateSettings = useCallback(
    async (patch: TildeSettingsPatch): Promise<void> => {
      await bridge.updateSettings?.(patch);
    },
    [bridge],
  );

  const handleResetSettings = useCallback(async (): Promise<void> => {
    await bridge.resetSettings?.();
  }, [bridge]);

  const handlePickDownloadDir = useCallback(async (): Promise<string | null> => {
    return (await bridge.pickDownloadDirectory?.()) ?? null;
  }, [bridge]);

  const handleSetSitePermission = useCallback(
    async (
      origin: string,
      permission: SitePermissionKind,
      decision: PermissionDecision,
    ): Promise<void> => {
      await bridge.setSitePermission?.(origin, permission, decision);
      await refreshMockPermissions();
    },
    [bridge, refreshMockPermissions],
  );

  const handleRevokeSitePermission = useCallback(
    async (origin: string, permission: SitePermissionKind): Promise<void> => {
      await bridge.setSitePermission?.(origin, permission, 'ask');
      await refreshMockPermissions();
    },
    [bridge, refreshMockPermissions],
  );

  const handleClearAllPermissions = useCallback(async (): Promise<void> => {
    await bridge.clearSitePermissions?.();
    await refreshMockPermissions();
  }, [bridge, refreshMockPermissions]);

  const handleClearCurrentSiteData = useCallback(
    async (origin: string): Promise<void> => {
      const result = await bridge.clearSiteData?.(origin, activeSite.paneId ?? undefined);
      if (result && !result.ok) {
        throw new Error(result.error || 'Could not clear site data');
      }
      await refreshMockPermissions();
    },
    [bridge, activeSite.paneId, refreshMockPermissions],
  );

  const handleClearBrowsingData = useCallback(
    async (request: ClearBrowsingDataRequest): Promise<void> => {
      setMockClearBusy(true);
      try {
        const result = await bridge.clearBrowsingData?.(request);
        setMockClearResult(
          result ?? {
            ok: true,
            clearedHistoryCount: 0,
            clearedDownloadsCount: 0,
            clearedOrigins: [],
          },
        );
        if (request.categories.permissions) {
          await refreshMockPermissions();
        }
      } catch (error) {
        setMockClearResult({
          ok: false,
          clearedHistoryCount: 0,
          clearedDownloadsCount: 0,
          clearedOrigins: [],
          error: error instanceof Error ? error.message : 'Failed to clear browsing data',
        });
      } finally {
        setMockClearBusy(false);
      }
    },
    [bridge, refreshMockPermissions],
  );

  const handleSleepInactivePanesNow = useCallback(async (): Promise<void> => {
    await bridge.sleepInactivePanesNow?.();
  }, [bridge]);

  const handleCreateProfile = useCallback(
    async (input: CreateProfileInput): Promise<ProfileSummary | void> => {
      const created = await bridge.createProfile?.(input);
      await refreshMockProfiles();
      return created;
    },
    [bridge, refreshMockProfiles],
  );

  const handleUpdateProfile = useCallback(
    async (profileId: string, patch: UpdateProfileInput): Promise<ProfileSummary | void> => {
      const updated = await bridge.updateProfile?.(profileId, patch);
      await refreshMockProfiles();
      return updated;
    },
    [bridge, refreshMockProfiles],
  );

  const handleDeleteProfile = useCallback(
    async (profileId: string): Promise<boolean | void> => {
      const deleted = await bridge.deleteProfile?.(profileId);
      await refreshMockProfiles();
      return deleted;
    },
    [bridge, refreshMockProfiles],
  );

  const handleOpenProfileWindow = useCallback(
    async (profileId: string): Promise<void> => {
      await bridge.openProfileWindow?.(profileId);
      await refreshMockProfiles();
    },
    [bridge, refreshMockProfiles],
  );

  const handleCheckForUpdates = useCallback(() => {
    return bridge.checkForUpdates?.();
  }, [bridge]);

  const handleQuitAndInstallUpdate = useCallback(() => {
    return bridge.quitAndInstallUpdate?.();
  }, [bridge]);

  const handleCancelUpdateDownload = useCallback(() => {
    return bridge.cancelUpdateDownload?.();
  }, [bridge]);

  const handleSavePassword = useCallback(
    async (input: SavePasswordInput) => {
      const saved = await bridge.savePassword?.(input);
      await refreshMockPasswords();
      return saved;
    },
    [bridge, refreshMockPasswords],
  );

  const handleUpdatePassword = useCallback(
    async (id: string, patch: UpdatePasswordInput) => {
      const updated = await bridge.updatePassword?.(id, patch);
      await refreshMockPasswords();
      return updated;
    },
    [bridge, refreshMockPasswords],
  );

  const handleDeletePassword = useCallback(
    async (id: string) => {
      const deleted = await bridge.deletePassword?.(id);
      await refreshMockPasswords();
      return deleted;
    },
    [bridge, refreshMockPasswords],
  );

  const handleRevealPassword = useCallback(
    (id: string) => bridge.revealPassword?.(id),
    [bridge],
  );

  const handleCopyPassword = useCallback(
    (id: string) => bridge.copyPassword?.(id),
    [bridge],
  );

  const handleGeneratePassword = useCallback(
    (options?: GeneratePasswordOptions) => bridge.generatePassword?.(options),
    [bridge],
  );

  const handleRemoveNeverSavePasswordOrigin = useCallback(
    async (origin: string) => {
      const removed = await bridge.removeNeverSavePasswordOrigin?.(origin);
      await refreshMockPasswords();
      return removed;
    },
    [bridge, refreshMockPasswords],
  );

  const handleImportPasswordsCsv = useCallback(async () => {
    const result = await bridge.importPasswordsCsv?.();
    if (result?.ok) {
      await refreshMockPasswords();
    }
    return result;
  }, [bridge, refreshMockPasswords]);

  const handleExportPasswordsCsv = useCallback(
    () => bridge.exportPasswordsCsv?.(),
    [bridge],
  );

  if (!state) {
    return <div className="app-root" data-focused="true" aria-busy="true" />;
  }

  const floatingPanes = state.floatingPanes ?? [];
  const findState = state.findInPage?.open ? state.findInPage : null;
  const findTargetTiled = findState
    ? state.panes.find((pane) => pane.id === findState.paneId) ?? null
    : null;
  const findTargetFloating = findState
    ? floatingPanes.find((pane) => pane.id === findState.paneId) ?? null
    : null;
  const findTargetPane = findTargetTiled ?? findTargetFloating;
  // In Electron (`!mockMode`), the main process hosts `index.html#find-bar` in a
  // dedicated top-layer WebContentsView above all pane views so it is never occluded.
  const showShellFindBar = Boolean(findState && findTargetPane && mockMode);
  const showMockSettingsModal = Boolean(mockMode && state.settingsOpen && state.settings);

  return (
    <div
      className="app-root"
      data-focused={state.windowFocused ? 'true' : 'false'}
      data-fullscreen={state.isFullScreen ? 'true' : 'false'}
      data-tab-bar={state.tabBarMode}
      data-reduced-motion={reducedMotion ? 'true' : undefined}
    >
      {state.tabBarMode === 'top' ? (
        <TopTabBar
          state={state}
          bridge={bridge}
          renamingTabId={renamingTabId}
          onClearRenamingTab={() => setRenamingTabId(null)}
        />
      ) : null}
      {state.tabBarMode === 'side' ? (
        <SideTabBar
          state={state}
          bridge={bridge}
          renamingTabId={renamingTabId}
          onClearRenamingTab={() => setRenamingTabId(null)}
        />
      ) : null}
      <div className="workspace-layer">
        {state.panes.map((pane) => (
          <PaneIsland
            key={pane.id}
            pane={pane}
            bridge={bridge}
            workspace={state}
            editingUrl={editingPaneId === pane.id}
            onStartUrlEdit={handleStartUrlEdit}
            onStopUrlEdit={handleStopUrlEdit}
            mockMode={mockMode}
            autoHide={state.paneHeaderAutoHide}
            dragActive={Boolean(state.dragActive)}
          />
        ))}
        {state.gutters.map((gutter) => (
          <Gutter key={gutter.splitPath} gutter={gutter} bridge={bridge} />
        ))}
      </div>
      {mockMode && floatingPanes.length > 0 ? (
        <div className="floating-layer">
          {floatingPanes.map((pane) => (
            <FloatingPaneIsland
              key={pane.id}
              pane={pane}
              bridge={bridge}
              workspace={state}
              editingUrl={editingPaneId === pane.id}
              onStartUrlEdit={handleStartUrlEdit}
              onStopUrlEdit={handleStopUrlEdit}
              mockMode={mockMode}
            />
          ))}
        </div>
      ) : null}
      {showShellFindBar && findState && findTargetPane ? (
        <FindInPageBar
          find={findState}
          bridge={bridge}
          style={findBarStyleForPane(
            findTargetPane,
            state.paneHeaderAutoHide,
            state.windowSize.width,
            Boolean(findTargetFloating),
          )}
        />
      ) : null}
      {mockMode ? <TopPopoverHost bridge={bridge} standalone={false} /> : null}
      {showMockSettingsModal && state.settings ? (
        <SettingsModal
          open
          settings={state.settings}
          currentTabBarMode={state.tabBarMode}
          currentPaneHeaderAutoHide={state.paneHeaderAutoHide}
          activeSection={mockSettingsSection}
          onSectionChange={setMockSettingsSection}
          onClose={handleCloseSettings}
          onUpdateSettings={handleUpdateSettings}
          onResetSettings={handleResetSettings}
          onPickDownloadDir={handlePickDownloadDir}
          clearDataSlot={
            <ClearBrowsingDataPanel
              embedded
              initialHost={activeSite.host ?? undefined}
              busy={mockClearBusy}
              lastResult={mockClearResult}
              onClear={handleClearBrowsingData}
            />
          }
          currentSiteOrigin={activeSite.origin}
          currentSiteLabel={activeSite.host}
          onClearCurrentSiteData={handleClearCurrentSiteData}
          permissions={mockPermissions}
          onSetSitePermission={handleSetSitePermission}
          onRevokeSitePermission={handleRevokeSitePermission}
          onClearAllPermissions={handleClearAllPermissions}
          onSleepInactivePanesNow={handleSleepInactivePanesNow}
          sleepingPaneCount={countSleepingPanes(state)}
          profiles={mockProfiles.length > 0 ? mockProfiles : (state.profiles ?? [])}
          activeProfileId={state.activeProfile?.id ?? null}
          activeProfileName={state.activeProfile?.name ?? null}
          onCreateProfile={handleCreateProfile}
          onUpdateProfile={handleUpdateProfile}
          onDeleteProfile={handleDeleteProfile}
          onOpenProfileWindow={handleOpenProfileWindow}
          updateStatus={state.updateStatus ?? null}
          onCheckForUpdates={handleCheckForUpdates}
          onQuitAndInstallUpdate={handleQuitAndInstallUpdate}
          onCancelUpdateDownload={
            bridge.cancelUpdateDownload ? handleCancelUpdateDownload : undefined
          }
          passwords={mockPasswords}
          neverSavePasswordOrigins={mockNeverSaveOrigins}
          onSavePassword={bridge.savePassword ? handleSavePassword : undefined}
          onUpdatePassword={bridge.updatePassword ? handleUpdatePassword : undefined}
          onDeletePassword={bridge.deletePassword ? handleDeletePassword : undefined}
          onRevealPassword={bridge.revealPassword ? handleRevealPassword : undefined}
          onCopyPassword={bridge.copyPassword ? handleCopyPassword : undefined}
          onGeneratePassword={bridge.generatePassword ? handleGeneratePassword : undefined}
          onRemoveNeverSavePasswordOrigin={
            bridge.removeNeverSavePasswordOrigin ? handleRemoveNeverSavePasswordOrigin : undefined
          }
          onImportPasswordsCsv={bridge.importPasswordsCsv ? handleImportPasswordsCsv : undefined}
          onExportPasswordsCsv={bridge.exportPasswordsCsv ? handleExportPasswordsCsv : undefined}
          translationLanguages={mockTranslationLanguages}
        />
      ) : null}
      {mockMode ? <CommandBar /> : null}
    </div>
  );
}
