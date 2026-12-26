import { forwardRef } from 'react';
import type {
  ButtonHTMLAttributes,
  HTMLAttributes,
  KeyboardEvent,
  ReactNode,
} from 'react';

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

/**
 * Native macOS menu container.
 *
 * Layering note (AGENTS.md): Mount `Menu` exclusively inside top-layer overlay
 * hosts (such as `#top-popover` / `TopPopoverHost`), never inside base shell
 * chrome (`chromeView`, `#pane-header`, or `#floating-pane`).
 */
export interface MenuProps extends HTMLAttributes<HTMLDivElement> {}

export const Menu = forwardRef<HTMLDivElement, MenuProps>(function Menu(
  { className, role = 'menu', onKeyDown, ...rest },
  ref,
) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }

    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }

    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled]):not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([disabled]):not([aria-disabled="true"]), [role="menuitemradio"]:not([disabled]):not([aria-disabled="true"])',
      ),
    );
    if (items.length === 0) {
      return;
    }

    event.preventDefault();
    const currentIndex = items.findIndex((item) => item === document.activeElement);

    if (event.key === 'Home') {
      items[0]?.focus();
      return;
    }
    if (event.key === 'End') {
      items[items.length - 1]?.focus();
      return;
    }
    if (event.key === 'ArrowDown') {
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
      items[nextIndex]?.focus();
      return;
    }
    const prevIndex =
      currentIndex <= 0 ? items.length - 1 : (currentIndex - 1) % items.length;
    items[prevIndex]?.focus();
  };

  return (
    <div
      ref={ref}
      role={role}
      className={cx('tilde-menu', className)}
      onKeyDown={handleKeyDown}
      {...rest}
    />
  );
});

export type MenuItemTone = 'default' | 'destructive';

export interface MenuItemProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** Optional 16px leading icon. */
  icon?: ReactNode;
  /** Optional right-aligned monospace shortcut text (rendered without keycap boxes). */
  shortcut?: string;
  /** Optional trailing adornment (e.g., checkmark or submenu chevron). */
  trailing?: ReactNode;
  /** Keyboard-selected state rendered with flat `--color-accent-fill` and no border. */
  selected?: boolean;
  /** Visual tone. Defaults to `'default'`. */
  tone?: MenuItemTone;
  /** Shorthand for `tone="destructive"`. */
  destructive?: boolean;
}

export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(
  function MenuItem(
    {
      icon,
      shortcut,
      trailing,
      selected = false,
      tone = 'default',
      destructive = false,
      role = 'menuitem',
      className,
      children,
      ...rest
    },
    ref,
  ) {
    const isDestructive = destructive || tone === 'destructive';

    return (
      <button
        ref={ref}
        type="button"
        role={role}
        data-selected={selected ? 'true' : undefined}
        data-tone={isDestructive ? 'destructive' : undefined}
        className={cx(
          'tilde-menu-item',
          isDestructive && 'tilde-menu-item--destructive',
          className,
        )}
        {...rest}
      >
        {icon != null && <span className="tilde-menu-item-icon">{icon}</span>}
        <span className="tilde-menu-item-label">{children}</span>
        {shortcut && <span className="tilde-menu-item-shortcut">{shortcut}</span>}
        {trailing != null && (
          <span className="tilde-menu-item-trailing">{trailing}</span>
        )}
      </button>
    );
  },
);

export interface MenuSeparatorProps extends HTMLAttributes<HTMLDivElement> {}

export const MenuSeparator = forwardRef<HTMLDivElement, MenuSeparatorProps>(
  function MenuSeparator({ className, role = 'separator', ...rest }, ref) {
    return (
      <div
        ref={ref}
        role={role}
        className={cx('tilde-menu-sep', className)}
        {...rest}
      />
    );
  },
);

export interface MenuSectionLabelProps extends HTMLAttributes<HTMLDivElement> {}

export const MenuSectionLabel = forwardRef<HTMLDivElement, MenuSectionLabelProps>(
  function MenuSectionLabel({ className, role = 'presentation', ...rest }, ref) {
    return (
      <div
        ref={ref}
        role={role}
        className={cx('tilde-menu-label', className)}
        {...rest}
      />
    );
  },
);
