// What a move hands over, and to whom: the question before the first move to another company (src/engine/index.ts,
// `ask`), and the sentence where a move is started.
import type { JSX } from 'preact';
import type { AccountState, ProviderId } from '../../shared/contract.ts';
import { COMPANY } from '../../shared/company.ts';
import { useApp } from '../ctx.ts';
import type { Notice } from '../toastList.ts';
import { Msg } from './Msg.tsx';
import { Button } from './primitives.tsx';
import './moveSafety.css';

/** The company a notice asks about, or null: every other notice. */
export function askedCompany(n: Notice): ProviderId | null {
  const c = n.params?.consent;
  return (c === 'claude' || c === 'codex') && typeof n.params?.transferId === 'string' ? c : null;
}

/** Yes counts for this company from now on; no cancels the move. */
export function ConsentCard({ notice: n, head, onHide }: { notice: Notice; head: JSX.Element; onHide(key: string): void }) {
  const { t, dispatch } = useApp();
  const consent = askedCompany(n)!;
  const company = COMPANY[consent];
  return (
    <div class="toast toast--transfer" role="alert" data-solid data-act="consent">
      <div class="toast__body">
        {head}
        <p class="toast__text">
          <Msg text={n.text} params={n.params} />
        </p>
        <p class="toast__sub consent__what">{t('consent.what', { company })}</p>
        <p class="toast__sub">{t('consent.once', { company })}</p>
        <div class="toast__actions toast__actions--row">
          <Button
            variant="primary"
            data-act="consent-yes"
            onClick={(ev) => {
              onHide(n.id);
              dispatch({ type: 'transfer.confirm', transferId: String(n.params!.transferId), consent }, ev);
            }}
          >
            {t('consent.yes')}
          </Button>
          <Button
            variant="ghost"
            data-act="consent-no"
            onClick={(ev) => {
              onHide(n.id);
              dispatch({ type: 'notice.dismiss', id: n.id }, ev);
            }}
          >
            {t('consent.no')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** One sentence for each kind of target: another account of the same company, or another company. */
export function MoveWhat({ from, to }: { from: string; to: AccountState[] }) {
  const { t, state } = useApp();
  const source = state.accounts.find((a) => a.id === from)?.provider;
  if (!source) return null;
  const lines = new Set(to.map((a) => (a.provider !== source ? t('move.what.company', { company: COMPANY[a.provider] }) : t(source === 'claude' ? 'move.what.same' : 'move.what.codex'))));
  if (to.some((a) => a.provider === 'codex' && a.origin === 'added')) lines.add(t('move.what.codex_added'));
  return (
    <>
      {[...lines].map((line) => (
        <p class="movewhat" key={line} data-act="move-what">{line}</p>
      ))}
    </>
  );
}
