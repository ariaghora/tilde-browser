import { forwardRef } from 'react';
import type {
  ButtonHTMLAttributes,
  ChangeEvent,
  ForwardedRef,
  HTMLAttributes,
  InputHTMLAttributes,
  KeyboardEvent,
  MouseEvent,
  ReactElement,
  ReactNode,
  Ref,
  SelectHTMLAttributes,
} from 'react';

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

/* -------------------------------------------------------------------------- */
/* Switch                                                                     */
/* -------------------------------------------------------------------------- */

export interface SwitchProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    'onChange' | 'type' | 'role'
  > {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  { checked, onCheckedChange, disabled = false, className, onClick, ...rest },
  ref,
) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (!event.defaultPrevented && !disabled) {
      onCheckedChange(!checked);
    }
  };

  return (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      data-checked={checked ? 'true' : 'false'}
      disabled={disabled}
      className={cx('tilde-switch', className)}
      onClick={handleClick}
      {...rest}
    >
      <span className="tilde-switch-thumb" aria-hidden="true" />
    </button>
  );
});

/* -------------------------------------------------------------------------- */
/* Select                                                                     */
/* -------------------------------------------------------------------------- */

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string = string>
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'defaultValue'> {
  value?: T;
  defaultValue?: T;
  options?: ReadonlyArray<SelectOption<T>>;
  onValueChange?: (value: T) => void;
  wrapperClassName?: string;
}

function SelectInner<T extends string = string>(
  {
    value,
    defaultValue,
    options,
    onValueChange,
    onChange,
    className,
    wrapperClassName,
    children,
    ...rest
  }: SelectProps<T>,
  ref: ForwardedRef<HTMLSelectElement>,
) {
  const handleChange = (event: ChangeEvent<HTMLSelectElement>) => {
    onChange?.(event);
    if (!event.defaultPrevented) {
      onValueChange?.(event.target.value as T);
    }
  };

  return (
    <span className={cx('tilde-select-wrap', wrapperClassName)}>
      <select
        ref={ref}
        value={value}
        defaultValue={defaultValue}
        className={cx('tilde-select', className)}
        onChange={handleChange}
        {...rest}
      >
        {options
          ? options.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.label}
              </option>
            ))
          : children}
      </select>
      <span className="tilde-select-chevron" aria-hidden="true">
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path d="m7 15 5 5 5-5" />
          <path d="m7 9 5-5 5 5" />
        </svg>
      </span>
    </span>
  );
}

export const Select = forwardRef(SelectInner) as <T extends string = string>(
  props: SelectProps<T> & { ref?: Ref<HTMLSelectElement> },
) => ReactElement;

/* -------------------------------------------------------------------------- */
/* SegmentedControl                                                           */
/* -------------------------------------------------------------------------- */

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string = string>
  extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange'> {
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  disabled?: boolean;
  /** When true, clicking the already-selected segment still invokes `onValueChange`. */
  allowReselect?: boolean;
}

function SegmentedControlInner<T extends string = string>(
  {
    value,
    onValueChange,
    options,
    disabled = false,
    allowReselect = false,
    className,
    role = 'radiogroup',
    onKeyDown,
    ...rest
  }: SegmentedControlProps<T>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || disabled) {
      return;
    }

    if (
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowLeft' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }

    const enabledOptions = options.filter((option) => !option.disabled);
    if (enabledOptions.length === 0) {
      return;
    }

    event.preventDefault();
    const currentIndex = enabledOptions.findIndex(
      (option) => option.value === value,
    );

    let nextOption: SegmentedOption<T> | undefined;
    if (event.key === 'Home') {
      nextOption = enabledOptions[0];
    } else if (event.key === 'End') {
      nextOption = enabledOptions[enabledOptions.length - 1];
    } else if (event.key === 'ArrowRight') {
      const nextIndex =
        currentIndex < 0 ? 0 : (currentIndex + 1) % enabledOptions.length;
      nextOption = enabledOptions[nextIndex];
    } else {
      const prevIndex =
        currentIndex <= 0
          ? enabledOptions.length - 1
          : (currentIndex - 1) % enabledOptions.length;
      nextOption = enabledOptions[prevIndex];
    }

    if (!nextOption) {
      return;
    }

    if (nextOption.value !== value) {
      onValueChange(nextOption.value);
    }

    const targetButton = event.currentTarget.querySelector<HTMLButtonElement>(
      `[data-segment-value="${CSS.escape(nextOption.value)}"]`,
    );
    targetButton?.focus();
  };

  return (
    <div
      ref={ref}
      role={role}
      data-disabled={disabled ? 'true' : undefined}
      className={cx('tilde-segmented', className)}
      onKeyDown={handleKeyDown}
      {...rest}
    >
      {options.map((option) => {
        const isSelected = option.value === value;
        const isDisabled = disabled || Boolean(option.disabled);
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isSelected}
            data-selected={isSelected ? 'true' : undefined}
            data-segment-value={option.value}
            tabIndex={isSelected ? 0 : -1}
            disabled={isDisabled}
            title={option.title}
            className="tilde-segmented-item"
            onClick={() => {
              if (!isDisabled && (allowReselect || option.value !== value)) {
                onValueChange(option.value);
              }
            }}
          >
            {option.icon}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export const SegmentedControl = forwardRef(SegmentedControlInner) as <
  T extends string = string,
>(
  props: SegmentedControlProps<T> & { ref?: Ref<HTMLDivElement> },
) => ReactElement;

/* -------------------------------------------------------------------------- */
/* TextField                                                                  */
/* -------------------------------------------------------------------------- */

export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Convenience value change handler invoked alongside `onChange`. */
  onValueChange?: (value: string) => void;
  /** Marks the field invalid with `--color-danger` hairline. */
  invalid?: boolean;
  /** Applies `--font-mono` (intended for URLs, code, and technical identifiers). */
  monospace?: boolean;
  /** Optional leading icon or adornment rendered inside the input well. */
  leading?: ReactNode;
  /** Optional trailing icon or clear action rendered inside the input well. */
  trailing?: ReactNode;
  /** Additional class name for the wrapper when `leading` or `trailing` is provided. */
  wrapperClassName?: string;
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(
  function TextField(
    {
      onValueChange,
      onChange,
      invalid = false,
      monospace = false,
      leading,
      trailing,
      className,
      wrapperClassName,
      disabled,
      type = 'text',
      'aria-invalid': ariaInvalid,
      ...rest
    },
    ref,
  ) {
    const isInvalid = invalid || ariaInvalid === true || ariaInvalid === 'true';

    const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
      onChange?.(event);
      if (!event.defaultPrevented) {
        onValueChange?.(event.target.value);
      }
    };

    const hasSlots = leading != null || trailing != null;

    if (!hasSlots) {
      return (
        <input
          ref={ref}
          type={type}
          disabled={disabled}
          aria-invalid={isInvalid ? true : ariaInvalid}
          data-invalid={isInvalid ? 'true' : undefined}
          data-mono={monospace ? 'true' : undefined}
          className={cx('tilde-input', className)}
          onChange={handleChange}
          {...rest}
        />
      );
    }

    return (
      <div
        className={cx('tilde-input-wrap', wrapperClassName)}
        data-invalid={isInvalid ? 'true' : undefined}
        data-disabled={disabled ? 'true' : undefined}
      >
        {leading != null && <span className="tilde-input-slot">{leading}</span>}
        <input
          ref={ref}
          type={type}
          disabled={disabled}
          aria-invalid={isInvalid ? true : ariaInvalid}
          data-invalid={isInvalid ? 'true' : undefined}
          data-mono={monospace ? 'true' : undefined}
          className={cx('tilde-input', 'tilde-input--embedded', className)}
          onChange={handleChange}
          {...rest}
        />
        {trailing != null && <span className="tilde-input-slot">{trailing}</span>}
      </div>
    );
  },
);
