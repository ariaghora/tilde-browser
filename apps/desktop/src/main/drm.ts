/**
 * castLabs Electron (ECS) Widevine / DRM bootstrap.
 *
 * ECS builds expose the `components` API (`components.whenReady()`,
 * `components.status()`) which downloads and registers the Widevine CDM.
 * We also standardize the User-Agent to a plain Chrome-on-macOS string so
 * streaming sites (Netflix, Disney+, etc.) treat Tilde as regular Chrome
 * instead of Electron.
 */

import { app, session, type Session } from 'electron';
import * as os from 'node:os';
import {
  buildBrowserIdentityProfile,
  buildReducedChromeUserAgent,
  configureBrowserIdentitySession,
} from './browser-identity';

interface EcsComponents {
  whenReady(): Promise<void>;
  status(): unknown;
}

export interface DrmStatus {
  ecsAvailable: boolean;
  electronVersion: string;
  chromeVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  osVersion: string;
  userAgent: string;
  componentsReady: boolean;
  componentsReadyMs?: number;
  componentsStatus: unknown;
  componentsError?: string;
  widevine: {
    available: boolean;
    ready: boolean;
    details: unknown;
  };
}

export interface InitDrmOptions {
  /** How long to wait for `components.whenReady()` before giving up (default 90s). */
  timeoutMs?: number;
  /** Apply reduced Chrome UA & session identity without waiting for Widevine CDM components. */
  skipComponents?: boolean;
  log?: (message: string) => void;
}

export interface DrmSessionOptions {
  /** Session to configure with the standard Chrome User-Agent. */
  targetSession?: Session;
}

let currentStatus: DrmStatus = createBaseStatus();

function defaultLog(message: string): void {
  console.log(`[tilde:drm] ${message}`);
}

/**
 * Standard Chrome User-Agent derived from the bundled Chromium version.
 * Electron/... tokens and app names are stripped.
 */
export function buildStandardChromeUserAgent(): string {
  return buildReducedChromeUserAgent();
}

function createBaseStatus(): DrmStatus {
  return {
    ecsAvailable: false,
    electronVersion: process.versions.electron ?? '',
    chromeVersion: process.versions.chrome ?? '',
    nodeVersion: process.versions.node ?? '',
    platform: process.platform,
    arch: process.arch,
    osVersion: typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release(),
    userAgent: buildStandardChromeUserAgent(),
    componentsReady: false,
    componentsStatus: null,
    widevine: { available: false, ready: false, details: null },
  };
}

function getEcsComponents(): EcsComponents | null {
  try {
    // ECS adds `components` to the Electron module; vanilla Electron does not.
    const electronModule = require('electron') as unknown as { components?: EcsComponents };
    const components = electronModule.components;
    if (components && typeof components.whenReady === 'function') {
      return components;
    }
  } catch {
    // ignore
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Inspect the shape of `components.status()` defensively so diagnostics work
 * across ECS releases.
 */
export function summarizeComponentsStatus(rawStatus: unknown): DrmStatus['widevine'] {
  const details = rawStatus ?? null;
  if (!rawStatus || typeof rawStatus !== 'object') {
    return { available: false, ready: false, details };
  }

  const entries = Object.entries(rawStatus as Record<string, unknown>);
  let widevineAvailable = false;
  let widevineReady = false;

  const statusOf = (value: unknown): string => {
    if (typeof value === 'string') return value.toLowerCase();
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record.status === 'string') return record.status.toLowerCase();
      if (typeof record.state === 'string') return record.state.toLowerCase();
    }
    return '';
  };

  for (const [key, value] of entries) {
    const lowerKey = key.toLowerCase();
    const status = statusOf(value);
    const looksWidevine = lowerKey.includes('widevine') || lowerKey.includes('cdm');
    if (looksWidevine) {
      widevineAvailable = true;
      if (status === 'ready' || status === 'downloaded' || status === 'installed' || status === 'ok') {
        widevineReady = true;
      }
    }
  }

  if (!widevineAvailable) {
    const anyReady = entries.some(([, value]) => statusOf(value) === 'ready');
    if (anyReady) {
      widevineAvailable = true;
      widevineReady = true;
    }
  }

  return { available: widevineAvailable, ready: widevineReady, details };
}

function applyUserAgent(userAgent: string, log: (message: string) => void): void {
  const profile = buildBrowserIdentityProfile();
  try {
    app.userAgentFallback = userAgent || profile.userAgent;
  } catch (error) {
    log(`could not set app.userAgentFallback: ${String(error)}`);
  }
  try {
    if (session.defaultSession) {
      configureBrowserIdentitySession(session.defaultSession, { profile, log });
    }
  } catch (error) {
    log(`could not set defaultSession user agent: ${String(error)}`);
  }
}

/**
 * Configure the standard Chrome User-Agent on an additional session (e.g. the
 * persistent pane partition used by WebContentsView panes).
 */
export function configureDrmSession(options: DrmSessionOptions = {}): void {
  const profile = buildBrowserIdentityProfile();
  const target = options.targetSession ?? session.fromPartition('persist:tilde');
  try {
    configureBrowserIdentitySession(target, { profile, log: defaultLog });
  } catch (error) {
    defaultLog(`could not set session user agent: ${String(error)}`);
  }
}

/**
 * Initializes ECS Widevine components and applies the standard Chrome UA.
 * Must be awaited after `app.whenReady()` and before creating windows.
 */
export async function initDrm(options: InitDrmOptions = {}): Promise<DrmStatus> {
  const log = options.log ?? defaultLog;
  const timeoutMs = options.timeoutMs ?? 90_000;
  const status = createBaseStatus();
  const userAgent = status.userAgent;

  applyUserAgent(userAgent, log);
  configureDrmSession();

  if (options.skipComponents) {
    log('skipping castLabs ECS Widevine CDM wait (not requested by selected smoke suites)');
    currentStatus = status;
    return status;
  }

  const components = getEcsComponents();
  status.ecsAvailable = components !== null;

  if (!components) {
    log('castLabs ECS components API not found (vanilla Electron?); Widevine CDM is unavailable.');
    currentStatus = status;
    return status;
  }

  log(`waiting for castLabs ECS components (Widevine CDM) — Chrome ${status.chromeVersion}, Electron ${status.electronVersion}`);
  const startedAt = Date.now();
  try {
    await withTimeout(components.whenReady(), timeoutMs, 'components.whenReady()');
    status.componentsReady = true;
    status.componentsReadyMs = Date.now() - startedAt;
    log(`components ready in ${status.componentsReadyMs} ms`);
  } catch (error) {
    status.componentsReadyMs = Date.now() - startedAt;
    status.componentsError = error instanceof Error ? error.message : String(error);
    log(`components.whenReady() failed: ${status.componentsError}`);
  }

  try {
    status.componentsStatus = components.status();
  } catch (error) {
    status.componentsStatus = { error: String(error) };
    log(`components.status() failed: ${String(error)}`);
  }

  status.widevine = summarizeComponentsStatus(status.componentsStatus);
  if (status.componentsReady) {
    // `whenReady()` resolving is authoritative that the CDM is installed/loaded.
    status.widevine.available = true;
    status.widevine.ready = true;
  } else {
    log('Widevine CDM not ready; DRM-protected playback may fail until components initialize.');
    if (status.componentsStatus) {
      try {
        log(`components status: ${JSON.stringify(status.componentsStatus)}`);
      } catch {
        log('components status: [unserializable]');
      }
    }
  }

  currentStatus = status;
  return status;
}

/** Diagnostic snapshot for smoke checks and logging. */
export function getDrmStatus(): DrmStatus {
  return {
    ...currentStatus,
    widevine: { ...currentStatus.widevine },
  };
}

/** Re-read components.status() on demand (used by diagnostics). */
export function readLiveComponentsStatus(): unknown {
  const components = getEcsComponents();
  if (!components) return null;
  try {
    return components.status();
  } catch (error) {
    return { error: String(error) };
  }
}
