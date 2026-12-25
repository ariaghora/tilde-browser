import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SIDEBAR_WIDTH,
  GUTTER_HIT_SIZE,
  GUTTER_SIZE,
  HEADER_HEIGHT,
  MIN_PANE_HEIGHT,
  MIN_PANE_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TAB_BAR_HEIGHT,
  TILDE_TOKENS,
  WINDOW_INSET,
  clampSidebarWidth,
} from '../src/index.ts';

test('TILDE_TOKENS mirrors every color token in the design document', () => {
  assert.deepEqual(TILDE_TOKENS.color, {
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
  });
});

test('TILDE_TOKENS mirrors geometry, typography and document metadata', () => {
  assert.deepEqual(TILDE_TOKENS.space, { gutter: 8, windowInset: 8 });
  assert.deepEqual(TILDE_TOKENS.size, {
    header: 28,
    sidebar: 216,
    tab: 28,
    tabBar: 36,
  });
  assert.deepEqual(TILDE_TOKENS.radius, { control: 8, island: 12, window: 16 });
  assert.deepEqual(TILDE_TOKENS.font, {
    ui: 'Inter',
    mono: 'JetBrains Mono',
    serif: 'Source Serif 4',
  });
  assert.equal(TILDE_TOKENS.gridUnit, 4);
  assert.deepEqual([...TILDE_TOKENS.fallbackFonts], ['Noto Sans JP', 'Noto Color Emoji']);
  assert.equal(TILDE_TOKENS.referenceEngine, 'webkit');
});

test('layout constants follow the token table', () => {
  assert.equal(WINDOW_INSET, 8);
  assert.equal(GUTTER_SIZE, 8);
  assert.equal(HEADER_HEIGHT, 28);
  assert.equal(TAB_BAR_HEIGHT, 36);
  assert.equal(DEFAULT_SIDEBAR_WIDTH, 216);
  assert.equal(SIDEBAR_MIN_WIDTH, 180);
  assert.equal(SIDEBAR_MAX_WIDTH, 280);
  assert.equal(MIN_PANE_WIDTH, 220);
  assert.equal(MIN_PANE_HEIGHT, 140);
  assert.equal(GUTTER_HIT_SIZE, 14);
});

test('clampSidebarWidth rounds and clamps to 180..280', () => {
  assert.equal(clampSidebarWidth(216), 216);
  assert.equal(clampSidebarWidth(150), 180);
  assert.equal(clampSidebarWidth(500), 280);
  assert.equal(clampSidebarWidth(240.6), 241);
  assert.equal(clampSidebarWidth(179.4), 180);
  assert.equal(clampSidebarWidth(280.4), 280);
  assert.equal(clampSidebarWidth(Number.NaN), 216);
});
