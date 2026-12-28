import type { ButtonHTMLAttributes, ComponentChildren, JSX } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import type { Health } from '../../shared/contract.ts';
import { AppCtx } from '../ctx.ts';
import { textDir } from '../format.ts';
import { IconDown } from './icons.tsx';

export { textDir };

export function useUiDir(): 'rtl' | 'ltr' {
  const c = useContext(AppCtx);
  return c?.lang === 'en' ? 'ltr' : 'rtl';
}

/** Isolates a run of text (names, titles, paths) inside the surrounding text. */
export function Bdi({ children, class: cls }: { children: ComponentChildren; class?: string }) {
  const ui = useUiDir();
  const dir = typeof children === 'string' ? textDir(children, ui) : undefined;
  return (
    <bdi class={cls} dir={dir}>
      {children}
    </bdi>
  );
}

/** Numeric run: LTR isolated, fixed-width box so live values do not jump. */
export function Num({ children, w, class: cls }: { children: ComponentChildren; w?: string; class?: string }) {
  return (
    <bdi class={`num ${cls ?? ''}`} style={w ? { minWidth: w } : undefined}>
      {children}
    </bdi>
  );
}

export function Dot({ health, title }: { health: Health | 'transfer' | 'info'; title?: string }) {
  return <span class={`dot dot--${health}`} title={title} aria-hidden={title ? undefined : 'true'} />;
}

export function Meter({ percent, health, stale, size = 'md', title }: { percent: number | null; health: Health; stale?: boolean; size?: 'xs' | 'sm' | 'md'; title?: string }) {
  const p = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <span class={`meter meter--${size} meter--${health}${stale ? ' meter--stale' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} title={title}>
      {health === 'exhausted' ? <span class="meter__hatch" /> : <span class="meter__fill" style={{ inlineSize: `${p}%` }} />}
    </span>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'quiet';
  size?: 'sm' | 'md';
  disabled?: boolean;
  icon?: JSX.Element;
};

export function Button({ variant = 'secondary', size = 'md', icon, children, class: cls, ...rest }: BtnProps) {
  return (
    <button type="button" class={`btn btn--${variant} btn--${size} ${cls ?? ''}`} {...rest}>
      {icon}
      {children ? <span class="btn__label">{children}</span> : null}
    </button>
  );
}

/** A button that asks first: the question comes in its place, with the button that does it and a way back. */
export function AskButton({ act, label, question, yes = label, no, size = 'sm', variant = 'quiet', initial = false, onYes }: { act: string; label: string; question: string; yes?: string; no: string; size?: 'sm' | 'md'; variant?: BtnProps['variant']; initial?: boolean; onYes(): void }) {
  const [asking, setAsking] = useState(initial);
  // the question needs more room than the button: at the bottom of a list it is scrolled into view
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const list = asking ? box.current?.closest('.settings, .pending, .panel__col') : null;
    if (list) list.scrollTop += Math.max(0, box.current!.getBoundingClientRect().bottom + 8 - list.getBoundingClientRect().bottom);
  }, [asking]);
  if (!asking) {
    return (
      <Button size={size} variant={variant} data-act={act} onClick={() => setAsking(true)}>
        {label}
      </Button>
    );
  }
  return (
    <span class="confirm" ref={box} role="group" aria-label={question}>
      <span class="confirm__text">{question}</span>
      <Button size={size} variant="secondary" class="btn--danger" data-act={`${act}-confirm`} onClick={() => {
        setAsking(false);
        onYes();
      }}>
        {yes}
      </Button>
      <Button size={size} variant="quiet" data-act={`${act}-cancel`} onClick={() => setAsking(false)}>
        {no}
      </Button>
    </span>
  );
}

export function IconButton({ label, children, active, class: cls, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean; disabled?: boolean }) {
  return (
    <button type="button" class={`ibtn${active ? ' is-active' : ''} ${cls ?? ''}`} aria-label={label} title={label} aria-pressed={active === undefined ? undefined : active} {...rest}>
      {children}
    </button>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange(v: boolean): void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} class={`switch${checked ? ' is-on' : ''}`} disabled={disabled} onClick={() => onChange(!checked)}>
      <span class="switch__knob" />
    </button>
  );
}

export function Segmented<V extends string>({ value, options, onChange, label, disabled }: { value: V; options: { value: V; label: string }[]; onChange(v: V): void; label: string; disabled?: boolean }) {
  return (
    <div class="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button type="button" role="radio" aria-checked={o.value === value} class={`seg__opt${o.value === value ? ' is-on' : ''}`} disabled={disabled} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A part that opens on a click; closed, its content is not there at all (nothing to tab into). */
export function Disclosure({ label, hint, act, initial = false, children }: { label: string; hint?: string; act: string; initial?: boolean; children: ComponentChildren }) {
  const [open, setOpen] = useState(initial);
  return (
    <div class={`fold${open ? ' is-open' : ''}`}>
      <button type="button" class="fold__head" aria-expanded={open} data-act={act} onClick={() => setOpen(!open)}>
        <span class="fold__label">{label}</span>
        {hint ? <span class="fold__hint">{hint}</span> : null}
        <IconDown />
      </button>
      {open ? <div class="fold__body">{children}</div> : null}
    </div>
  );
}

export function NumberField({ value, onChange, min, max, step = 1, unit, label, disabled }: { value: number; onChange(v: number): void; min: number; max: number; step?: number; unit: string; label: string; disabled?: boolean }) {
  return (
    <span class={`numfield${disabled ? ' is-disabled' : ''}`}>
      <input
        type="number"
        class="input input--num"
        value={value}
        min={min}
        max={max}
        step={step}
        aria-label={label}
        disabled={disabled}
        onChange={(e) => {
          const v = Number((e.currentTarget as HTMLInputElement).value);
          if (Number.isFinite(v)) onChange(Math.max(min, Math.min(max, Math.round(v / step) * step)));
        }}
      />
      <span class="numfield__unit">{unit}</span>
    </span>
  );
}

/**
 * Renders a translated template with its parameters isolated in <bdi>, so
 * Latin names, titles and numbers inside Hebrew text keep their order.
 */
/** Params that hold account labels: never wrap in the middle. */
const NAME_PARAMS = new Set(['account', 'to', 'provider']);

export function Rich({ text, params }: { text: (p: Record<string, string>) => string; params: Record<string, string | number> }) {
  const tokens: Record<string, string> = {};
  for (const k of Object.keys(params)) tokens[k] = `\u0001${k}\u0001`;
  const parts = text(tokens).split('\u0001');
  const ui = useUiDir();
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return part;
        const v = String(params[part] ?? '');
        return (
          <bdi class={NAME_PARAMS.has(part) ? 'rich__p rich__p--name' : v.length <= 28 ? 'rich__p rich__p--short' : 'rich__p'} dir={textDir(v, ui)}>
            {v}
          </bdi>
        );
      })}
    </>
  );
}

/**
 * A checkbox for marking conversations. A real button with role="checkbox" (Space / Enter
 * toggle it, Tab reaches it), fixed 16 px box, so marking never shifts the row.
 */
export function Check({ checked, onChange, label, disabled, act }: { checked: boolean; onChange(next: boolean): void; label: string; disabled?: boolean; act?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      class={`check${checked ? ' is-on' : ''}`}
      data-act={act}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
    >
      <svg class="check__tick" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M1.8 5.2 4 7.3 8.3 2.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
  );
}
