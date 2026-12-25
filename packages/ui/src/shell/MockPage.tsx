import type { PaneSnapshot } from '../bridge-types';
import { compactDomain } from '../shared/format';

type PageKind = 'docs' | 'pr' | 'article' | 'video' | 'radio' | 'generic';

function pageKindFor(url: string): PageKind {
  const lower = url.toLowerCase();
  if (lower.includes('developer.apple.com') || lower.includes('/documentation/')) {
    return 'docs';
  }
  if (lower.includes('github.com') && lower.includes('/pull')) {
    return 'pr';
  }
  if (lower.includes('quietreturn')) {
    return 'article';
  }
  if (lower.includes('nightharbor')) {
    return 'video';
  }
  if (lower.includes('lofi')) {
    return 'radio';
  }
  return 'generic';
}

const DOC_LINKS = [
  'NSView',
  'NSStackView',
  'NSSplitView',
  'NSSplitViewController',
  'NSSplitViewItem',
  'NSTabView',
  'NSScrollView',
];

const DIFF_LINES: Array<[string, string]> = [
  ['ctx', '  indirect enum SplitNode {'],
  ['del', '-   case split(Axis, SplitNode, SplitNode, ratio: CGFloat)'],
  ['add', '+   case split(Axis, [SplitNode], weights: [CGFloat])'],
  ['add', '+   case floating(PaneID, frame: CGRect)'],
  ['ctx', '    case pane(PaneID)'],
  ['ctx', '  }'],
];

const WAVE_HEIGHTS = [10, 20, 14, 28, 18, 24, 12, 26, 16, 22, 11, 19];

export function MockPage({ pane }: { pane: PaneSnapshot }) {
  const kind = pageKindFor(pane.url);

  if (kind === 'docs') {
    return (
      <div className="mock-page mock-page--docs" aria-hidden="true">
        <aside className="mock-docs-side">
          <div className="mock-eyebrow">VIEW MANAGEMENT</div>
          {DOC_LINKS.map((item) => (
            <div key={item} className={`mock-docs-link${item === 'NSSplitView' ? ' is-current' : ''}`}>
              {item}
            </div>
          ))}
        </aside>
        <div className="mock-docs-article">
          <div className="mock-breadcrumb">AppKit / View Management / NSSplitView</div>
          <div className="mock-docs-title">NSSplitView</div>
          <div className="mock-line mock-line--wide" />
          <div className="mock-line mock-line--muted" />
          <div className="mock-code">
            <div>@MainActor class NSSplitView : NSView</div>
            <div>let split = NSSplitView()</div>
            <div>split.isVertical = true</div>
            <div>split.dividerStyle = .thin</div>
            <div>split.addArrangedSubview(paneView)</div>
          </div>
        </div>
      </div>
    );
  }

  if (kind === 'pr') {
    return (
      <div className="mock-page mock-page--pr" aria-hidden="true">
        <div className="mock-pr-head">
          <span className="mock-pr-title">Add n-ary split tree with floating layer</span>
          <span className="mock-pr-num">#412</span>
        </div>
        <div className="mock-pr-meta">
          6 commits into main from split-tree &nbsp;·&nbsp; +482 −117 &nbsp;·&nbsp; All checks passed
        </div>
        <div className="mock-diff">
          {DIFF_LINES.map(([tone, text], index) => (
            <div key={`${tone}-${index}`} className={`mock-diff-line mock-diff-line--${tone}`}>
              {text}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (kind === 'article') {
    return (
      <div className="mock-page mock-page--article" aria-hidden="true">
        <div className="mock-article-kicker">ESSAY&nbsp; ·&nbsp; 9 MIN READ</div>
        <div className="mock-article-title">The Quiet Return of the Tiling Window</div>
        <div className="mock-article-sub">Field notes on layout, focus and the cost of chrome</div>
        <p className="mock-article-p">
          For a decade the browser grew a taller and taller forehead: tabs, toolbars, bookmark
          strips. Tiling flips the bargain. The page takes the pixels, and structure moves into
          the gaps between panes, where a gutter says as much as a title bar ever did.
        </p>
        <p className="mock-article-p">
          What makes it livable is direct manipulation: you should see where a pane will land
          before you let go.
        </p>
      </div>
    );
  }

  if (kind === 'video') {
    return (
      <div className="mock-page mock-page--video" aria-hidden="true">
        <div className="mock-player">
          <div className="mock-player-now">Night Harbor</div>
          <div className="mock-player-ep">S1 · E4&nbsp; —&nbsp; Low Tide</div>
          <div className="mock-progress">
            <div className="mock-progress-fill" />
          </div>
          <div className="mock-player-row">
            <span>18:42 / 47:10</span>
            <span>Protected</span>
          </div>
        </div>
      </div>
    );
  }

  if (kind === 'radio') {
    return (
      <div className="mock-page mock-page--radio" aria-hidden="true">
        <div className="mock-wave">
          {WAVE_HEIGHTS.map((height, index) => (
            <span key={index} style={{ height }} />
          ))}
        </div>
        <div className="mock-radio-title">Lo-fi radio</div>
        <div className="mock-radio-sub">Night Harbor · S1:E4 — lives in the media group</div>
      </div>
    );
  }

  return (
    <div className="mock-page mock-page--generic" aria-hidden="true">
      <div className="mock-generic-title">{pane.title || compactDomain(pane.url) || 'New tab'}</div>
      <div className="mock-generic-url">{pane.url}</div>
      <div className="mock-line mock-line--wide" />
      <div className="mock-line mock-line--muted" />
    </div>
  );
}
