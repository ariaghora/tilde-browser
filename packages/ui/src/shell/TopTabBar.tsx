import type { TildeShellBridge, WorkspaceSnapshot } from '../bridge-types';
import { invoke } from '../bridge';
import {
  ChevronsUpDownIcon,
  CommandIcon,
  LayersIcon,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  PlusIcon,
} from '../shared/icons';
import { DownloadsControl } from './DownloadsControl';
import { ExtensionsControl } from './ExtensionsControl';
import { TabItem } from './TabItem';

export interface TopTabBarProps {
  state: WorkspaceSnapshot;
  bridge: TildeShellBridge;
}

export function TopTabBar({ state, bridge }: TopTabBarProps) {
  const { topBarRect } = state;

  return (
    <header
      className="top-tab-bar"
      style={{
        left: topBarRect.x,
        top: topBarRect.y,
        width: topBarRect.width,
        height: topBarRect.height,
      }}
    >
      <div className="top-tab-bar__clearance" aria-hidden="true" />

      <div className="workspace-switcher" aria-label="Workspace Tilde, Personal">
        <LayersIcon size={16} className="workspace-switcher__icon" />
        <span className="workspace-switcher__name">Tilde</span>
        <span className="workspace-switcher__org">Personal</span>
        <ChevronsUpDownIcon size={12} className="workspace-switcher__chevron" />
      </div>

      <span className="top-tab-bar__divider" aria-hidden="true" />

      <div className="top-tabs" role="tablist" aria-label="Window tabs">
        {state.tabs.map((tab) => (
          <TabItem
            key={tab.id}
            tab={tab}
            variant="top"
            onSelect={(tabId) => invoke(bridge.selectTab(tabId))}
            onClose={(tabId) => invoke(bridge.closeTab(tabId))}
            onToggleMute={(tabId) => invoke(bridge.toggleTabMute?.(tabId))}
          />
        ))}
      </div>

      <div className="top-tab-bar__actions">
        <ExtensionsControl
          extensions={state.extensions}
          bridge={bridge}
          placement="top"
          managerOpen={Boolean(state.extensionsManager?.open)}
        />
        <DownloadsControl downloads={state.downloads} bridge={bridge} placement="top" />
        <button
          type="button"
          className="icon-button"
          title="Command bar (⌘K)"
          aria-label="Open command bar"
          onClick={() => invoke(bridge.openCommandBar())}
        >
          <CommandIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          title="Move tab bar to side (⌥⌘/)"
          aria-label="Move tab bar to side"
          onClick={() => invoke(bridge.toggleTabBarOrientation())}
        >
          <PanelLeftIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          title="Hide tab bar (⌘/)"
          aria-label="Hide tab bar"
          onClick={() => invoke(bridge.toggleTabBar())}
        >
          <PanelLeftCloseIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          title="New tab (⌘T)"
          aria-label="New tab"
          onClick={() => invoke(bridge.createTab())}
        >
          <PlusIcon />
        </button>
      </div>
    </header>
  );
}
