// A moved conversation whose folder is gone from the disk: the Claude app of the other account asks for a folder
// before the conversation can go on. AI-Shift says so wherever the move waits, with the project folder to choose there.
import './folderGone.css';
import { useState } from 'preact/hooks';
import type { TransferInfo } from '../../shared/contract.ts';
import { useApp } from '../ctx.ts';
import { IconCopy } from './icons.tsx';
import { Button } from './primitives.tsx';

export const folderGone = (tr: TransferInfo): boolean => tr.state === 'awaiting_user' && tr.detail === 'transfer.folder_gone';

/** What the app asks for and what to choose; nothing for any other move. `line` = the class of the text. */
export function FolderGone({ tr, line }: { tr: TransferInfo; line: string }) {
  const { t } = useApp();
  if (!folderGone(tr)) return null;
  return (
    <>
      <p class={line} data-act="folder-gone">{t(tr.originFolder ? 'transfer.folder_gone' : 'transfer.folder_gone_unknown')}</p>
      {tr.originFolder ? <FolderToChoose folder={tr.originFolder} /> : null}
    </>
  );
}

/** The whole path, left to right in every language, and a button that copies it. */
export function FolderToChoose({ folder }: { folder: string }) {
  const { t, copy } = useApp();
  const [copied, setCopied] = useState(false);
  return (
    <span class="folder">
      <bdi class="folder__path" dir="ltr" data-act="folder-path">{folder}</bdi>
      <Button
        size="sm"
        variant="secondary"
        icon={<IconCopy />}
        data-act="folder-copy"
        onClick={async () => {
          try { await copy(folder); } catch { return; } // refused = no "Copied"
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        }}
      >
        {copied ? t('notice.copied') : t('folder.copy')}
      </Button>
    </span>
  );
}
