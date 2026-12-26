import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { LockIcon, XIcon } from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
import './hud-overlays.css';

export interface HttpAuthPromptSnapshot {
  requestId: string;
  paneId: string;
  host: string;
  port: number;
  realm: string;
  scheme: string;
  isProxy: boolean;
}

export interface HttpAuthCredentials {
  username: string;
  password: string;
}

export interface HttpAuthPromptProps {
  prompt: HttpAuthPromptSnapshot | null;
  onSubmit: (credentials: HttpAuthCredentials) => void;
  onCancel: () => void;
  className?: string;
}

function EyeIcon() {
  return (
    <svg
      width={15}
      height={15}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg
      width={15}
      height={15}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

function formatHostPort(host: string, port: number): string {
  const cleanHost = host.trim();
  const displayHost =
    cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost;
  if (Number.isFinite(port) && port > 0) {
    return `${displayHost}:${port}`;
  }
  return displayHost;
}

/**
 * Centered Liquid Glass modal for HTTP Basic/Digest/Proxy authentication.
 * Auto-focuses the username input on each new request, supports Enter to submit,
 * and Escape / Cancel to dismiss cleanly.
 */
export function HttpAuthPrompt({
  prompt,
  onSubmit,
  onCancel,
  className,
}: HttpAuthPromptProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const usernameRef = useRef<HTMLInputElement | null>(null);
  const [cardRef, lens] = useLiquidGlassLens();

  const titleId = useId();
  const descriptionId = useId();
  const usernameId = useId();
  const passwordId = useId();

  const requestId = prompt?.requestId ?? null;

  useEffect(() => {
    if (!requestId) {
      return undefined;
    }
    setUsername('');
    setPassword('');
    setShowPassword(false);
    const frame = window.requestAnimationFrame(() => {
      usernameRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [requestId]);

  useEffect(() => {
    if (!prompt) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [prompt, onCancel]);

  if (!prompt) {
    return null;
  }

  const hostPort = formatHostPort(prompt.host, prompt.port);
  const realm = prompt.realm.trim();
  const scheme = prompt.scheme.trim();

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSubmit({ username, password });
  };

  return (
    <div
      className="tilde-http-auth-backdrop"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className={`tilde-http-auth-card${lens ? ' has-lens' : ''}${className ? ` ${className}` : ''}`}
        style={lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined}
        onPointerMove={trackGlassPointer}
      >
        {lens ? <LiquidGlassLensFilter lens={lens} /> : null}

        <div className="tilde-http-auth-header">
          <div className="tilde-http-auth-icon" aria-hidden="true">
            <LockIcon size={16} />
          </div>
          <div className="tilde-http-auth-heading">
            <div className="tilde-http-auth-title-row">
              <h2 id={titleId} className="tilde-http-auth-title">
                {prompt.isProxy ? 'Proxy authentication' : 'Sign in'}
              </h2>
              <span className="tilde-http-auth-badges">
                {prompt.isProxy ? (
                  <span className="tilde-http-auth-badge tilde-http-auth-badge--proxy">
                    Proxy
                  </span>
                ) : null}
                {scheme ? <span className="tilde-http-auth-badge">{scheme}</span> : null}
              </span>
            </div>
            <p className="tilde-http-auth-origin">{hostPort}</p>
          </div>
          <button
            type="button"
            className="tilde-http-auth-close"
            title="Cancel (Esc)"
            aria-label="Cancel authentication"
            onClick={onCancel}
          >
            <XIcon size={15} />
          </button>
        </div>

        <p id={descriptionId} className="tilde-http-auth-realm">
          {realm ? (
            <>
              <span className="tilde-http-auth-realm-label">Realm: </span>
              <span className="tilde-http-auth-realm-value">“{realm}”</span>
            </>
          ) : (
            <span>
              {prompt.isProxy
                ? 'This proxy server requires credentials to continue.'
                : 'This site requires a username and password to continue.'}
            </span>
          )}
        </p>

        <form className="tilde-http-auth-form" onSubmit={handleSubmit}>
          <div className="tilde-http-auth-field">
            <label htmlFor={usernameId} className="tilde-http-auth-label">
              Username
            </label>
            <div className="tilde-http-auth-input-wrap">
              <input
                ref={usernameRef}
                id={usernameId}
                name="username"
                type="text"
                className="tilde-http-auth-input"
                value={username}
                placeholder="Username"
                autoComplete="username"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>
          </div>

          <div className="tilde-http-auth-field">
            <label htmlFor={passwordId} className="tilde-http-auth-label">
              Password
            </label>
            <div className="tilde-http-auth-input-wrap">
              <input
                id={passwordId}
                name="password"
                type={showPassword ? 'text' : 'password'}
                className="tilde-http-auth-input tilde-http-auth-input--password"
                value={password}
                placeholder="Password"
                autoComplete="current-password"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(event) => setPassword(event.target.value)}
              />
              <button
                type="button"
                className="tilde-http-auth-toggle"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                title={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((prev) => !prev)}
              >
                {showPassword ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
          </div>

          <div className="tilde-http-auth-actions">
            <button
              type="button"
              className="tilde-http-auth-btn tilde-http-auth-btn--secondary"
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="tilde-http-auth-btn tilde-http-auth-btn--primary"
            >
              Sign in
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
