import { describe, it, expect } from 'vitest';
import { getTagBackfillState, newTagQueue, oldestMonth, runTagBackfillStep, TAG_BATCH } from '../src/core/tagBackfill';
import { autoTagNew, TAG_KEYS, TAGS } from '../src/core/autotag';
import { getUndoLog, undo } from '../src/core/actions';
import { LlmError } from '../src/core/llm';
import { fakeMessenger, header, SENT, TRASH } from './helpers';

const now = new Date('2021-06-15T12:00:00').getTime();
const june = new Date('2021-06-02T10:00:00');
const may = new Date('2021-05-02T10:00:00');

/** Answers batches (JSON list) and single emails; `skip` = subjects left out of batch replies. */
function scripted(skip: RegExp = /$^/) {
  const requests: string[] = [];
  const pick = (s: string) => (/receipt/i.test(s) ? 'Receipt' : 'none');
  const llm = {
    completeJson: async (_s: string, user: string) => {
      requests.push(user);
      if (!user.startsWith('[')) return { tag: pick(user) };
      return JSON.parse(user).filter((x: any) => !skip.test(x.subject)).map((x: any) => ({ i: x.i, tag: pick(x.subject) }));
    },
  } as any;
  return { llm, requests };
}
const base = { defs: TAGS, allKeys: TAG_KEYS, back: 1, now };
const mails = (n: number, date: Date, subject = 'Your receipt') => Array.from({ length: n }, () => header({ subject, date }));

describe('tagging older mail', () => {
  it('batches, walks back to the chosen month, and never re-asks', async () => {
    const api = fakeMessenger([
      ...mails(TAG_BATCH + 2, june),
      ...mails(1, may, 'Hello'),
      ...mails(1, new Date('2021-03-02T10:00:00')),
      header({ subject: 'receipt', date: june, folder: SENT }),
      header({ subject: 'receipt', date: june, folder: TRASH }),
      header({ subject: 'receipt', date: june, author: 'me@home.test' }),
      header({ subject: 'receipt', date: june, tags: ['mailmind_fyi'] }),
    ]);
    const { llm, requests } = scripted();
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) outcomes.push(await runTagBackfillStep({ ...base, llm }));
    expect(outcomes).toEqual(['tagged', 'tagged', 'advanced', 'tagged', 'finished', 'idle']);
    expect(requests).toHaveLength(3);
    expect([...api.store.values()].filter((m) => m.tags.includes('mailmind_receipt'))).toHaveLength(TAG_BATCH + 2);
    expect((await getTagBackfillState())!.tagged).toBe(TAG_BATCH + 2);

    // One undo entry for all batches, and undoing it sticks when the daily re-check runs.
    const log = await getUndoLog();
    expect(log).toHaveLength(1);
    expect(log[0].count).toBe(TAG_BATCH + 2);
    await undo(log[0].id);
    const later = now + 2 * 86_400_000;
    const late = header({ subject: 'late receipt', date: new Date('2021-06-16T10:00:00') });
    api.store.set(late.id, late);
    expect(await runTagBackfillStep({ ...base, llm, now: later })).toBe('tagged');
    expect(await runTagBackfillStep({ ...base, llm, now: later })).toBe('finished');
    expect([...api.store.values()].filter((m) => m.tags.includes('mailmind_receipt')).map((m) => m.id)).toEqual([late.id]);
    expect(requests).toHaveLength(4);
  });

  it('searches a busy month twice in total, not once per batch', async () => {
    const api = fakeMessenger(mails(TAG_BATCH * 10, june));
    let queries = 0;
    const query = api.messages.query;
    api.messages.query = async (q: any) => (queries++, query(q));
    const { llm, requests } = scripted();
    const queue = newTagQueue();
    for (let i = 0; i < 10; i++) expect(await runTagBackfillStep({ ...base, llm, queue })).toBe('tagged');
    expect(queries).toBe(1);
    // Mail that turned up meanwhile is found by the check before moving on.
    const late = header({ subject: 'late receipt', date: june });
    api.store.set(late.id, late);
    expect(await runTagBackfillStep({ ...base, llm, queue })).toBe('tagged');
    expect(await runTagBackfillStep({ ...base, llm, queue })).toBe('advanced');
    expect([...api.store.values()].every((m) => m.tags.includes('mailmind_receipt'))).toBe(true);
    expect(requests).toHaveLength(11);
    expect(queries).toBe(3);
  });

  it('leaves out queued emails that were tagged, trashed or deleted meanwhile, and re-asks an interrupted batch', async () => {
    const api = fakeMessenger(mails(20, june));
    const ids = [...api.store.keys()];
    const queue = newTagQueue();
    const { llm, requests } = scripted();
    await runTagBackfillStep({ ...base, llm, queue, batchSize: 4 });
    api.store.get(ids[4])!.tags = ['mailmind_fyi'];
    api.store.get(ids[5])!.folder = TRASH;
    api.store.delete(ids[6]);
    const down = { completeJson: async () => { throw new LlmError('down'); } } as any;
    await expect(runTagBackfillStep({ ...base, llm: down, queue, batchSize: 4 })).rejects.toThrow('down');
    await runTagBackfillStep({ ...base, llm, queue, batchSize: 4 });
    expect(JSON.parse(requests[1])).toHaveLength(4);
    const tagged = ids.filter((id) => api.store.get(id)?.tags.includes('mailmind_receipt'));
    expect(tagged).toEqual([...ids.slice(0, 4), ...ids.slice(7, 11)]);
  });

  it('asks one by one about emails the batch reply left out', async () => {
    const api = fakeMessenger([header({ id: 1, subject: 'receipt a', date: june }), header({ id: 2, subject: 'receipt b', date: june })]);
    const { llm, requests } = scripted(/b$/);
    await runTagBackfillStep({ ...base, llm });
    expect(requests).toHaveLength(2);
    expect(api.store.get(2)!.tags).toEqual(['mailmind_receipt']);
  });

  it('retries when the server is down, but skips a batch the server keeps rejecting', async () => {
    fakeMessenger(mails(2, june));
    const failing = (e: Error) => ({ completeJson: async () => { throw e; } }) as any;
    for (let i = 0; i < 4; i++) await expect(runTagBackfillStep({ ...base, llm: failing(new LlmError('down')) })).rejects.toThrow('down');
    expect((await getTagBackfillState())!.checked['2021-06']).toEqual([]);
    for (let i = 0; i < 3; i++) await expect(runTagBackfillStep({ ...base, llm: failing(new LlmError('bad', 500)) })).rejects.toThrow('bad');
    expect(await runTagBackfillStep({ ...base, llm: scripted().llm })).toBe('advanced');
  });

  it('keeps answers already given when aborted', async () => {
    const api = fakeMessenger([header({ id: 1, subject: 'receipt a', date: june }), header({ id: 2, subject: 'receipt b', date: june })]);
    const c = new AbortController();
    const llm = { completeJson: async () => (c.abort(), [{ i: 0, tag: 'Receipt' }]) } as any;
    await expect(runTagBackfillStep({ ...base, llm, signal: c.signal })).rejects.toThrow();
    const tagged = [...api.store.values()].filter((m) => m.tags.length);
    expect(tagged).toHaveLength(1);
    expect((await getTagBackfillState())!.checked['2021-06']).toHaveLength(1);
  });

  it('is off by default and knows how far back to go', async () => {
    expect(await runTagBackfillStep({ ...base, back: 0, llm: scripted().llm })).toBe('idle');
    expect(oldestMonth(12, now)).toBe('2020-06');
  });

  it('new-mail tagging reports a dead AI server instead of failing silently', async () => {
    const msgs = mails(2, june);
    fakeMessenger(msgs);
    const llm = { completeJson: async () => { throw new LlmError('down'); } } as any;
    await expect(autoTagNew(msgs, llm, TAGS, june.getTime())).rejects.toThrow('down');
  });
});
