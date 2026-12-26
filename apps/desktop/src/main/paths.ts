import { app } from 'electron';
import { existsSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';

/** Resolve a repo-relative asset path against app.getAppPath() with fallbacks. */
export function resolveAppAsset(...relativeCandidates: string[]): string | null {
  for (const candidate of relativeCandidates) {
    if (!candidate) continue;
    const resolved = path.resolve(app.getAppPath(), candidate);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}

/** Dock icon lives at <repo>/assets/icons/icon-512.png when run from apps/desktop. */
export function resolveDockIconPath(): string | null {
  return resolveAppAsset('../../assets/icons/icon-512.png', 'assets/icons/icon-512.png');
}

/** Vite-built renderer entries live at <repo>/packages/ui/dist/{index,overlay,command}.html. */
export function resolveUiEntryPath(
  fileName: 'index.html' | 'overlay.html' | 'command.html',
): string | null {
  return resolveAppAsset(`../../packages/ui/dist/${fileName}`, `packages/ui/dist/${fileName}`);
}

export interface StaleBundleEntry {
  packageName: '@tilde/ui' | '@tilde/tiling-core';
  distPath: string;
  distMtimeMs: number | null;
  newestSourcePath: string;
  newestSourceMtimeMs: number;
}

export interface BundleFreshnessOptions {
  /** Explicit workspace repo root (defaults to resolving relative to `app.getAppPath()`). */
  repoRoot?: string;
  /** Optional `TILDE_UI_URL` override; HTTP(S) dev servers skip the static `@tilde/ui` dist check. */
  uiDevUrl?: string;
  /** Clock skew tolerance in ms before declaring `dist` stale (default: 500ms). */
  toleranceMs?: number;
}

/**
 * Walks `rootDir` recursively and returns the newest regular file mtime found.
 * Skips `node_modules`, `dist`, and hidden directories so checks stay sub-5ms.
 */
export function findNewestFileMtimeMs(
  rootDir: string,
): { path: string; mtimeMs: number } | null {
  if (!existsSync(rootDir)) return null;
  let newest: { path: string; mtimeMs: number } | null = null;
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = statSync(fullPath);
          if (!newest || st.mtimeMs > newest.mtimeMs) {
            newest = { path: fullPath, mtimeMs: st.mtimeMs };
          }
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return newest;
}

/** Resolves the monorepo workspace root when running unpackaged from `apps/desktop`. */
export function resolveWorkspaceRepoRoot(): string | null {
  const appPath = app.getAppPath();
  for (const candidate of [path.resolve(appPath, '../..'), appPath]) {
    if (
      existsSync(path.join(candidate, 'packages/ui/src')) &&
      existsSync(path.join(candidate, 'packages/tiling-core/src'))
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Dev-mode freshness check comparing built `dist/` outputs of `@tilde/ui` and
 * `@tilde/tiling-core` against their `src/` trees so stale bundles are caught
 * immediately on startup instead of silently running outdated UI/core code.
 */
export function checkDevWorkspaceBundleFreshness(
  options: BundleFreshnessOptions = {},
): StaleBundleEntry[] {
  const repoRoot = options.repoRoot ?? resolveWorkspaceRepoRoot();
  if (!repoRoot) return [];

  const uiDevUrl = (options.uiDevUrl ?? process.env.TILDE_UI_URL ?? '').trim();
  const usesHttpUiDevServer = /^https?:\/\//i.test(uiDevUrl);
  const toleranceMs = options.toleranceMs ?? 500;

  const checks: Array<{
    packageName: StaleBundleEntry['packageName'];
    srcDir: string;
    distPath: string;
    skip?: boolean;
  }> = [
    {
      packageName: '@tilde/ui',
      srcDir: path.join(repoRoot, 'packages/ui/src'),
      distPath: path.join(repoRoot, 'packages/ui/dist/index.html'),
      skip: usesHttpUiDevServer,
    },
    {
      packageName: '@tilde/tiling-core',
      srcDir: path.join(repoRoot, 'packages/tiling-core/src'),
      distPath: path.join(repoRoot, 'packages/tiling-core/dist/index.js'),
    },
  ];

  const stale: StaleBundleEntry[] = [];
  for (const check of checks) {
    if (check.skip) continue;
    const newestSrc = findNewestFileMtimeMs(check.srcDir);
    if (!newestSrc) continue;
    let distMtimeMs: number | null = null;
    try {
      distMtimeMs = statSync(check.distPath).mtimeMs;
    } catch {
      distMtimeMs = null;
    }
    if (distMtimeMs === null || newestSrc.mtimeMs - distMtimeMs > toleranceMs) {
      stale.push({
        packageName: check.packageName,
        distPath: check.distPath,
        distMtimeMs,
        newestSourcePath: newestSrc.path,
        newestSourceMtimeMs: newestSrc.mtimeMs,
      });
    }
  }
  return stale;
}

export function formatStaleBundleWarning(entries: readonly StaleBundleEntry[]): string {
  const details = entries
    .map((entry) => {
      const status =
        entry.distMtimeMs === null
          ? 'missing dist artifact'
          : `source newer than dist by ${Math.round((entry.newestSourceMtimeMs - entry.distMtimeMs) / 1000)}s`;
      return `${entry.packageName} (${status}; newest source: ${path.basename(entry.newestSourcePath)})`;
    })
    .join(', ');
  return `[tilde] WARNING: stale workspace build detected: ${details}. Run "pnpm build" (or launch via "pnpm start") so Electron runs the latest UI and tiling-core code.`;
}
