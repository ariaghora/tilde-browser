import type { FloatingHeaderSnapshot, PaneSnapshot, Rect } from '../bridge-types';

export interface AutocompleteViewportSize {
  width: number;
  height: number;
}

export interface AutocompleteStyleInput {
  targetPane?: Pick<PaneSnapshot, 'id' | 'rect' | 'headerRect'> | null;
  floatingHeader?: Pick<FloatingHeaderSnapshot, 'paneId' | 'rect' | 'visible'> | null;
  anchorRect?: Rect | null;
  workspaceRect?: Rect | null;
  windowSize?: { width: number; height: number } | null;
  viewport: AutocompleteViewportSize;
}

export interface AutocompleteBoxStyle {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

export const AUTOCOMPLETE_EDGE_MARGIN = 8;
export const AUTOCOMPLETE_ANCHOR_GAP = 4;
export const AUTOCOMPLETE_PANE_INSET = 6;
export const AUTOCOMPLETE_MIN_USABLE_WIDTH = 280;
export const AUTOCOMPLETE_DEFAULT_HEADER_HEIGHT = 28;
export const AUTOCOMPLETE_MIN_SPACE_BELOW = 140;
export const AUTOCOMPLETE_MIN_POPOVER_HEIGHT = 120;
export const AUTOCOMPLETE_MAX_POPOVER_HEIGHT = 360;

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Resolves reliable full-window viewport dimensions for `#top-popover` URL
 * autocomplete layout.
 *
 * A detached `#top-popover` WebContentsView can report `0x0` before mounting,
 * and a view previously shrunk to a compact permission pill (`~96px` tall) can
 * briefly report stale small bounds before Chromium processes the native resize.
 * Falling back to `windowSize` / `workspaceRect` prevents false bottom-edge
 * flips or cramped widths on the first painted frame.
 */
export function resolveReliableAutocompleteViewport(
  viewport: AutocompleteViewportSize,
  workspaceRect?: Rect | null,
  windowSize?: { width: number; height: number } | null,
): AutocompleteViewportSize {
  const workspaceRight =
    workspaceRect && isPositiveFinite(workspaceRect.width)
      ? Math.max(0, workspaceRect.x + workspaceRect.width)
      : 0;
  const workspaceBottom =
    workspaceRect && isPositiveFinite(workspaceRect.height)
      ? Math.max(0, workspaceRect.y + workspaceRect.height)
      : 0;
  const knownWidth = Math.max(
    isPositiveFinite(windowSize?.width) ? windowSize.width : 0,
    workspaceRight,
  );
  const knownHeight = Math.max(
    isPositiveFinite(windowSize?.height) ? windowSize.height : 0,
    workspaceBottom,
  );

  const rawWidth = isPositiveFinite(viewport.width) ? viewport.width : 0;
  const rawHeight = isPositiveFinite(viewport.height) ? viewport.height : 0;

  const width =
    rawWidth <= 0 || (knownWidth >= 240 && rawWidth < knownWidth * 0.5)
      ? knownWidth > 0
        ? knownWidth
        : 1200
      : rawWidth;
  const height =
    rawHeight <= 0 || (knownHeight >= 200 && rawHeight < knownHeight * 0.5)
      ? knownHeight > 0
        ? knownHeight
        : 800
      : rawHeight;

  return {
    width: Math.round(width),
    height: Math.round(height),
  };
}

function placeVertically(
  left: number,
  width: number,
  headerTop: number,
  headerBottom: number,
  viewport: AutocompleteViewportSize,
): AutocompleteBoxStyle {
  const belowTop = headerBottom + AUTOCOMPLETE_ANCHOR_GAP;
  const spaceBelow = viewport.height - belowTop - AUTOCOMPLETE_EDGE_MARGIN;
  const spaceAbove = headerTop - AUTOCOMPLETE_ANCHOR_GAP - AUTOCOMPLETE_EDGE_MARGIN;

  if (spaceBelow >= AUTOCOMPLETE_MIN_SPACE_BELOW || spaceBelow >= spaceAbove) {
    const top = Math.max(AUTOCOMPLETE_EDGE_MARGIN, belowTop);
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(
        Math.max(
          AUTOCOMPLETE_MIN_POPOVER_HEIGHT,
          Math.min(
            AUTOCOMPLETE_MAX_POPOVER_HEIGHT,
            viewport.height - top - AUTOCOMPLETE_EDGE_MARGIN,
          ),
        ),
      ),
    };
  }

  const bottom = Math.max(
    AUTOCOMPLETE_EDGE_MARGIN,
    viewport.height - headerTop + AUTOCOMPLETE_ANCHOR_GAP,
  );
  return {
    left: Math.round(left),
    bottom: Math.round(bottom),
    width: Math.round(width),
    maxHeight: Math.round(
      Math.max(
        AUTOCOMPLETE_MIN_POPOVER_HEIGHT,
        Math.min(
          AUTOCOMPLETE_MAX_POPOVER_HEIGHT,
          viewport.height - bottom - AUTOCOMPLETE_EDGE_MARGIN,
        ),
      ),
    ),
  };
}

/**
 * Computes authoritative, pane-anchored layout for the URL autocomplete
 * dropdown inside `#top-popover`.
 *
 * Anchors directly to the live `targetPane` (and `floatingHeader` when visible
 * for that pane) from every `WorkspaceSnapshot` frame so split animations,
 * resizes, floating pane moves, and auto-hide header transitions never leave
 * the dropdown displaced by a stale one-shot IPC `anchorRect`.
 *
 * Spans the target pane's inner width symmetrically (no `680px` cap) while
 * keeping narrow panes usable and clamping safely within the viewport.
 */
export function computeAutocompleteStyle(input: AutocompleteStyleInput): AutocompleteBoxStyle {
  const { targetPane, floatingHeader, anchorRect, workspaceRect, windowSize } = input;
  const viewport = resolveReliableAutocompleteViewport(input.viewport, workspaceRect, windowSize);
  const maxViewportWidth = Math.max(200, viewport.width - AUTOCOMPLETE_EDGE_MARGIN * 2);

  if (targetPane && Number.isFinite(targetPane.rect.x) && Number.isFinite(targetPane.rect.y)) {
    const paneRect = targetPane.rect;
    const activeFloatingHeader =
      floatingHeader &&
      floatingHeader.visible &&
      floatingHeader.paneId === targetPane.id &&
      floatingHeader.rect.width > 0 &&
      floatingHeader.rect.height > 0
        ? floatingHeader.rect
        : null;

    const paneInnerWidth = Math.max(0, paneRect.width - AUTOCOMPLETE_PANE_INSET * 2);
    const minWidth = Math.min(AUTOCOMPLETE_MIN_USABLE_WIDTH, maxViewportWidth);
    const desiredWidth = Math.max(paneInnerWidth, minWidth);
    const width = Math.min(desiredWidth, maxViewportWidth);
    const rawLeft = paneRect.x + AUTOCOMPLETE_PANE_INSET;
    const left = clampNumber(
      rawLeft,
      AUTOCOMPLETE_EDGE_MARGIN,
      Math.max(AUTOCOMPLETE_EDGE_MARGIN, viewport.width - width - AUTOCOMPLETE_EDGE_MARGIN),
    );

    const headerTop = activeFloatingHeader
      ? activeFloatingHeader.y
      : targetPane.headerRect.height > 0
        ? targetPane.headerRect.y
        : paneRect.y;
    const headerBottom = activeFloatingHeader
      ? activeFloatingHeader.y + activeFloatingHeader.height
      : targetPane.headerRect.height > 0
        ? targetPane.headerRect.y + targetPane.headerRect.height
        : paneRect.y + AUTOCOMPLETE_DEFAULT_HEADER_HEIGHT;

    return placeVertically(left, width, headerTop, headerBottom, viewport);
  }

  if (anchorRect && anchorRect.width > 0 && anchorRect.height > 0) {
    const minWidth = Math.min(320, maxViewportWidth);
    const width = Math.min(Math.max(anchorRect.width, minWidth), maxViewportWidth);
    const left = clampNumber(
      anchorRect.x,
      AUTOCOMPLETE_EDGE_MARGIN,
      Math.max(AUTOCOMPLETE_EDGE_MARGIN, viewport.width - width - AUTOCOMPLETE_EDGE_MARGIN),
    );
    return placeVertically(
      left,
      width,
      anchorRect.y,
      anchorRect.y + anchorRect.height,
      viewport,
    );
  }

  const width = Math.min(460, maxViewportWidth);
  const left = Math.max(AUTOCOMPLETE_EDGE_MARGIN, Math.round((viewport.width - width) / 2));
  const top = Math.max(48, Math.round((workspaceRect?.y ?? 40) + 12));
  return {
    left,
    top,
    width: Math.round(width),
    maxHeight: Math.round(
      Math.max(
        AUTOCOMPLETE_MIN_POPOVER_HEIGHT,
        Math.min(
          AUTOCOMPLETE_MAX_POPOVER_HEIGHT,
          viewport.height - top - AUTOCOMPLETE_EDGE_MARGIN,
        ),
      ),
    ),
  };
}
