import type { WebContents } from 'electron';

export interface RendererDiagnostics {
  consoleErrors: string[];
  pageCrashes: string[];
  loadFailures: string[];
}

export function createRendererDiagnostics(): RendererDiagnostics {
  return { consoleErrors: [], pageCrashes: [], loadFailures: [] };
}

/** Attach non-intrusive console-error, crash and load-failure collectors to a renderer. */
export function attachRendererDiagnostics(
  webContents: WebContents,
  label: string,
  sink: RendererDiagnostics,
): void {
  try {
    const onConsole = (details: unknown, deprecatedLevel?: unknown, deprecatedMessage?: unknown): void => {
      const record = (details ?? {}) as { level?: unknown; message?: unknown };
      const level = typeof record.level === 'string' ? record.level : deprecatedLevel;
      const message =
        typeof record.message === 'string'
          ? record.message
          : typeof deprecatedMessage === 'string'
            ? deprecatedMessage
            : '';
      if (level === 'error' || level === 3) {
        sink.consoleErrors.push(`${label}: ${message}`);
      }
    };
    (
      webContents as unknown as {
        on: (event: string, listener: (...args: unknown[]) => void) => void;
      }
    ).on('console-message', onConsole);
    webContents.on('render-process-gone', (_event, details) => {
      sink.pageCrashes.push(`${label}: ${details.reason} (exitCode ${details.exitCode})`);
    });
    webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      sink.loadFailures.push(`${label}: ${errorCode} ${errorDescription} ${validatedURL}`);
    });
  } catch {
    // Diagnostics must never break startup.
  }
}
