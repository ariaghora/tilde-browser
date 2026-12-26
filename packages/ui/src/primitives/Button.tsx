import { forwardRef } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export type ButtonVariant = 'default' | 'secondary' | 'quiet' | 'destructive';
export type ButtonSize = 'md' | 'sm';
export type DestructiveEmphasis = 'fill' | 'solid' | 'quiet';

export interface ButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** Visual variant. Defaults to `'secondary'`. Use `'default'` for the primary system-blue action. */
  variant?: ButtonVariant;
  /** Control height: `'md'` (`28px`, default) or `'sm'` (`24px`). */
  size?: ButtonSize;
  /** Optional emphasis for `variant="destructive"`: `'fill'` (default), `'solid'`, or `'quiet'`. */
  emphasis?: DestructiveEmphasis;
  /** Optional leading 16px icon slot. */
  leadingIcon?: ReactNode;
  /** Optional trailing 16px icon slot. */
  trailingIcon?: ReactNode;
  /** Native button type. Defaults to `'button'`. */
  type?: 'button' | 'submit' | 'reset';
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    emphasis,
    leadingIcon,
    trailingIcon,
    type = 'button',
    className,
    children,
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      data-variant={variant}
      data-size={size === 'sm' ? 'sm' : undefined}
      data-emphasis={variant === 'destructive' ? emphasis : undefined}
      className={cx('tilde-btn', `tilde-btn--${variant}`, className)}
      {...rest}
    >
      {leadingIcon}
      {children}
      {trailingIcon}
    </button>
  );
});

export type IconButtonTone = 'neutral' | 'destructive';

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** Accessible label; populates `aria-label` and `title` when not explicitly overridden. */
  label?: string;
  /** Active/toggled state using canonical `--color-accent-fill` and `--color-accent`. */
  active?: boolean;
  /** Visual tone. Defaults to `'neutral'`. */
  tone?: IconButtonTone;
  /** Native button type. Defaults to `'button'`. */
  type?: 'button' | 'submit' | 'reset';
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    {
      label,
      active = false,
      tone = 'neutral',
      type = 'button',
      className,
      title,
      'aria-label': ariaLabel,
      ...rest
    },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        aria-label={ariaLabel ?? label}
        title={title ?? label}
        data-active={active ? 'true' : undefined}
        data-tone={tone === 'destructive' ? 'destructive' : undefined}
        className={cx('tilde-icon-btn', className)}
        {...rest}
      />
    );
  },
);
