/**
 * Design tokens mirrored from `design/browser-visuals.design.json`.
 * Keep these values in exact sync with the design document.
 */
export declare const TILDE_TOKENS: {
    readonly color: {
        readonly accent: "#7aa2ff";
        readonly accentSoft: "#7aa2ff40";
        readonly accentWash: "#7aa2ff26";
        readonly backdrop: "#08090b";
        readonly danger: "#ff6b6b";
        readonly glassBottom: "#ffffff14";
        readonly glassEdge: "#ffffff3d";
        readonly glassTop: "#ffffff29";
        readonly island: "#16171a";
        readonly overlay: "#1c1d21";
        readonly positive: "#4cc38a";
        readonly raised: "#24262c";
        readonly rim: "#ffffff1a";
        readonly rimStrong: "#ffffff33";
        readonly text: "#ededf0";
        readonly textFaint: "#858790";
        readonly textMuted: "#a0a2ab";
    };
    readonly font: {
        readonly ui: "Inter";
        readonly mono: "JetBrains Mono";
        readonly serif: "Source Serif 4";
    };
    readonly radius: {
        readonly control: 8;
        readonly island: 12;
        readonly window: 16;
    };
    readonly size: {
        readonly header: 28;
        readonly sidebar: 216;
        readonly tab: 28;
        readonly tabBar: 36;
    };
    readonly space: {
        readonly gutter: 8;
        readonly windowInset: 8;
    };
    readonly gridUnit: 4;
    readonly fallbackFonts: readonly ["Noto Sans JP", "Noto Color Emoji"];
    readonly referenceEngine: "webkit";
};
export type TildeTokens = typeof TILDE_TOKENS;
/** Geometry and sizing tokens for detached floating pane islands. */
export declare const FLOATING_PANE_TOKENS: {
    readonly headerHeight: 28;
    readonly minWidth: 320;
    readonly minHeight: 200;
    readonly defaultWidth: 680;
    readonly defaultHeight: 460;
    readonly cascadeOffset: 28;
    readonly minVisibleWidth: 96;
    readonly minVisibleHeaderHeight: 28;
    readonly radius: 12;
};
export type FloatingPaneTokens = typeof FLOATING_PANE_TOKENS;
