export interface FuzzyMatch {
  score: number;
  indices: number[];
}

/**
 * Lightweight, dependency-free fuzzy matcher tuned for command palettes.
 * Scores consecutive runs, word-boundary starts, prefix hits, and shorter spans
 * higher than scattered matches, returning exact character indices for UI highlights.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return { score: 0, indices: [] };
  }
  const haystack = text.toLowerCase();
  if (needle.length > haystack.length) {
    return null;
  }

  const indices: number[] = [];
  let score = 0;
  let searchFrom = 0;
  let consecutive = 0;

  for (let i = 0; i < needle.length; i += 1) {
    const ch = needle[i];
    const found = haystack.indexOf(ch, searchFrom);
    if (found === -1) {
      return null;
    }

    const isWordStart =
      found === 0 ||
      haystack[found - 1] === ' ' ||
      haystack[found - 1] === '-' ||
      haystack[found - 1] === '/' ||
      haystack[found - 1] === '.' ||
      haystack[found - 1] === '_' ||
      haystack[found - 1] === '·';

    if (found === searchFrom && i > 0) {
      consecutive += 1;
      score += 14 + consecutive * 6;
    } else {
      consecutive = 0;
      score += 4;
      if (i > 0) {
        score -= Math.min(8, found - searchFrom);
      }
    }

    if (found === 0) {
      score += 18;
    } else if (isWordStart) {
      score += 12;
    }

    indices.push(found);
    searchFrom = found + 1;
  }

  // Prefer tighter total spans and shorter labels when scores tie.
  const span = indices.length > 1 ? indices[indices.length - 1] - indices[0] + 1 : 1;
  score += Math.max(0, 20 - (span - needle.length));
  score -= haystack.length * 0.05;

  return { score, indices };
}

export interface TextSegment {
  text: string;
  highlighted: boolean;
}

export function splitHighlightSegments(text: string, indices: number[]): TextSegment[] {
  if (!indices.length) {
    return [{ text, highlighted: false }];
  }
  const matched = new Set(indices);
  const segments: TextSegment[] = [];
  let buffer = '';
  let current = matched.has(0);

  for (let i = 0; i < text.length; i += 1) {
    const flag = matched.has(i);
    if (flag !== current) {
      if (buffer) {
        segments.push({ text: buffer, highlighted: current });
      }
      buffer = text[i];
      current = flag;
    } else {
      buffer += text[i];
    }
  }
  if (buffer) {
    segments.push({ text: buffer, highlighted: current });
  }
  return segments;
}

export function looksLikeNavigableUrl(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^about:/i.test(trimmed)) {
    return true;
  }
  if (/^localhost(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
    return true;
  }
  return /^[^\s/]+\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(trimmed);
}
