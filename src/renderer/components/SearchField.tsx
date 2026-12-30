// The field that searches conversations by title: above the list of one account, and in the panel that searches all of
// them. What is typed stays in the panel that is open (its state), and is gone when it closes.
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useApp } from '../ctx.ts';
import { IconClose, IconSearch } from './icons.tsx';
import { IconButton } from './primitives.tsx';
import './search.css';

/** `onInput` = the panel's own setter. `start`: ready to type in as soon as it is there (the app gives the panel the keyboard). */
export function SearchField({ value, onInput, label, start = false }: { value: string; onInput(value: string): void; label: string; start?: boolean }) {
  const { t, typing, clearSearch } = useApp();
  const input = useRef<HTMLInputElement>(null);
  const inUse = useRef(typing);
  inUse.current = typing;
  useEffect(() => {
    if (start) input.current?.focus();
    // the field can go while it is in use: with the last conversation of the account
    return () => inUse.current(false);
  }, []);
  // Escape empties the field first (App.tsx); set before the next key can arrive
  useLayoutEffect(() => {
    clearSearch.current = value === '' ? null : () => onInput('');
    return () => {
      clearSearch.current = null;
    };
  }, [value]);
  return (
    <div
      class="search"
      role="search"
      // the glass and the edge belong to the field: a press there puts the caret into it
      onMouseDown={(e) => {
        if ((e.target as Element).closest('button')) return;
        typing(true);
        if (e.target === input.current) return;
        e.preventDefault();
        input.current?.focus();
      }}
    >
      <IconSearch size={14} />
      <input
        ref={input}
        type="text"
        role="searchbox"
        class="search__field"
        data-act="search-field"
        value={value}
        placeholder={t('search.placeholder')}
        aria-label={label}
        // empty, it stands where the page begins; a text has its own direction
        dir={value === '' ? undefined : 'auto'}
        autocomplete="off"
        spellcheck={false}
        onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
      />
      {value === '' ? null : (
        <IconButton label={t('search.clear')} class="ibtn--xs" data-act="search-clear" onClick={() => {
          onInput('');
          typing(true);
          input.current?.focus();
        }}>
          <IconClose size={12} />
        </IconButton>
      )}
    </div>
  );
}
