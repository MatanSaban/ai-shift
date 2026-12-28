// Who wrote a line that a transcript keeps under "user"? Only some of them are what the user typed: Claude Code and
// Codex put messages of other agents, notices of background jobs, reminders and the model's own summaries there too.
// In a brief such a text must never stand under the user's name, or an order in it reaches the next agent as the
// user's word. So this is an allow-list: a text counts as typed only when nothing says otherwise.
import { BRIEF_FILE } from './prompt.ts';

export interface Spoken {
  typed: string;
  /** What another agent or a program wrote, with the name of its kind. */
  others: Array<{ kind: string; text: string }>;
  /** The model's summary of the conversation so far, made when it got too long. */
  summary: string;
}

/** Parts that say nothing to the next agent: reminders, the output of a local command, what the editor shows. */
const NOISE = new Set([
  'system-reminder', 'task-notification', 'side-sessions-event', 'command-message', 'command-name', 'command-args', 'command-contents',
  'local-command-stdout', 'local-command-stderr', 'local-command-caveat', 'bash-input', 'bash-stdout', 'bash-stderr',
  'ide_opened_file', 'ide_selection', 'ide_diagnostics', 'new-diagnostics',
  'environment_context', 'user_instructions', 'turn_aborted', 'user_shell_command', 'collaboration_mode', 'skills_instructions',
]);
/** Parts that carry the message of somebody else, wherever in the text they stand. */
const MESSAGE = new Set([
  'teammate-message', 'cross-session-message', 'agent-message', 'peer-message', 'channel', 'subagent_notification', 'scheduled-task',
  'codex_delegation', 'realtime_delegation', 'codex_multi_user_message',
]);
const isPart = (tag: string): boolean => NOISE.has(tag.toLowerCase()) || MESSAGE.has(tag.toLowerCase());

const TAG = /<([A-Za-z][\w-]{0,60})(?=[\s>])[^<>]{0,2000}>/g;
const SUMMARY = /^This session is being continued from a previous conversation/i;
const PREAMBLE = /^(?:Another (?:\w+ )?(?:session|agent|instance)\b|(?:A )?message from (?:the |an? |another )?(?:\w+ )?(?:session|agent|teammate|coordinator|lead)\b|Caveat: The messages below|(?:\w+ ){0,2}hook (?:feedback|blocking error|additional context)\b|Base directory for this skill:|# AGENTS\.md instructions\b|\[(?:SYSTEM|Request interrupted|Image:|Cross-session|Automated|Background|Scheduled)\b)/i;
const DROPPED = /^(?:Caveat: The messages below|Base directory for this skill:|# AGENTS\.md instructions\b|\[(?:Request interrupted|Image:))/i;
/**
 * What the Codex app puts in front of a request: the open file, a selection, a page or a window as text, below a heading
 * or inside a tag of its own. Up to the LAST line that announces the request: what somebody selected can hold one too.
 */
const FRONT = /^\s*(?:#{1,6} |<([A-Za-z][\w-]{0,60})(?=[\s>]))[\s\S]*\n## My request(?: for Codex)?:/;

/** A start tag, or an end tag the way programs write it. */
const MARK = /<(?:([A-Za-z][\w-]{0,60})(?=[\s>])[^<>]{0,2000}|\/([A-Za-z][\w-]{0,60}))>/g;

/**
 * The request in such a text, without what the app put in front of it; every other text as it is. null = the line that
 * announces the request stands inside a part (opened in front of it, closed behind it). Then a program or somebody else
 * wrote that line, and what follows it is not the user's.
 */
export function requestOf(text: string): string | null {
  const front = FRONT.exec(text);
  if (!front || DROPPED.test(text.trimStart())) return text;
  const [{ length: end }, tag] = front;
  if (tag) {
    // the app closes its tag before that line; a message of somebody else goes on to the end of its own
    const close = text.lastIndexOf(`</${tag}>`);
    if (isPart(tag) || close < 0 || close > end) return text;
  }
  const open = new Set<string>();
  for (const m of text.matchAll(MARK)) {
    if (m[1] && m.index < end) open.add(m[1].toLowerCase());
    else if (m[2] && m.index > end && isPart(m[2]) && open.has(m[2].toLowerCase())) return null;
  }
  return text.slice(end).trim() || null; // nothing typed, only files or a long paste (the app keeps that in a file): the names of the files stay
}

/**
 * Takes the parts with a noise tag out. null = nobody can tell where such a part ends: a file that somebody selected or
 * the output of a command can hold the end tag itself, and what follows it would pass for typed. So the tags have to
 * fit into each other, and nothing may stand between two parts (a text that closes its part early has to open one again).
 * Forward only: a text full of tags that never close costs nothing.
 */
function withoutNoise(s: string): string | null {
  const marks = [...s.matchAll(MARK)].map((m) => ({ name: (m[1] ?? m[2]).toLowerCase(), isEnd: !m[1], from: m.index, to: m.index + m[0].length })).filter((m) => NOISE.has(m.name));
  const lastEnd = new Map(marks.filter((m) => m.isEnd).map((m) => [m.name, m.from]));
  const open: string[] = [];
  let out: string | null = null;
  let from = 0; // of the text behind the last part
  for (const m of marks) {
    if (m.isEnd) {
      if (open.pop() !== m.name) return null;
      from = m.to;
    } else if ((lastEnd.get(m.name) ?? -1) > m.from) { // (else it never closes: the tag is only mentioned)
      if (!open.length) {
        const before = s.slice(from, m.from);
        if (out !== null && before.trim()) return null;
        out = (out ?? '') + before;
      }
      open.push(m.name);
    }
  }
  return open.length ? null : (out ?? '') + s.slice(from);
}

/** What kind of text this block is: null = the user typed it, '' = nothing worth keeping. */
function kindOf(text: string): string | null {
  if (DROPPED.test(text)) return '';
  if (SUMMARY.test(text)) return 'summary';
  const first = /^<\/?([A-Za-z][\w-]{0,60})(?=[\s>])/.exec(text)?.[1].toLowerCase();
  if (first && NOISE.has(first)) return '';
  if (first && (MESSAGE.has(first) || /[-_]/.test(first) || first === 'skill')) return first; // no HTML element has such a name
  if (PREAMBLE.test(text)) return 'message';
  if (BRIEF_FILE.test(text)) return 'hand-over prompt'; // of an earlier move: the app's words, sent by the user
  TAG.lastIndex = 0;
  for (let m = TAG.exec(text); m; m = TAG.exec(text)) if (MESSAGE.has(m[1].toLowerCase())) return m[1].toLowerCase();
  return null;
}

/** Splits one line of the type "user" (already parsed). A tool result is no message at all: the caller drops it before. */
export function whoSpoke(entry: { isMeta?: unknown; isSynthetic?: unknown; isCompactSummary?: unknown; origin?: unknown; message?: unknown }): Spoken {
  const none: Spoken = { typed: '', others: [], summary: '' };
  if (entry.isMeta === true) return none;
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
  const texts = blocks.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : b?.type === 'image' ? '[image attached]' : '')).filter(Boolean);
  if (entry.isCompactSummary === true) return { ...none, summary: texts.join('\n') };

  const typed: string[] = [];
  // Claude Code's own note about where a message came from: human, channel, peer, coordinator, unclassified,
  // auto-continuation, or task-notification with what raised it (the end of a background task, a peer, a schedule)
  let foreign = entry.isSynthetic === true ? 'message' : '';
  const origin = entry.origin as { kind?: unknown; subkind?: unknown } | null | undefined;
  if (typeof origin?.kind === 'string' && origin.kind !== 'human') {
    if (origin.kind === 'auto-continuation' || (origin.kind === 'task-notification' && !origin.subkind)) return none;
    const kind = String(origin.subkind ?? origin.kind);
    foreign = /^[\w-]{1,40}$/.test(kind) ? kind : 'message';
  }
  for (const raw of texts) {
    const own = requestOf(raw);
    const rest = own === null ? null : withoutNoise(own);
    const request = rest === null ? null : requestOf(rest.trim()); // (a note of a program can stand in front of the app's lines)
    const text = (request ?? raw).trim();
    const kind = request === null && !SUMMARY.test(text) ? 'message' : text ? kindOf(text) : '';
    if (kind === 'summary') return { ...none, summary: text };
    if (kind === '') continue;
    if (kind) foreign ||= kind;
    typed.push(text);
  }
  const text = typed.join('\n').trim();
  if (!text) return none;
  // one part of somebody else makes the whole line theirs: what stands around it explains it
  return foreign ? { ...none, others: [{ kind: foreign, text }] } : { ...none, typed: text };
}
