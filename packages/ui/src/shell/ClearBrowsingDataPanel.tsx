import { useEffect, useId, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { CheckIcon, ChevronsUpDownIcon, XIcon } from '../shared/icons';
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
  caption?: string;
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
  },
  {
    key: 'cookiesAndSiteData',
    label: 'Cookies & site data',
    caption: 'Signs you out of most sites',
  },
  {
    key: 'cache',
    label: 'Cached images & files',
  },
  {
    key: 'downloads',
    label: 'Download list',
    caption: 'Keeps files on disk',
  },
  {
    key: 'permissions',
    label: 'Site permissions',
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
  return `Cleared ${parts.join(', ')}.`;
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
      className="tilde-clear-data-panel"
      aria-labelledby={headingId}
    >
      <div className="tilde-clear-data-header">
        <h2 id={headingId} className="tilde-clear-data-title">
          Clear Browsing Data
        </h2>
      </div>

      <form className="tilde-clear-data-form" onSubmit={handleSubmit}>
        <div className="tilde-clear-data-group">
          <div className="tilde-clear-data-pref-row">
            <label htmlFor={rangeLabelId} className="tilde-clear-data-pref-label">
              Time range
            </label>
            <div className="tilde-clear-data-select-wrap">
              <select
                id={rangeLabelId}
                className="tilde-clear-data-select"
                value={range}
                disabled={isBusy}
                onChange={(event) => handleRangeChange(event.target.value as ClearBrowsingDataRange)}
              >
                {TIME_RANGES.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
              <ChevronsUpDownIcon size={12} className="tilde-clear-data-select-chevron" />
            </div>
          </div>

          <div className="tilde-clear-data-pref-row">
            <label htmlFor={hostInputId} className="tilde-clear-data-pref-label">
              Site
            </label>
            <div className="tilde-clear-data-host-field">
              <input
                id={hostInputId}
                type="text"
                className="tilde-clear-data-host-input"
                value={hostInput}
                disabled={isBusy}
                placeholder="All sites"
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
                </button>
              ) : null}
            </div>
          </div>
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
              {allSelected ? 'Deselect all' : 'Select all'}
            </button>
          </div>
          <div className="tilde-clear-data-group">
            {CATEGORY_OPTIONS.map((item) => {
              const checked = categories[item.key];
              return (
                <label
                  key={item.key}
                  className={`tilde-clear-data-row${checked ? ' is-checked' : ''}${
                    isBusy ? ' is-disabled' : ''
                  }`}
                >
                  <input
                    type="checkbox"
                    className="tilde-clear-data-checkbox-native"
                    checked={checked}
                    disabled={isBusy}
                    onChange={() => handleToggleCategory(item.key)}
                  />
                  <span className="tilde-clear-data-checkbox-box" aria-hidden="true">
                    {checked ? <CheckIcon size={11} strokeWidth={2.6} /> : null}
                  </span>
                  <span className="tilde-clear-data-row-body">
                    <span className="tilde-clear-data-row-title">{item.label}</span>
                    {item.caption ? (
                      <span className="tilde-clear-data-row-desc">{item.caption}</span>
                    ) : null}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {lastResult ? (
          <div
            className={`tilde-clear-data-result ${lastResult.ok ? 'is-ok' : 'is-error'}`}
            role={lastResult.ok ? 'status' : 'alert'}
            aria-live={lastResult.ok ? 'polite' : 'assertive'}
          >
            {lastResult.ok ? (
              <CheckIcon size={13} className="tilde-clear-data-result-icon" />
            ) : (
              <XIcon size={13} className="tilde-clear-data-result-icon" />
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
                className="tilde-clear-data-btn tilde-clear-data-btn--danger-solid"
                disabled={!hasSelection || isBusy}
              >
                {isBusy ? 'Clearing…' : 'Clear Data'}
              </button>
            </div>
          </div>
        ) : (
          <div className="tilde-clear-data-footer">
            <span className="tilde-clear-data-summary">
              {hasSelection
                ? `${selectedCount} selected, ${rangeLabelFor(range)}${
                    normalizedHost ? `, ${normalizedHost}` : ''
                  }`
                : 'Select at least one item.'}
            </span>
            <button
              type="submit"
              className="tilde-clear-data-btn tilde-clear-data-btn--danger"
              disabled={!hasSelection || isBusy}
            >
              {isBusy ? 'Clearing…' : 'Clear Data…'}
            </button>
          </div>
        )}
      </form>
    </section>
  );
}
