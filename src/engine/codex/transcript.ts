import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import type { TaskState } from '../../shared/contract.ts';
import { requestOf } from '../handoff/speaker.ts';

export interface CodexTranscript {
  first: Record<string, unknown> | null;
  recent: Record<string, unknown>[];
  status: TaskState['status'];
  limit: TaskState['limit'];
  lastEventAt: number;
}

interface Message { type: string; timestamp: string; message: { role: string; content: Array<{ type: 'text'; text: string }> }; origin?: { kind: string }; isCompactSummary?: true }
/** What Codex itself puts among the user's messages: nothing for a brief. */
const OWN = /^(# AGENTS\.md instructions\b|<environment_context>|<user_instructions>|<INSTRUCTIONS>)/;

/**
 * Stream plain and compressed official rollouts without retaining tool outputs or huge lines.
 *
 * What the user typed has an event of its own (user_message). The items with the role "user" hold more than that:
 * notes of Codex, messages of other agents. So an item counts as typed only when its event is there, or when the file
 * has no such events at all; else it carries an `origin` and the brief keeps it apart (../handoff/speaker.ts).
 *
 * What the app puts in front of a request is taken off before a long text is cut: else a long selection would push the
 * request out and stand there as typed in its place.
 */
export async function readCodexTranscript(file: string, now: number): Promise<CodexTranscript> {
  const out: CodexTranscript = { first: null, recent: [], status: 'idle', limit: null, lastEventAt: 0 };
  let openAt = 0;
  // a message is there twice, as an item and as an event
  let lastTyped = '';
  let lastSaid = '';
  const first: { typed?: Message; item?: Message } = {};
  let waiting: Message[] = []; // the user's items since the last event
  const unsure = new Set<Message>(); // items without an event
  const entryOf = (role: string, text: string, timestamp: string): Message => ({ type: role, timestamp, message: { role, content: [{ type: 'text', text: text.slice(0, 18000) }] } });
  function keep(entry: Message | Record<string, unknown>): void {
    out.recent.push(entry as Record<string, unknown>);
    if (out.recent.length > 40) unsure.delete(out.recent.shift() as unknown as Message);
  }
  function said(text: string, timestamp: string): void {
    if (!text.trim() || text === lastSaid) return;
    lastSaid = text;
    lastTyped = '';
    keep(entryOf('assistant', text, timestamp));
  }
  function userItem(text: string, timestamp: string): void {
    if (!text.trim() || text === lastTyped || OWN.test(text)) return;
    const own = requestOf(text);
    const entry = entryOf('user', own ?? text, timestamp);
    if (own === null) entry.origin = { kind: 'codex' };
    first.item ??= entry;
    waiting.push(entry);
    unsure.add(entry);
    keep(entry);
  }
  function typed(text: string, timestamp: string): void {
    const request = requestOf(text);
    const own = (request ?? text).trim().slice(0, 18000);
    if (!own || OWN.test(text.trim())) return;
    let entry = waiting.findLast((e) => e.message.content[0].text.includes(own.slice(0, 2000)));
    if (!entry && text === lastTyped) return;
    if (entry) {
      entry.message.content[0].text = own; // without what Codex added around it
      unsure.delete(entry);
    } else keep(entry = entryOf('user', own, timestamp));
    if (request === null) entry.origin = { kind: 'codex' };
    first.typed ??= entry;
    waiting = [];
    lastTyped = text;
    lastSaid = '';
  }
  function line(text: string): void {
    let r: any;
    try { r = JSON.parse(text); } catch { return; }
    const p = r.payload;
    if (!p) return;
    const at = Date.parse(r.timestamp);
    if (Number.isFinite(at)) out.lastEventAt = Math.max(out.lastEventAt, at);
    if (r.type === 'event_msg') {
      if (p.type === 'task_started' || p.type === 'turn_started' || p.type === 'user_message') {
        openAt = Number.isFinite(at) ? at : 0; out.status = 'running'; out.limit = null;
      }
      if (['task_complete', 'task_completed', 'turn_complete', 'turn_completed', 'turn_aborted'].includes(p.type)) { openAt = 0; if (!out.limit) out.status = 'idle'; }
      if (p.type === 'user_message' && (p.kind ?? 'plain') === 'plain') typed(typeof p.message === 'string' ? p.message : '', r.timestamp);
      if (p.type === 'agent_message') said(typeof p.message === 'string' ? p.message : '', r.timestamp);
      if (['error', 'stream_error', 'turn_failed'].includes(p.type)) {
        const msg = typeof p.message === 'string' ? p.message : p.error?.message ?? '';
        const code = p.codex_error_info ?? p.error?.codexErrorInfo;
        if (code === 'usageLimitExceeded' || /you.ve hit your (?:\w+ )?usage limit|usage_limit_reached/i.test(msg)) {
          out.status = 'limit_stopped'; openAt = 0;
          out.limit = { message: msg || 'Usage limit reached', kind: 'other', at: Number.isFinite(at) ? at : 0, resetsAt: typeof p.resets_at === 'number' ? p.resets_at * 1000 : null };
        } else { openAt = 0; out.status = 'idle'; }
      }
    } else if (r.type === 'response_item' && p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
      if (p.role === 'assistant' && p.channel === 'analysis') return;
      const txt = (p.content ?? []).filter((c: any) => ['input_text', 'output_text', 'text'].includes(c.type)).map((c: any) => c.text ?? '').join('\n');
      if (p.role === 'user') userItem(txt, r.timestamp);
      else said(txt, r.timestamp);
    } else if (r.type === 'compacted' && typeof p.message === 'string') {
      // the model's summary, never a message of the user
      if (p.message.trim()) keep({ ...entryOf('user', p.message, r.timestamp), isCompactSummary: true });
    } else if (r.type === 'response_item' && p.type === 'function_call') {
      let input: unknown; try { input = JSON.parse(p.arguments); } catch { input = { preview: String(p.arguments ?? '').slice(0, 1500) }; }
      keep({ type: 'assistant', timestamp: r.timestamp, message: { content: [{ type: 'tool_use', name: p.name, input }] } });
    }
  }
  const source = createReadStream(file);
  const stream = /\.zst$/i.test(file) ? source.pipe(createZstdDecompress()) : source;
  source.on('error', e => { if (stream !== source) stream.destroy(e); });
  stream.setEncoding('utf8');
  let rest = '', oversized = false, scanned = 0;
  const deadline = Date.now() + 15_000;
  try {
    for await (const chunk of stream) {
      const s = chunk as string;
      scanned += Buffer.byteLength(s);
      if (scanned > 128 * 1024 * 1024 || Date.now() > deadline) throw new Error('codex.transcript_too_large');
      let start = 0, i: number;
      while ((i = s.indexOf('\n', start)) >= 0) {
        if (!oversized && rest.length + i - start <= 4 * 1024 * 1024) line(rest + s.slice(start, i));
        rest = ''; oversized = false; start = i + 1;
      }
      if (!oversized) {
        rest += s.slice(start);
        if (rest.length > 4 * 1024 * 1024) { rest = ''; oversized = true; }
      }
    }
    if (rest && !oversized) line(rest);
  } finally { source.destroy(); stream.destroy(); }
  if (first.typed) for (const e of unsure) e.origin = { kind: 'codex' };
  out.first = (first.typed ?? first.item ?? null) as Record<string, unknown> | null;
  // No persistent error signal exists for some Codex failures. Do not infer a stopped task
  // from an exhausted account: that would also move completed conversations.
  if (openAt && now - out.lastEventAt > 5 * 60_000) out.status = 'idle';
  return out;
}
