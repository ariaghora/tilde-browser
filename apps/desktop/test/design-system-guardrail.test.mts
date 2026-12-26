import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const UI_SRC_DIR = path.join(REPO_ROOT, 'packages', 'ui', 'src');

function collectUiFiles(dir: string, prefix = ''): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectUiFiles(full, rel));
    } else if (entry.isFile() && /\.(css|ts|tsx)$/.test(entry.name)) {
      results.push(rel);
    }
  }
  return results.sort();
}

function stripCssCommentsPreserveLines(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function stripTsCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (match, prefix: string) => prefix + ' '.repeat(match.length - prefix.length));
}

function findLineNumber(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

/**
 * Splits a CSS `box-shadow` value into top-level comma-separated shadow layers,
 * respecting nested parentheses such as `var(...)` or `rgba(...)`.
 */
function splitShadowLayers(value: string): string[] {
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      layers.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) layers.push(tail);
  return layers;
}

/**
 * Returns true if a single CSS box-shadow layer references an accent color AND
 * specifies a non-zero blur radius (i.e. a colored glow rather than a crisp
 * 0-blur ring/hairline like `inset 0 0 0 1px var(--color-accent)`).
 */
function isAccentGlowShadowLayer(layer: string): boolean {
  const hasAccentColor =
    /--color-accent\b|--color-accent-(?:fill|ring|soft|wash|hover)\b|#0a84ff\b|#7aa2ff\b|10\s*,\s*132\s*,\s*255|122\s*,\s*162\s*,\s*255/i.test(
      layer,
    );
  if (!hasAccentColor) {
    return false;
  }
  // Remove functional notations like var(...) / rgba(...) before parsing length tokens.
  const withoutFns = layer.replace(/[a-zA-Z0-9_-]+\([^)]*\)/g, ' ');
  const tokens = withoutFns.trim().split(/\s+/).filter(Boolean);
  const lengths = tokens.filter((tok) => /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)?$|^0$/.test(tok));
  // CSS box-shadow length order: <offset-x> <offset-y> [<blur-radius> [<spread-radius>]]
  if (lengths.length < 3) {
    return false;
  }
  const blurNumeric = Number.parseFloat(lengths[2]);
  return Number.isFinite(blurNumeric) && blurNumeric > 0;
}

/**
 * Finds the enclosing CSS selector block immediately preceding `index`.
 */
function findEnclosingCssSelector(code: string, index: number): string {
  const openBrace = code.lastIndexOf('{', index);
  if (openBrace < 0) return '';
  const prevDelimiter = Math.max(
    code.lastIndexOf('}', openBrace),
    code.lastIndexOf(';', openBrace),
  );
  return code
    .slice(prevDelimiter + 1, openBrace)
    .replace(/\s+/g, ' ')
    .trim();
}

const CANONICAL_BACKDROP_SELECTORS: Record<string, ReadonlySet<string>> = {
  'tokens.css': new Set(['.tilde-popover-surface', '.tilde-sheet-surface']),
  'primitives/primitives.css': new Set([
    '.tilde-popover',
    '.tilde-sheet',
    '.tilde-hud-pill',
    '.tilde-menu',
  ]),
};

test('design system guardrail: no raw hex/rgb/rgba/hsl color literals in CSS outside tokens.css', () => {
  const files = collectUiFiles(UI_SRC_DIR).filter((f) => f.endsWith('.css'));
  assert.ok(files.length > 0, `Expected CSS files under ${UI_SRC_DIR}`);

  const violations: string[] = [];
  const rawColorRe = /(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/g;
  const legacyPeriwinkleRe = /#7aa2ff\b|122\s*,\s*162\s*,\s*255/gi;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    const code = stripCssCommentsPreserveLines(raw);

    legacyPeriwinkleRe.lastIndex = 0;
    let periMatch: RegExpExecArray | null;
    while ((periMatch = legacyPeriwinkleRe.exec(code)) !== null) {
      const line = findLineNumber(code, periMatch.index);
      violations.push(`packages/ui/src/${relPath}:${line} contains legacy periwinkle "${periMatch[0]}"`);
    }

    if (relPath === 'tokens.css') {
      continue;
    }

    rawColorRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rawColorRe.exec(code)) !== null) {
      const line = findLineNumber(code, match.index);
      violations.push(`packages/ui/src/${relPath}:${line} uses raw color literal "${match[0]}" outside tokens.css`);
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'All CSS color literals must be defined as canonical tokens in packages/ui/src/tokens.css.',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: CSS font-size restricted to {11, 12, 13, 15}px or var(--font-size-*)', () => {
  const files = collectUiFiles(UI_SRC_DIR).filter((f) => f.endsWith('.css'));
  const violations: string[] = [];
  const fontSizeRe = /\bfont-size\s*:\s*([^;}\n]+)/g;
  const allowedRe = /^(?:(?:11|12|13|15)px|var\(--font-size-[a-z0-9-]+\)|inherit)$/;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    const code = stripCssCommentsPreserveLines(raw);
    fontSizeRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fontSizeRe.exec(code)) !== null) {
      const value = match[1].trim();
      if (!allowedRe.test(value)) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/${relPath}:${line} has off-scale font-size "${value}"`);
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'CSS font-size must use {11, 12, 13, 15}px or var(--font-size-*).',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: CSS font-weight restricted to {400, 500, 600} or var(--font-weight-*)', () => {
  const files = collectUiFiles(UI_SRC_DIR).filter((f) => f.endsWith('.css'));
  const violations: string[] = [];
  const fontWeightRe = /\bfont-weight\s*:\s*([^;}\n]+)/g;
  const allowedRe = /^(?:400|500|600|var\(--font-weight-[a-z0-9-]+\)|inherit)$/;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    const code = stripCssCommentsPreserveLines(raw);
    fontWeightRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fontWeightRe.exec(code)) !== null) {
      const value = match[1].trim();
      if (!allowedRe.test(value)) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/${relPath}:${line} has off-scale font-weight "${value}"`);
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'CSS font-weight must use {400, 500, 600} or var(--font-weight-*).',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: CSS border-radius restricted to {0, 4, 6, 8, 10, 12}px, 50%, 999px, or var(--radius-*)', () => {
  const files = collectUiFiles(UI_SRC_DIR).filter((f) => f.endsWith('.css'));
  const violations: string[] = [];
  const borderRadiusRe = /\bborder(?:-(?:top|bottom)-(?:left|right))?-radius\s*:\s*([^;}\n]+)/g;
  const allowedTokenRe = /^(?:0(?:px)?|(?:4|6|8|10|12)px|50%|999px|var\(--radius-[a-z0-9-]+\)|inherit)$/;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    const code = stripCssCommentsPreserveLines(raw);
    borderRadiusRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = borderRadiusRe.exec(code)) !== null) {
      const value = match[1].trim();
      const tokens = value.split(/[\s/]+/).filter(Boolean);
      if (tokens.length === 0 || !tokens.every((token) => allowedTokenRe.test(token))) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/${relPath}:${line} has off-scale border-radius "${value}"`);
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'CSS border-radius must use {0, 4, 6, 8, 10, 12}px, 50%, 999px, or var(--radius-*).',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: backdrop-filter allowed only in canonical material classes in tokens.css / primitives.css', () => {
  const files = collectUiFiles(UI_SRC_DIR).filter((f) => f.endsWith('.css'));
  const violations: string[] = [];
  const backdropRe = /(?:-webkit-)?backdrop-filter\s*:\s*([^;}\n]+)/g;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    const code = stripCssCommentsPreserveLines(raw);
    const allowedSelectors = CANONICAL_BACKDROP_SELECTORS[relPath];

    backdropRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = backdropRe.exec(code)) !== null) {
      const line = findLineNumber(code, match.index);
      const value = match[1].trim();
      if (!allowedSelectors) {
        violations.push(
          `packages/ui/src/${relPath}:${line} declares "${match[0].trim()}" outside canonical material classes`,
        );
        continue;
      }
      const selector = findEnclosingCssSelector(code, match.index);
      if (!allowedSelectors.has(selector)) {
        violations.push(
          `packages/ui/src/${relPath}:${line} declares backdrop-filter inside non-canonical selector "${selector}"`,
        );
      } else if (value !== 'blur(24px) saturate(1.3)') {
        violations.push(
          `packages/ui/src/${relPath}:${line} uses non-canonical backdrop-filter value "${value}"`,
        );
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'backdrop-filter is allowed only in canonical material classes inside tokens.css and primitives/primitives.css.',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: no cursor: pointer, text-transform: uppercase, or accent box-shadow glow', () => {
  const files = collectUiFiles(UI_SRC_DIR);
  const violations: string[] = [];

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');

    if (relPath.endsWith('.css')) {
      const code = stripCssCommentsPreserveLines(raw);

      const cursorPointerRe = /\bcursor\s*:\s*pointer\b/g;
      let match: RegExpExecArray | null;
      while ((match = cursorPointerRe.exec(code)) !== null) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/${relPath}:${line} uses forbidden "cursor: pointer"`);
      }

      const uppercaseRe = /\btext-transform\s*:\s*uppercase\b/g;
      while ((match = uppercaseRe.exec(code)) !== null) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/${relPath}:${line} uses forbidden "text-transform: uppercase"`);
      }

      const boxShadowRe = /\bbox-shadow\s*:\s*([^;]+)/g;
      while ((match = boxShadowRe.exec(code)) !== null) {
        const value = match[1].replace(/\s+/g, ' ').trim();
        const layers = splitShadowLayers(value);
        for (const layer of layers) {
          if (isAccentGlowShadowLayer(layer)) {
            const line = findLineNumber(code, match.index);
            violations.push(
              `packages/ui/src/${relPath}:${line} uses accent-colored blurred box-shadow glow "${layer}"`,
            );
          }
        }
      }
    } else {
      const code = stripTsCommentsPreserveLines(raw);
      const inlineCursorRe = /\bcursor\s*:\s*['"]pointer['"]/g;
      let match: RegExpExecArray | null;
      while ((match = inlineCursorRe.exec(code)) !== null) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/${relPath}:${line} uses inline forbidden cursor: "pointer"`);
      }

      const inlineUpperRe = /\btextTransform\s*:\s*['"]uppercase['"]/g;
      while ((match = inlineUpperRe.exec(code)) !== null) {
        const line = findLineNumber(code, match.index);
        violations.push(
          `packages/ui/src/${relPath}:${line} uses inline forbidden textTransform: "uppercase"`,
        );
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'Native macOS chrome forbids cursor: pointer, text-transform: uppercase, and accent box-shadow glows.',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: LiquidGlass.tsx is retired with zero references anywhere in packages/ui/src', () => {
  const retiredPath = path.join(UI_SRC_DIR, 'shell', 'LiquidGlass.tsx');
  assert.equal(
    fs.existsSync(retiredPath),
    false,
    'packages/ui/src/shell/LiquidGlass.tsx must be deleted',
  );

  const files = collectUiFiles(UI_SRC_DIR);
  const violations: string[] = [];
  const forbiddenRe =
    /\b(trackGlassPointer|useLiquidGlassLens|LiquidGlassLensFilter|LiquidGlass|feDisplacementMap)\b/g;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    forbiddenRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = forbiddenRe.exec(raw)) !== null) {
      const line = findLineNumber(raw, match.index);
      violations.push(`packages/ui/src/${relPath}:${line} references banned symbol "${match[0]}"`);
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'LiquidGlass and SVG displacement lens helpers are retired and forbidden anywhere in packages/ui/src.',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('design system guardrail: zero middle-dot (·) or em-dash (—) punctuation in JSX user-facing text', () => {
  const files = collectUiFiles(UI_SRC_DIR).filter((f) => f.endsWith('.tsx'));
  assert.ok(files.length > 0, `Expected TSX files under ${UI_SRC_DIR}`);

  const violations: string[] = [];
  const bannedPunctuationRe = /[·—]|&middot;|&mdash;|&#183;|&#8212;/g;

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(UI_SRC_DIR, relPath), 'utf8');
    const code = stripTsCommentsPreserveLines(raw);
    bannedPunctuationRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = bannedPunctuationRe.exec(code)) !== null) {
      const line = findLineNumber(code, match.index);
      const sourceLine = raw.split('\n')[line - 1]?.trim() ?? '';
      violations.push(
        `packages/ui/src/${relPath}:${line} contains forbidden "${match[0]}" in JSX source: ${sourceLine}`,
      );
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'JSX user-facing text must not use middle-dot (· / U+00B7) or em-dash (— / U+2014) separators.',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});
