import { forwardRef } from 'react';
import type { HTMLAttributes, MouseEvent } from 'react';

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export interface PopoverSurfaceProps extends HTMLAttributes<HTMLDivElement> {}

export const PopoverSurface = forwardRef<HTMLDivElement, PopoverSurfaceProps>(
  function PopoverSurface({ className, ...rest }, ref) {
    return (
      <div
        ref={ref}
        className={cx('tilde-popover', 'tilde-popover-surface', className)}
        {...rest}
      />
    );
  },
);

export interface SheetSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  /** Optional modal scrim wrapper. When true, wraps the sheet in `.tilde-scrim`. */
  scrim?: boolean;
  /** Additional class name applied to the scrim when `scrim` is true. */
  scrimClassName?: string;
  /** Invoked when clicking directly on the scrim backdrop outside the sheet. */
  onScrimClick?: () => void;
}

export const SheetSurface = forwardRef<HTMLDivElement, SheetSurfaceProps>(
  function SheetSurface(
    { className, scrim = false, scrimClassName, onScrimClick, ...rest },
    ref,
  ) {
    const sheet = (
      <div
        ref={ref}
        className={cx('tilde-sheet', 'tilde-sheet-surface', className)}
        {...rest}
      />
    );

    if (!scrim) {
      return sheet;
    }

    const handleScrimMouseDown = (event: MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget) {
        onScrimClick?.();
      }
    };

    return (
      <div
        className={cx('tilde-scrim', scrimClassName)}
        onMouseDown={onScrimClick ? handleScrimMouseDown : undefined}
      >
        {sheet}
      </div>
    );
  },
);

export type HudPillShape = 'rounded' | 'pill';

export interface HudPillProps extends HTMLAttributes<HTMLDivElement> {
  /** Corner geometry: `'rounded'` (`--radius-popover`) or `'pill'` (`--radius-pill`). Defaults to `'rounded'`. */
  shape?: HudPillShape;
}

export const HudPill = forwardRef<HTMLDivElement, HudPillProps>(function HudPill(
  { className, shape = 'rounded', ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      data-shape={shape}
      className={cx('tilde-hud-pill', className)}
      {...rest}
    />
  );
});
