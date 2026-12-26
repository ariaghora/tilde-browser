import { useEffect, useId, useMemo, useState } from 'react';
import type { CSSProperties, ComponentType, FormEvent } from 'react';
import {
  CheckIcon,
  DownloadIcon,
  GlobeIcon,
  HistoryIcon,
  LayersIcon,
  LockIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
  type IconProps,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
import './clear-browsing-data.css';

export type ClearBrowsingDataRange = 'hour' | 'day' | 'week' | 'fourWeeks' | 'all';

export interface ClearBrowsingDataCategories {
  history?: boolean;
  cookiesAndSiteData?: boolean;
  cache?: boolean;
  downloads?: boolean;
  permissions?: boolean;
}

export interface ClearBrowsingDataRequest {
  range: ClearBrowsingDataRange;
  categories: ClearBrowsingDataCategories;
  host?: string;
}

export interface ClearBrowsingDataResult {
  ok: boolean;
  clearedHistoryCount: number;
  clearedDownloadsCount: number;
  clearedOrigins: string[];
  error?: string;
}

export interface ClearBrowsingDataPanelProps {
  initialHost?: string;
  busy?: boolean;
  lastResult?: ClearBrowsingDataResult | null;
  onClear: (request: ClearBrowsingDataRequest) => Promise<void> | void;
}

type CategoryKey = keyof ClearBrowsingDataCategories;

interface CategoryOption {
  key: CategoryKey;
  label: string;
  description: string;
  warningPill?: string;
  caution?: boolean;
  Icon: ComponentType<IconProps>;
}

const TIME_RANGES: ReadonlyArray<{ id: ClearBrowsingDataRange; label: string }> = [
  { id: 'hour', label: 'Last hour' },
  { id: 'day', label: 'Last 24 hours' },
  { id: 'week', label: 'Last 7 days' },
  { id: 'fourWeeks', label: 'Last 4 weeks' },
  { id: 'all', label: 'All time' },
];

const CATEGORY_OPTIONS: ReadonlyArray<CategoryOption> = [
  {
    key: 'history',
    label: 'Browsing history',
    description: 'Visited pages and address bar history entries.',
    Icon: HistoryIcon,
  },
  {
    key: 'cookiesAndSiteData',
    label: 'Cookies & site data',
    description: 'Signs you out of most sites and clears local storage.',
    warningPill: 'Signs you out',
    caution: true,
    Icon: GlobeIcon,
  },
  {
    key: 'cache',
    label: 'Cached images & files',
    description: 'Temporary page resources; sites may load slightly slower at first.',
    Icon: LayersIcon,
  },
  {
    key: 'downloads',
    label: 'Download list entries',
    description: 'Removes items from Tilde’s download list without deleting files on disk.',
    Icon: DownloadIcon,
  },
  {
    key: 'permissions',
    label: 'Saved site permissions',
    description: 'Resets camera, microphone, location, and notification choices.',
    Icon: SlidersHorizontalIcon,
  },
];

const DEFAULT_CATEGORIES: Record<CategoryKey, boolean> = {
  history: true,
  cookiesAndSiteData: false,
  cache: true,
  downloads: false,
  permissions: false,
};

function normalizeHostFilter(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutProtocol = trimmed.replace(/^https?:\/\//i, '');
  const hostOnly = withoutProtocol.replace(/[/?#].*$/, '').trim().toLowerCase();
  return hostOnly.length > 0 ? hostOnly : undefined;
}

function rangeLabelFor(range: ClearBrowsingDataRange): string {
  return TIME_RANGES.find((item) => item.id === range)?.label ?? 'Last 24 hours';
}

function buildConfirmationMessage(
  range: ClearBrowsingDataRange,
  cookiesSelected: boolean,
  host?: string,
): string {
  const scope = host ? `for ${host}` : 'across all sites';
  if (range === 'all' && cookiesSelected) {
    return host
      ? `Clear all-time selected data ${scope}? This will also remove cookies and sign you out on this site.`
      : `Clear all-time selected data ${scope}? This will remove cookies and sign you out of most websites.`;
  }
  if (range === 'all') {
    return `Clear all-time selected browsing data ${scope}? This action cannot be undone.`;
  }
  return host
    ? `Clear cookies and site data ${scope}? You may be signed out and local site preferences will reset.`
    : `Clear cookies and site data ${scope}? You will be signed out of most websites.`;
}

function formatResultSummary(result: ClearBrowsingDataResult): string {
  const parts: string[] = [];
  if (result.clearedHistoryCount > 0) {
    parts.push(
      `${result.clearedHistoryCount} history ${result.clearedHistoryCount === 1 ? 'entry' : 'entries'}`,
    );
  }
  if (result.clearedDownloadsCount > 0) {
    parts.push(
      `${result.clearedDownloadsCount} download ${result.clearedDownloadsCount === 1 ? 'entry' : 'entries'}`,
    );
  }
  if (result.clearedOrigins.length > 0) {
    const count = result.clearedOrigins.length;
    const preview =
      count <= 2
        ? result.clearedOrigins.join(', ')
        : `${result.clearedOrigins.slice(0, 2).join(', ')}, +${count - 2} more`;
    parts.push(`${count} ${count === 1 ? 'origin' : 'origins'} (${preview})`);
  }
  if (parts.length === 0) {
    return 'Selected browsing data cleared.';
  }
  return `Cleared ${parts.join(' · ')}.`;
}

export function ClearBrowsingDataPanel({
  initialHost,
  busy = false,
  lastResult = null,
  onClear,
}: ClearBrowsingDataPanelProps) {
  const [range, setRange] = useState<ClearBrowsingDataRange>('day');
  const [hostInput, setHostInput] = useState<string>(initialHost ?? '');
  const [categories, setCategories] = useState<Record<CategoryKey, boolean>>(DEFAULT_CATEGORIES);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lensRef, lens] = useLiquidGlassLens();
  const hostInputId = useId();
  const headingId = useId();
  const rangeLabelId = useId();

  useEffect(() => {
    setHostInput(initialHost ?? '');
    setConfirming(false);
  }, [initialHost]);

  useEffect(() => {
    if (busy) {
      setConfirming(false);
    }
  }, [busy]);

  const isBusy = busy || submitting;
  const normalizedHost = useMemo(() => normalizeHostFilter(hostInput), [hostInput]);

  const selectedCount = useMemo(
    () => CATEGORY_OPTIONS.reduce((count, item) => count + (categories[item.key] ? 1 : 0), 0),
    [categories],
  );
  const hasSelection = selectedCount > 0;
  const allSelected = selectedCount === CATEGORY_OPTIONS.length;
  const requiresConfirmation = range === 'all' || categories.cookiesAndSiteData;

  const handleRangeChange = (nextRange: ClearBrowsingDataRange): void => {
    setRange(nextRange);
    setConfirming(false);
  };

  const handleHostChange = (value: string): void => {
    setHostInput(value);
    setConfirming(false);
  };

  const handleToggleCategory = (key: CategoryKey): void => {
    setCategories((prev) => ({ ...prev, [key]: !prev[key] }));
    setConfirming(false);
  };

  const handleToggleAllCategories = (): void => {
    const nextValue = !allSelected;
    setCategories({
      history: nextValue,
      cookiesAndSiteData: nextValue,
      cache: nextValue,
      downloads: nextValue,
      permissions: nextValue,
    });
    setConfirming(false);
  };

  const executeClear = async (): Promise<void> => {
    if (!hasSelection || isBusy) {
      return;
    }
    const request: ClearBrowsingDataRequest = {
      range,
      categories: {
        history: categories.history,
        cookiesAndSiteData: categories.cookiesAndSiteData,
        cache: categories.cache,
        downloads: categories.downloads,
        permissions: categories.permissions,
      },
      ...(normalizedHost ? { host: normalizedHost } : {}),
    };
    setConfirming(false);
    setSubmitting(true);
    try {
      await onClear(request);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!hasSelection || isBusy) {
      return;
    }
    if (requiresConfirmation && !confirming) {
      setConfirming(true);
      return;
    }
    void executeClear();
  };

  return (
    <section
      ref={lensRef}
      className={`tilde-clear-data-panel${lens ? ' has-lens' : ''}`}
      style={lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined}
      aria-labelledby={headingId}
      onPointerMove={trackGlassPointer}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}

      <div className="tilde-clear-data-header">
        <span className="tilde-clear-data-header-icon" aria-hidden="true">
          <Trash2Icon size={16} />
        </span>
        <div className="tilde-clear-data-header-text">
          <h2 id={headingId} className="tilde-clear-data-title">
            Clear Browsing Data
          </h2>
          <p className="tilde-clear-data-subtitle">
            Choose a time range, optional site filter, and categories to remove.
          </p>
        </div>
      </div>

      <form className="tilde-clear-data-form" onSubmit={handleSubmit}>
        <div className="tilde-clear-data-section">
          <div className="tilde-clear-data-section-head">
            <span id={rangeLabelId} className="tilde-clear-data-label">
              Time range
            </span>
          </div>
          <div
            className="tilde-clear-data-segmented"
            role="radiogroup"
            aria-labelledby={rangeLabelId}
          >
            {TIME_RANGES.map((option) => {
              const active = range === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={isBusy}
                  className={`tilde-clear-data-segment${active ? ' is-active' : ''}${
                    option.id === 'all' ? ' is-danger-range' : ''
                  }`}
                  onClick={() => handleRangeChange(option.id)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="tilde-clear-data-section">
          <div className="tilde-clear-data-section-head">
            <label htmlFor={hostInputId} className="tilde-clear-data-label">
              Site filter
            </label>
            <span className="tilde-clear-data-badge">Optional</span>
          </div>
          <div className="tilde-clear-data-host-field">
            <GlobeIcon size={14} className="tilde-clear-data-host-icon" />
            <input
              id={hostInputId}
              type="text"
              className="tilde-clear-data-host-input"
              value={hostInput}
              disabled={isBusy}
              placeholder="accounts.google.com"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => handleHostChange(event.target.value)}
            />
            {hostInput.length > 0 ? (
              <button
                type="button"
                className="tilde-clear-data-clear-pill"
                disabled={isBusy}
                aria-label="Clear host filter"
                onClick={() => handleHostChange('')}
              >
                <XIcon size={11} />
                <span>Clear</span>
              </button>
            ) : null}
          </div>
          <p className="tilde-clear-data-host-hint">
            {normalizedHost ? (
              <>
                Only matching data for{' '}
                <span className="tilde-clear-data-host-token">{normalizedHost}</span> will be
                cleared.
              </>
            ) : (
              'Leave empty to clear selected data across all sites.'
            )}
          </p>
        </div>

        <div className="tilde-clear-data-section">
          <div className="tilde-clear-data-section-head">
            <span className="tilde-clear-data-label">Data to clear</span>
            <button
              type="button"
              className="tilde-clear-data-link-btn"
              disabled={isBusy}
              onClick={handleToggleAllCategories}
            >
              {allSelected ? 'Clear selection' : 'Select all'}
            </button>
          </div>
          <div className="tilde-clear-data-categories">
            {CATEGORY_OPTIONS.map((item) => {
              const checked = categories[item.key];
              const IconComponent = item.Icon;
              return (
                <label
                  key={item.key}
                  className={`tilde-clear-data-row${checked ? ' is-checked' : ''}${
                    item.caution ? ' is-caution' : ''
                  }${isBusy ? ' is-disabled' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="tilde-clear-data-checkbox-native"
                    checked={checked}
                    disabled={isBusy}
                    onChange={() => handleToggleCategory(item.key)}
                  />
                  <span className="tilde-clear-data-checkbox-box" aria-hidden="true">
                    {checked ? <CheckIcon size={12} strokeWidth={2.4} /> : null}
                  </span>
                  <span className="tilde-clear-data-row-icon" aria-hidden="true">
                    <IconComponent size={14} />
                  </span>
                  <span className="tilde-clear-data-row-body">
                    <span className="tilde-clear-data-row-title-line">
                      <span className="tilde-clear-data-row-title">{item.label}</span>
                      {item.warningPill ? (
                        <span className="tilde-clear-data-warning-pill">{item.warningPill}</span>
                      ) : null}
                    </span>
                    <span className="tilde-clear-data-row-desc">{item.description}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="tilde-clear-data-reassurance" role="note">
          <LockIcon size={14} className="tilde-clear-data-reassurance-icon" />
          <span>
            Bookmarks, open tabs/workspace layout, and installed extensions are never deleted.
          </span>
        </div>

        {lastResult ? (
          <div
            className={`tilde-clear-data-result ${lastResult.ok ? 'is-ok' : 'is-error'}`}
            role={lastResult.ok ? 'status' : 'alert'}
            aria-live={lastResult.ok ? 'polite' : 'assertive'}
          >
            {lastResult.ok ? (
              <CheckIcon size={14} className="tilde-clear-data-result-icon" />
            ) : (
              <XIcon size={14} className="tilde-clear-data-result-icon" />
            )}
            <span className="tilde-clear-data-result-text">
              {lastResult.ok
                ? formatResultSummary(lastResult)
                : lastResult.error?.trim() || 'Could not clear browsing data.'}
            </span>
          </div>
        ) : null}

        {confirming ? (
          <div className="tilde-clear-data-confirm" role="alertdialog" aria-label="Confirm clearing browsing data">
            <p className="tilde-clear-data-confirm-text">
              {buildConfirmationMessage(range, categories.cookiesAndSiteData, normalizedHost)}
            </p>
            <div className="tilde-clear-data-confirm-actions">
              <button
                type="button"
                className="tilde-clear-data-btn tilde-clear-data-btn--secondary"
                disabled={isBusy}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="tilde-clear-data-btn tilde-clear-data-btn--danger"
                disabled={!hasSelection || isBusy}
              >
                <Trash2Icon size={13} />
                <span>{isBusy ? 'Clearing…' : 'Confirm & Clear'}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="tilde-clear-data-footer">
            <span className="tilde-clear-data-summary">
              {hasSelection
                ? `${selectedCount} ${selectedCount === 1 ? 'category' : 'categories'} · ${rangeLabelFor(range)}${
                    normalizedHost ? ` · ${normalizedHost}` : ' · All sites'
                  }`
                : 'Select at least one category to clear.'}
            </span>
            <button
              type="submit"
              className="tilde-clear-data-btn tilde-clear-data-btn--danger"
              disabled={!hasSelection || isBusy}
            >
              <Trash2Icon size={13} />
              <span>{isBusy ? 'Clearing…' : 'Clear Data'}</span>
            </button>
          </div>
        )}
      </form>
    </section>
  );
}
