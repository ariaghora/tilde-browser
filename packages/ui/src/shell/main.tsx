import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../primitives/primitives.css';
import '../shared/shared.css';
import './shell.css';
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
  ResolvedTheme,
  TildeSettings,
  TildeSettingsPatch,
  TranslationLanguageOption,
  UpdatePasswordInput,
  UpdateProfileInput,
  UpdateStatusSnapshot,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, hasInjectedShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { applyDocumentTheme, resolveThemePreference, syncDocumentTheme } from '../shared/theme';
import { App } from './App';
import { FloatingPaneHeaderApp } from './FloatingPaneHeader';
import { FloatingPaneChromeApp } from './FloatingPaneChrome';
import { FindInPageHostApp } from './FindInPageBar';
import { ExtensionsManagerHostApp } from './ExtensionsControl';
import { SwipeIndicatorHostApp } from './SwipeGestureOverlay';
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

function SettingsHostApp() {
  const bridge = useMemo(() => (window as Partial<Window>).tilde ?? getShellBridge(), []);
  const mockMode = !hasInjectedShellBridge();
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [directSettings, setDirectSettings] = useState<TildeSettings | null>(null);
  const [directUpdateStatus, setDirectUpdateStatus] = useState<UpdateStatusSnapshot | null>(null);
  const [permissions, setPermissions] = useState<SitePermissionEntry[]>([]);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [passwords, setPasswords] = useState<PasswordEntrySummary[]>([]);
  const [neverSavePasswordOrigins, setNeverSavePasswordOrigins] = useState<NeverSaveOriginEntry[]>([]);
  const [translationLanguages, setTranslationLanguages] = useState<TranslationLanguageOption[]>([]);
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('general');
  const [clearBusy, setClearBusy] = useState(false);
  const [clearResult, setClearResult] = useState<ClearBrowsingDataResult | null>(null);
  const [mockOpen, setMockOpen] = useState(true);
  const lastRemoteSectionRef = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'settings';
  }, []);

  const refreshPermissions = useCallback(async (): Promise<void> => {
    if (!bridge.listSitePermissions) {
      return;
    }
    try {
      const entries = await bridge.listSitePermissions();
      setPermissions(Array.isArray(entries) ? entries : []);
    } catch (error) {
      console.error('[tilde] failed to list site permissions', error);
    }
  }, [bridge]);

  const refreshProfiles = useCallback(async (): Promise<void> => {
    if (!bridge.listProfiles) {
      return;
    }
    try {
      const entries = await bridge.listProfiles();
      if (Array.isArray(entries)) {
        setProfiles(entries);
      }
    } catch (error) {
      console.error('[tilde] failed to list profiles', error);
    }
  }, [bridge]);

  const refreshPasswords = useCallback(async (): Promise<void> => {
    try {
      const [entries, neverOrigins] = await Promise.all([
        bridge.listPasswords ? bridge.listPasswords() : Promise.resolve(null),
        bridge.listNeverSavePasswordOrigins
          ? bridge.listNeverSavePasswordOrigins()
          : Promise.resolve(null),
      ]);
      if (Array.isArray(entries)) {
        setPasswords(entries);
      }
      if (Array.isArray(neverOrigins)) {
        setNeverSavePasswordOrigins(neverOrigins);
      }
    } catch (error) {
      console.error('[tilde] failed to list passwords', error);
    }
  }, [bridge]);

  const refreshTranslationLanguages = useCallback(async (): Promise<void> => {
    if (!bridge.listTranslationLanguages) {
      return;
    }
    try {
      const items = await bridge.listTranslationLanguages();
      if (Array.isArray(items) && items.length > 0) {
        setTranslationLanguages(items);
      }
    } catch (error) {
      console.error('[tilde] failed to list translation languages', error);
    }
  }, [bridge]);

  useEffect(() => {
    let alive = true;
    bridge
      .getState()
      .then((next) => {
        if (!alive) return;
        setState(next);
        if (Array.isArray(next.profiles)) {
          setProfiles(next.profiles);
        }
        if (next.settingsSection && next.settingsSection !== lastRemoteSectionRef.current) {
          lastRemoteSectionRef.current = next.settingsSection;
          setActiveSection(normalizeSettingsSection(next.settingsSection));
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read settings workspace state', error);
      });

    bridge
      .getSettings?.()
      .then((nextSettings) => {
        if (alive && nextSettings) {
          setDirectSettings(nextSettings);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read settings', error);
      });

    bridge
      .getUpdateStatus?.()
      .then((nextStatus) => {
        if (alive && nextStatus) {
          setDirectUpdateStatus(nextStatus);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read update status', error);
      });

    const unsubscribe = bridge.onStateChange((next) => {
      if (!alive) return;
      setState(next);
      if (Array.isArray(next.profiles)) {
        setProfiles(next.profiles);
      }
      if (next.settingsSection && next.settingsSection !== lastRemoteSectionRef.current) {
        lastRemoteSectionRef.current = next.settingsSection;
        setActiveSection(normalizeSettingsSection(next.settingsSection));
      }
    });

    return () => {
      alive = false;
      unsubscribe();
    };
  }, [bridge]);

  const isOpen = mockMode ? mockOpen : (state?.settingsOpen ?? true);
  const settings = state?.settings ?? directSettings;
  const reducedMotion = Boolean(settings?.reducedMotion);
  const resolvedTheme: ResolvedTheme | undefined =
    state?.resolvedTheme ??
    (settings?.theme ? resolveThemePreference(settings.theme) : undefined);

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

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    void refreshPermissions();
    void refreshProfiles();
    void refreshPasswords();
    void refreshTranslationLanguages();
  }, [
    isOpen,
    state?.activeProfile?.id,
    refreshPermissions,
    refreshProfiles,
    refreshPasswords,
    refreshTranslationLanguages,
  ]);

  const activeSite = useMemo(() => resolveActiveSite(state), [state]);

  const handleClose = useCallback((): void => {
    if (mockMode) {
      setMockOpen(false);
    }
    invoke(bridge.closeSettings?.());
  }, [bridge, mockMode]);

  const handleUpdateSettings = useCallback(
    async (patch: TildeSettingsPatch): Promise<void> => {
      const updated = await bridge.updateSettings?.(patch);
      if (updated) {
        setDirectSettings(updated);
      }
    },
    [bridge],
  );

  const handleResetSettings = useCallback(async (): Promise<void> => {
    const reset = await bridge.resetSettings?.();
    if (reset) {
      setDirectSettings(reset);
    }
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
      await refreshPermissions();
    },
    [bridge, refreshPermissions],
  );

  const handleRevokeSitePermission = useCallback(
    async (origin: string, permission: SitePermissionKind): Promise<void> => {
      await bridge.setSitePermission?.(origin, permission, 'ask');
      await refreshPermissions();
    },
    [bridge, refreshPermissions],
  );

  const handleClearAllPermissions = useCallback(async (): Promise<void> => {
    await bridge.clearSitePermissions?.();
    await refreshPermissions();
  }, [bridge, refreshPermissions]);

  const handleClearCurrentSiteData = useCallback(
    async (origin: string): Promise<void> => {
      const result = await bridge.clearSiteData?.(origin, activeSite.paneId ?? undefined);
      if (result && !result.ok) {
        throw new Error(result.error || 'Could not clear site data');
      }
      await refreshPermissions();
    },
    [bridge, activeSite.paneId, refreshPermissions],
  );

  const handleClearBrowsingData = useCallback(
    async (request: ClearBrowsingDataRequest): Promise<void> => {
      setClearBusy(true);
      try {
        const result = await bridge.clearBrowsingData?.(request);
        setClearResult(
          result ?? {
            ok: true,
            clearedHistoryCount: 0,
            clearedDownloadsCount: 0,
            clearedOrigins: [],
          },
        );
        if (request.categories.permissions) {
          await refreshPermissions();
        }
      } catch (error) {
        setClearResult({
          ok: false,
          clearedHistoryCount: 0,
          clearedDownloadsCount: 0,
          clearedOrigins: [],
          error: error instanceof Error ? error.message : 'Failed to clear browsing data',
        });
      } finally {
        setClearBusy(false);
      }
    },
    [bridge, refreshPermissions],
  );

  const handleSleepInactivePanesNow = useCallback(async (): Promise<void> => {
    await bridge.sleepInactivePanesNow?.();
  }, [bridge]);

  const handleCreateProfile = useCallback(
    async (input: CreateProfileInput): Promise<ProfileSummary | void> => {
      const created = await bridge.createProfile?.(input);
      await refreshProfiles();
      return created;
    },
    [bridge, refreshProfiles],
  );

  const handleUpdateProfile = useCallback(
    async (profileId: string, patch: UpdateProfileInput): Promise<ProfileSummary | void> => {
      const updated = await bridge.updateProfile?.(profileId, patch);
      await refreshProfiles();
      return updated;
    },
    [bridge, refreshProfiles],
  );

  const handleDeleteProfile = useCallback(
    async (profileId: string): Promise<boolean | void> => {
      const deleted = await bridge.deleteProfile?.(profileId);
      await refreshProfiles();
      return deleted;
    },
    [bridge, refreshProfiles],
  );

  const handleOpenProfileWindow = useCallback(
    async (profileId: string): Promise<void> => {
      await bridge.openProfileWindow?.(profileId);
      await refreshProfiles();
    },
    [bridge, refreshProfiles],
  );

  const handleCheckForUpdates = useCallback(async (): Promise<UpdateStatusSnapshot | void> => {
    const next = await bridge.checkForUpdates?.();
    if (next) {
      setDirectUpdateStatus(next);
    }
    return next;
  }, [bridge]);

  const handleQuitAndInstallUpdate = useCallback(async (): Promise<boolean | void> => {
    return await bridge.quitAndInstallUpdate?.();
  }, [bridge]);

  const handleCancelUpdateDownload = useCallback(async (): Promise<boolean | void> => {
    const cancelled = await bridge.cancelUpdateDownload?.();
    if (cancelled) {
      const next = await bridge.getUpdateStatus?.();
      if (next) {
        setDirectUpdateStatus(next);
      }
    }
    return cancelled;
  }, [bridge]);

  const handleSavePassword = useCallback(
    async (input: SavePasswordInput) => {
      const saved = await bridge.savePassword?.(input);
      await refreshPasswords();
      return saved;
    },
    [bridge, refreshPasswords],
  );

  const handleUpdatePassword = useCallback(
    async (id: string, patch: UpdatePasswordInput) => {
      const updated = await bridge.updatePassword?.(id, patch);
      await refreshPasswords();
      return updated;
    },
    [bridge, refreshPasswords],
  );

  const handleDeletePassword = useCallback(
    async (id: string) => {
      const deleted = await bridge.deletePassword?.(id);
      await refreshPasswords();
      return deleted;
    },
    [bridge, refreshPasswords],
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
      await refreshPasswords();
      return removed;
    },
    [bridge, refreshPasswords],
  );

  const handleImportPasswordsCsv = useCallback(async () => {
    const result = await bridge.importPasswordsCsv?.();
    if (result?.ok) {
      await refreshPasswords();
    }
    return result;
  }, [bridge, refreshPasswords]);

  const handleExportPasswordsCsv = useCallback(
    () => bridge.exportPasswordsCsv?.(),
    [bridge],
  );

  if (!settings) {
    return null;
  }

  return (
    <SettingsModal
      open={isOpen}
      settings={settings}
      currentTabBarMode={state?.tabBarMode}
      currentPaneHeaderAutoHide={state?.paneHeaderAutoHide}
      activeSection={activeSection}
      onSectionChange={setActiveSection}
      onClose={handleClose}
      onUpdateSettings={handleUpdateSettings}
      onResetSettings={handleResetSettings}
      onPickDownloadDir={handlePickDownloadDir}
      clearDataSlot={
        <ClearBrowsingDataPanel
          embedded
          initialHost={activeSite.host ?? undefined}
          busy={clearBusy}
          lastResult={clearResult}
          onClear={handleClearBrowsingData}
        />
      }
      currentSiteOrigin={activeSite.origin}
      currentSiteLabel={activeSite.host}
      onClearCurrentSiteData={handleClearCurrentSiteData}
      permissions={permissions}
      onSetSitePermission={handleSetSitePermission}
      onRevokeSitePermission={handleRevokeSitePermission}
      onClearAllPermissions={handleClearAllPermissions}
      onSleepInactivePanesNow={handleSleepInactivePanesNow}
      sleepingPaneCount={countSleepingPanes(state)}
      profiles={profiles.length > 0 ? profiles : (state?.profiles ?? [])}
      activeProfileId={state?.activeProfile?.id ?? null}
      activeProfileName={state?.activeProfile?.name ?? null}
      onCreateProfile={handleCreateProfile}
      onUpdateProfile={handleUpdateProfile}
      onDeleteProfile={handleDeleteProfile}
      onOpenProfileWindow={handleOpenProfileWindow}
      updateStatus={state?.updateStatus ?? directUpdateStatus}
      onCheckForUpdates={handleCheckForUpdates}
      onQuitAndInstallUpdate={handleQuitAndInstallUpdate}
      onCancelUpdateDownload={bridge.cancelUpdateDownload ? handleCancelUpdateDownload : undefined}
      passwords={passwords}
      neverSavePasswordOrigins={neverSavePasswordOrigins}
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
      translationLanguages={translationLanguages}
    />
  );
}

function TopPopoverEntrypoint() {
  const bridge = useMemo(() => getShellBridge(), []);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme | undefined>(undefined);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'top-popover';
  }, []);

  useEffect(() => {
    let alive = true;
    const syncFromWorkspace = (next: WorkspaceSnapshot | null): void => {
      if (!alive) return;
      setResolvedTheme(next?.resolvedTheme);
      if (next?.settings?.reducedMotion) {
        document.documentElement.dataset.reducedMotion = 'true';
      } else {
        delete document.documentElement.dataset.reducedMotion;
      }
    };
    bridge.getState().then(syncFromWorkspace).catch(() => undefined);
    const unsubscribe = bridge.onStateChange(syncFromWorkspace);
    return () => {
      alive = false;
      unsubscribe();
      delete document.documentElement.dataset.reducedMotion;
    };
  }, [bridge]);

  useEffect(() => {
    return syncDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  return <TopPopoverHost bridge={bridge} />;
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde shell: missing #root element');
}

applyDocumentTheme();

// The same bundle serves the auto-hide titlebar view (`index.html#pane-header`),
// each floating pane's chrome/rim view (`index.html#floating-pane=<id>`),
// the standalone Find in Page host (`index.html#find-bar`),
// the top-layer Extensions Manager host (`index.html#extensions-manager`),
// the top-layer trackpad swipe edge-chevron host (`index.html#swipe-indicator`),
// the top-layer Settings modal host (`index.html#settings`),
// and the unified top-layer Popover & HUD host (`index.html#top-popover`).
const hash = window.location.hash;
if (hash === '#settings') {
  document.documentElement.dataset.surface = 'settings';
} else if (hash === '#top-popover') {
  document.documentElement.dataset.surface = 'top-popover';
}

const Root =
  hash === '#pane-header'
    ? FloatingPaneHeaderApp
    : hash === '#find-bar'
      ? FindInPageHostApp
      : hash === '#extensions-manager'
        ? ExtensionsManagerHostApp
        : hash === '#swipe-indicator'
          ? SwipeIndicatorHostApp
          : hash === '#settings'
            ? SettingsHostApp
            : hash === '#top-popover'
              ? TopPopoverEntrypoint
              : hash.startsWith('#floating-pane=')
                ? FloatingPaneChromeApp
                : App;

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
