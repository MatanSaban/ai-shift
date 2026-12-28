// Account pieces shared by the account panel and Settings: the editable account name, the inline
// "remove from AI-Shift" / "disconnect" question, and the switch that lets conversations move to the account.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { AccountState } from '../../shared/contract.ts';
import { useApp, type Ctx } from '../ctx.ts';
import { COMPANY } from '../../shared/company.ts';
import { accountConf, accountLabel, renameValue } from '../format.ts';
import type { Key } from '../i18n.ts';
import { IconPencil } from './icons.tsx';
import { AskButton, Bdi, IconButton, Switch } from './primitives.tsx';

export const NAME_MAX = 40;

/** Stores a new name for the account (`null` = back to the automatic name). Only the one account is patched. */
export function saveAccountLabel(ctx: Pick<Ctx, 'state' | 'dispatch'>, account: AccountState, raw: string): void {
  const conf = accountConf(ctx.state.settings, account.id);
  const next = renameValue(raw, account.defaultLabel || account.label, NAME_MAX);
  if (next === conf.label) return;
  ctx.dispatch({ type: 'settings.patch', patch: { accounts: { [account.id]: { ...conf, label: next } } } });
}

/**
 * The account name in the panel header with a small pencil. Editing turns it into an
 * input: Enter or leaving the field saves, Esc cancels, an empty value returns to the
 * automatic name. `onEditing` tells the app to make the window focusable meanwhile.
 */
export function AccountName({ account, onEditing, startEditing = false }: { account: AccountState; onEditing(on: boolean): void; startEditing?: boolean }) {
  const ctx = useApp();
  const { t, state } = ctx;
  const label = accountLabel(state, account.id);
  const [editing, setEditing] = useState(startEditing);
  const [value, setValue] = useState(label);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  // latest values for the unmount save (the panel can close while the field is open)
  const live = useRef({ editing, value, ctx, account });
  live.current = { editing, value, ctx, account };

  useEffect(() => {
    onEditing(editing);
    if (editing) {
      const el = input.current;
      el?.focus();
      el?.select();
    }
  }, [editing]);

  useEffect(
    () => () => {
      const l = live.current;
      if (l.editing && !done.current) saveAccountLabel(l.ctx, l.account, l.value);
      onEditing(false);
    },
    [],
  );

  const start = () => {
    done.current = false;
    setValue(label);
    setEditing(true);
  };
  const commit = () => {
    if (done.current) return;
    done.current = true;
    saveAccountLabel(live.current.ctx, account, live.current.value);
    setEditing(false);
  };
  const cancel = () => {
    done.current = true;
    setEditing(false);
  };

  if (editing) {
    return (
      <input
        ref={input}
        class="input name-input"
        data-act="rename-input"
        value={value}
        maxLength={NAME_MAX}
        placeholder={account.defaultLabel || account.label}
        aria-label={t('account.rename')}
        title={t('account.rename_hint')}
        dir="auto"
        spellcheck={false}
        onInput={(e) => setValue((e.currentTarget as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            // keep Esc for the field: the panel stays open
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
        onBlur={commit}
      />
    );
  }
  return (
    <>
      <h2>
        <Bdi>{label}</Bdi>
      </h2>
      <IconButton label={t('account.rename')} class="ibtn--xs name-edit" data-act="rename" onClick={start}>
        <IconPencil size={14} />
      </IconButton>
    </>
  );
}

/** How this account can leave AI-Shift, and the question before it: it names what is deleted and what stays. */
function leaving(account: AccountState): { action: 'account.remove' | 'account.disconnect'; act: 'remove' | 'disconnect'; question: Key } | null {
  const codex = account.provider === 'codex';
  if (account.removable) return { action: 'account.remove', act: 'remove', question: codex ? 'account.remove_confirm_codex' : 'account.remove_confirm' };
  if (account.disconnectable) return { action: 'account.disconnect', act: 'disconnect', question: codex ? 'account.disconnect_confirm_codex' : 'account.disconnect_confirm_claude' };
  return null;
}

/** "Remove" (an account added here) or "Disconnect" (one that was found: only its sign-in goes), with the question in place. */
export function RemoveAccount({ account, size = 'sm', initial = false }: { account: AccountState; size?: 'sm' | 'md'; initial?: boolean }) {
  const { t, dispatch } = useApp();
  const leave = leaving(account);
  if (!leave) return null;
  return (
    <AskButton
      act={leave.act}
      label={t(`account.${leave.act}`)}
      question={t(leave.question)}
      no={t('account.remove_cancel')}
      size={size}
      initial={initial}
      onYes={() => dispatch({ type: leave.action, accountId: account.id })}
    />
  );
}

/** Lets conversations move to this account, or stops it. Off until the user switches it on (src/engine/settings.ts). */
export function allowMoves(ctx: Pick<Ctx, 'state' | 'dispatch'>, accountId: string, on: boolean, ev?: Event): void {
  ctx.dispatch({ type: 'settings.patch', patch: { accounts: { [accountId]: { ...accountConf(ctx.state.settings, accountId), target: on } } } }, ev);
}

/** The same as a switch, with the company that gets what is moved. */
export function AllowMoves({ account }: { account: AccountState }) {
  const ctx = useApp();
  const { t, state } = ctx;
  const on = accountConf(state.settings, account.id).target;
  return (
    <div class="row row--top target" data-act="target">
      <span class="row__label">
        {t('target.switch')}
        <span class="row__hint">{on ? '' : `${t('target.switch.off')} `}{t('target.switch.hint', { company: COMPANY[account.provider] })}</span>
      </span>
      <Switch label={t('target.switch')} checked={on} onChange={(v) => allowMoves(ctx, account.id, v)} />
    </div>
  );
}
