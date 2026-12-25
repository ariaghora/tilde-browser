import { app } from 'electron';
import { existsSync } from 'node:fs';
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
