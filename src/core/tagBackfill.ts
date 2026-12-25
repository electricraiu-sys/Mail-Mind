import { LlmError, type LlmClient } from './llm';
import type { MessageHeader } from './types';
import { classifyBatch, ensureTags, tagLabel, type TagDef } from './autotag';
import { executeAction } from './actions';
import { monthOf, previousMonth } from './backfill';
import { collapseGmailCopies, collectMessages, getHeaders, getMyAddresses, hasUse, NON_MAIL_FOLDERS } from './mail';
import { parseAddress } from './text';

/**
 * Tags mail that is already in the mailbox (auto-tagging only sees mail as it arrives).
 *
 * Opt-in. Walks back one month at a time, newest first, asking the AI about TAG_BATCH emails per request.
 * Like the junk scan it runs at background priority and is aborted when the AI is needed elsewhere.
 * After a full pass it looks again once a day at the months since that pass started, which picks up mail
 * that new-mail tagging missed (Thunderbird closed for days, AI server down).
 */

export const TAG_BACKFILL_KEY = 'tagBackfill';
export const TAG_ERROR_KEY = 'tagError';
export const TAG_BATCH = 8;
const RECHECK_MS = 86_400_000;
const EMPTY_MONTHS_TO_FINISH = 36;
const EARLIEST_MONTH = '1990-01';
const QUERY_MS = 60_000;
/** Give up on a month (or an email) that keeps failing after this many tries, so the scan can't get stuck. */
const MAX_TRIES = 3;

export interface TagBackfillState {
  /** Month being tagged, "YYYY-MM". */
  month: string;
  /** Last (oldest) month of this pass. */
  oldest: string;
  /** The "how far back" setting this pass was started with. */
  back: number;
  emptyMonths: number;
  /** Message-IDs already looked at, by month. Kept only for the current and the newest months. */
  checked: Record<string, string[]>;
  tagged: number;
  startedAt: number;
  finishedAt?: number;
  /** Searches of the current month that timed out in a row. */
  timeouts?: number;
  /** The batch the server keeps rejecting (its first Message-ID) and how often. */
  stuck?: { id: string; tries: number };
}

/**
 * The untagged emails of one month, kept in memory between steps: searching a month makes Thunderbird walk the
 * whole mailbox, so doing that for every batch would take longer than the tagging itself.
 */
export interface TagQueue {
  /** The pass and month `items` belong to. */
  key: string;
  at: number;
  /** Newest first. */
  items: MessageHeader[];
}
export const newTagQueue = (): TagQueue => ({ key: '', at: 0, items: [] });
const QUEUE_MS = 30 * 60_000;

export type TagStepOutcome = 'tagged' | 'advanced' | 'finished' | 'idle';

export async function getTagBackfillState(): Promise<TagBackfillState | null> {
  const s = await messenger.storage.local.get(TAG_BACKFILL_KEY);
  return (s?.[TAG_BACKFILL_KEY] as TagBackfillState) ?? null;
}

/** Remembers why tagging last failed (null = it works again) so Settings can show it. */
export async function noteTagError(text: string | null): Promise<void> {
  if (text) await messenger.storage.local.set({ [TAG_ERROR_KEY]: text });
  else await messenger.storage.local.remove(TAG_ERROR_KEY);
}

export async function getTagError(): Promise<string | null> {
  const s = await messenger.storage.local.get(TAG_ERROR_KEY);
  return (s?.[TAG_ERROR_KEY] as string) ?? null;
}

/** First month to include when going `back` months (1 = this month and the one before; -1 = everything). */
export function oldestMonth(back: number, now: number): string {
  if (back < 0) return EARLIEST_MONTH;
  let m = monthOf(new Date(now));
  for (let i = 0; i < back; i++) m = previousMonth(m);
  return m;
}

function newPass(back: number, oldest: string, now: number, prev: TagBackfillState | null): TagBackfillState {
  return { month: monthOf(new Date(now)), oldest, back, emptyMonths: 0, checked: prev?.checked ?? {}, tagged: prev?.tagged ?? 0, startedAt: now };
}

/**
 * The next emails to ask about, looked up again because they may have been tagged, moved or deleted since the
 * search. They stay in the queue until they're answered, so an interrupted batch is simply asked again.
 */
async function takeBatch(queue: TagQueue, todo: (h: MessageHeader) => boolean, size: number): Promise<MessageHeader[]> {
  const batch: MessageHeader[] = [];
  queue.items = queue.items.filter(todo);
  let i = 0;
  while (batch.length < size && i < queue.items.length) {
    const part = queue.items.slice(i, i + size - batch.length);
    i += part.length;
    batch.push(...(await getHeaders(part.map((h) => h.id))).filter(todo));
  }
  queue.items = [...batch, ...queue.items.slice(i)];
  return batch;
}

const idOf = (h: MessageHeader) => h.headerMessageId || `#${h.id}`;

/** True for errors about this request (bad input, model crash) rather than an unreachable or misconfigured server. */
function isRequestError(e: unknown): boolean {
  return e instanceof LlmError && [400, 413, 422, 500].includes(e.status ?? 0);
}

/**
 * One step: tags up to TAG_BATCH emails, or moves on to the previous month. Throws if the AI can't be reached
 * or `signal` fires; emails that weren't answered are then tried again next time.
 */
export async function runTagBackfillStep(deps: {
  llm: LlmClient;
  /** Tags the AI may use. */
  defs: TagDef[];
  /** Emails with any of these tags are left alone (every MailMind tag, also the ones not in use). */
  allKeys: string[];
  back: number;
  signal?: AbortSignal;
  now?: number;
  /** Pass the same one to every step so a month is searched once, not once per batch. */
  queue?: TagQueue;
  /** Emails per request (default TAG_BATCH). */
  batchSize?: number;
}): Promise<TagStepOutcome> {
  const { llm, defs, back, signal } = deps;
  if (!back || !defs.length) return 'idle';
  const now = deps.now ?? Date.now();
  let state = await getTagBackfillState();
  if (!state || state.back !== back) state = newPass(back, oldestMonth(back, now), now, state);
  else if (state.finishedAt) {
    if (now - state.finishedAt < RECHECK_MS) return 'idle';
    state = newPass(back, monthOf(new Date(state.startedAt)), now, state);
  }
  const s = state;
  const save = () => messenger.storage.local.set({ [TAG_BACKFILL_KEY]: s });

  const skipTags = new Set([...deps.allKeys, ...defs.map((t) => t.key)]);
  const isTagged = (h: MessageHeader) => (h.tags ?? []).some((t) => skipTags.has(t));
  const checked = new Set(s.checked[s.month] ?? []);
  const wanted = (h: MessageHeader) => !h.junk && !hasUse(h.folder, ...NON_MAIL_FOLDERS, 'trash', 'junk');
  const todo = (h: MessageHeader) => wanted(h) && !isTagged(h) && !checked.has(idOf(h));
  const size = deps.batchSize ?? TAG_BATCH;

  const queue = deps.queue ?? newTagQueue();
  const key = `${s.startedAt}/${s.month}`;
  if (queue.key !== key || Date.now() - queue.at > QUEUE_MS) Object.assign(queue, { key, at: Date.now(), items: [] });
  let batch = await takeBatch(queue, todo, size);
  const stats = { scanned: 0, complete: true };
  let hadMail = false;
  if (!batch.length) {
    // Also when a queue has just run out: mail that arrived or was moved meanwhile isn't in it.
    const found = await collectMessages({ fromDate: s.month, toDate: s.month }, { signal, stats, deadline: Date.now() + QUERY_MS, filter: wanted });
    hadMail = found.length > 0;
    const mine = new Set(await getMyAddresses());
    queue.items = (await collapseGmailCopies(found))
      .filter((h) => todo(h) && !mine.has(parseAddress(h.author).address))
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    queue.at = Date.now();
    batch = await takeBatch(queue, todo, size);
  }

  if (!batch.length) {
    // A search that timed out says nothing about the rest of the month: try it again before moving on.
    if (!stats.complete && (s.timeouts = (s.timeouts ?? 0) + 1) < MAX_TRIES) {
      await save();
      return 'idle';
    }
    s.emptyMonths = hadMail || !stats.complete ? 0 : s.emptyMonths + 1;
    s.timeouts = 0;
    if (s.month <= s.oldest || s.emptyMonths >= EMPTY_MONTHS_TO_FINISH) s.finishedAt = now;
    else s.month = previousMonth(s.month);
    // Older months aren't visited again, so only the newest ones need remembering.
    const keepFrom = previousMonth(monthOf(new Date(s.startedAt)));
    for (const m of Object.keys(s.checked)) if (m < keepFrom && m !== s.month) delete s.checked[m];
    await save();
    return s.finishedAt ? 'finished' : 'advanced';
  }

  s.timeouts = 0;
  const answers = new Map<number, string | null>();
  try {
    await classifyBatch(llm, batch, defs, answers, signal);
    s.stuck = undefined;
  } catch (e) {
    if (isRequestError(e)) {
      const id = idOf(batch[0]);
      s.stuck = { id, tries: s.stuck?.id === id ? s.stuck.tries + 1 : 1 };
      if (s.stuck.tries >= MAX_TRIES) {
        for (const h of batch) if (!answers.has(h.id)) answers.set(h.id, null);
        s.stuck = undefined;
      }
    }
    throw e;
  } finally {
    // Also runs after an abort or error, so answers the model already gave aren't wasted.
    const byTag = new Map<string, number[]>();
    // Fetched again: the user or new-mail tagging may have tagged some of these meanwhile.
    for (const h of await getHeaders([...answers.keys()])) {
      const tag = answers.get(h.id);
      if (tag && !isTagged(h)) byTag.set(tag, [...(byTag.get(tag) ?? []), h.id]);
    }
    if (byTag.size) await ensureTags([...byTag.keys()], defs);
    for (const [tag, ids] of byTag) {
      const { entry } = await executeAction('tag', ids, { tag, source: `Older mail: ${tagLabel(tag, defs)}`, mergeUndo: true });
      s.tagged += entry.count;
    }
    for (const h of batch) if (answers.has(h.id)) checked.add(idOf(h));
    s.checked[s.month] = [...checked];
    await save();
  }
  return 'tagged';
}
