// Searches the conversations of all accounts by title: the ones that match, under the name of their account, as the
// same rows with the same buttons as in the panel of the account.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../ctx.ts';
import { accountLabel, visibleAccounts } from '../format.ts';
import { searchWords, titleMatches } from '../search.ts';
import { TaskList } from './AccountPanel.tsx';
import { IconClose } from './icons.tsx';
import { Bdi, Dot, IconButton } from './primitives.tsx';
import { SearchField } from './SearchField.tsx';

export function SearchPanel({ phase, onClose, onAdd }: { phase: string; onClose(): void; onAdd(): void }) {
  const { t, state } = useApp();
  const [query, setQuery] = useState('');
  // the marked conversations of each account: other words can take its list away and bring it back
  const [marks, setMarks] = useState<Record<string, string[]>>({});
  const words = searchWords(query);
  const found = words.length === 0 ? [] : visibleAccounts(state)
    .map((account) => ({ account, tasks: account.tasks.filter((x) => titleMatches(x.title, words)) }))
    .filter((x) => x.tasks.length > 0);
  // other words = another list, read from its top
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query]);
  return (
    <section class={`panel panel--search layer is-${phase}`} data-solid aria-label={t('search.title')}>
      <header class="panel__head">
        <div class="panel__title">
          <h2>{t('search.title')}</h2>
        </div>
        <div class="panel__tools">
          <IconButton label={t('panel.close')} onClick={onClose}>
            <IconClose />
          </IconButton>
        </div>
      </header>
      <div class="found__field">
        <SearchField value={query} onInput={setQuery} label={t('search.label.all')} start />
      </div>
      <div class="found" ref={list}>
        {words.length === 0 ? <div class="empty" data-act="search-hint">{t('search.hint')}</div> : null}
        {words.length > 0 && found.length === 0 ? <div class="empty" role="status" data-act="search-none">{t('search.none')}</div> : null}
        {found.map(({ account, tasks }) => (
          <div class="found__account" key={account.id} data-account={account.id}>
            <TaskList account={account} tasks={tasks} words={words} marks={[marks[account.id] ?? [], (ids) => setMarks({ ...marks, [account.id]: ids })]} title={<><Dot health={account.health} /><Bdi>{accountLabel(state, account.id)}</Bdi></>} onAdd={onAdd} />
          </div>
        ))}
      </div>
    </section>
  );
}
