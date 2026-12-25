"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FLOATING_PANE_TOKENS = exports.TILDE_TOKENS = void 0;
/**
 * Design tokens mirrored from `design/browser-visuals.design.json`.
 * Keep these values in exact sync with the design document.
 */
exports.TILDE_TOKENS = {
    color: {
        accent: '#7aa2ff',
        accentSoft: '#7aa2ff40',
        accentWash: '#7aa2ff26',
        backdrop: '#08090b',
        danger: '#ff6b6b',
        glassBottom: '#ffffff14',
        glassEdge: '#ffffff3d',
        glassTop: '#ffffff29',
        island: '#16171a',
        overlay: '#1c1d21',
        positive: '#4cc38a',
        raised: '#24262c',
        rim: '#ffffff1a',
        rimStrong: '#ffffff33',
        text: '#ededf0',
        textFaint: '#858790',
        textMuted: '#a0a2ab',
    },
    font: {
        ui: 'Inter',
        mono: 'JetBrains Mono',
        serif: 'Source Serif 4',
    },
    radius: {
        control: 8,
        island: 12,
        window: 16,
    },
    size: {
        header: 28,
        sidebar: 216,
        tab: 28,
        tabBar: 36,
    },
    space: {
        gutter: 8,
        windowInset: 8,
    },
    gridUnit: 4,
    fallbackFonts: ['Noto Sans JP', 'Noto Color Emoji'],
    referenceEngine: 'webkit',
};
/** Geometry and sizing tokens for detached floating pane islands. */
exports.FLOATING_PANE_TOKENS = {
    headerHeight: exports.TILDE_TOKENS.size.header,
    minWidth: 320,
    minHeight: 200,
    defaultWidth: 680,
    defaultHeight: 460,
    cascadeOffset: 28,
    minVisibleWidth: 96,
    minVisibleHeaderHeight: exports.TILDE_TOKENS.size.header,
    radius: exports.TILDE_TOKENS.radius.island,
};
