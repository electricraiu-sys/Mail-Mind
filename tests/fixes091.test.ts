import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeAction, getUndoLog, undo } from '../src/core/actions';
import { buildDigest } from '../src/core/digest';
import { classifyMany, TAGS } from '../src/core/autotag';
import { describeLlmError, isServerDown, LlmClient, LlmError, LlmTimeoutError } from '../src/core/llm';
import { chatSystemPrompt } from '../src/core/prompts';
import { addRule, afterRules, applyRules } from '../src/core/rules';
import { hasFormatting } from '../src/ui/composeHelpers';
import { fakeMessenger, header, INBOX, RECEIPTS } from './helpers';

describe('undo only reverses what the action changed', () => {
  it('undoing a tag keeps later read, star and tag changes', async () => {
    const api = fakeMessenger([header({ id: 1, tags: ['old'] })]);
    const { entry } = await executeAction('tag', [1], { tag: 'receipt' });
    Object.assign(api.store.get(1)!, { read: true, flagged: true, tags: ['old', 'receipt', 'work'] });
    await undo(entry.id);
    expect(api.store.get(1)).toMatchObject({ read: true, flagged: true, tags: ['old', 'work'] });
  });

  it('works for entries saved by older versions, and keeps a tag that was already there', async () => {
    const api = fakeMessenger([header({ id: 1 }), header({ id: 2, tags: ['receipt'] })]);
    const { entry } = await executeAction('tag', [1, 2], { tag: 'receipt' });
    const log = await getUndoLog();
    delete log[0].tag;
    await (api.storage.local.set as any)({ undoLog: log });
    await undo(entry.id);
    expect(api.store.get(1)!.tags).toEqual([]);
    expect(api.store.get(2)!.tags).toEqual(['receipt']);
  });

  it('undoing "mark read" leaves tags and star alone', async () => {
    const api = fakeMessenger([header({ id: 1 })]);
    const { entry } = await executeAction('mark_read', [1]);
    Object.assign(api.store.get(1)!, { flagged: true, tags: ['work'] });
    await undo(entry.id);
    expect(api.store.get(1)).toMatchObject({ read: false, flagged: true, tags: ['work'] });
  });
});

describe('dates are local, not UTC', () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it('tells the AI the local date with the matching weekday', () => {
    process.env.TZ = 'Australia/Brisbane';
    const p = chatSystemPrompt({ today: new Date('2026-12-25T20:00:00Z'), accountNames: [], myAddresses: [], semanticSearch: false });
    expect(p).toContain('2026-12-26 (Saturday)');
  });

  it('the briefing west of UTC includes the evening before', async () => {
    process.env.TZ = 'America/Los_Angeles';
    const now = new Date('2026-11-20T16:00:00Z');
    fakeMessenger([header({ id: 1, date: new Date('2026-11-20T06:00:00Z'), folder: INBOX })]);
    const d = await buildDigest(null, { followupDays: 4, followupLookbackDays: 30 } as any, now.getTime() - 12 * 3_600_000, now);
    expect(d.unread).toBe(1);
  });
});

describe('AI request time limit', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = realFetch;
  });
  const client = () => new LlmClient({ baseUrl: 'http://x/v1', model: 'm', temperature: 0, idleTimeoutMs: 1000 } as any);
  const abortError = () => new DOMException('Aborted', 'AbortError');
  const hang = () => {
    globalThis.fetch = ((_u: any, init: any) =>
      new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(abortError())))) as any;
  };

  it('gives up on a silent server with a clear message', async () => {
    hang();
    const p = client().chat([{ role: 'user', content: 'hi' }]).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1001);
    const e = await p;
    expect(e).toBeInstanceOf(LlmTimeoutError);
    expect(isServerDown(e)).toBe(true);
    expect(describeLlmError(e, 'http://x/v1')).toContain('stopped answering');
  });

  it('Stop still reads as Stop, not as a time-out', async () => {
    hang();
    const c = new AbortController();
    const p = client().chat([{ role: 'user', content: 'hi' }], { signal: c.signal }).catch((e) => e);
    c.abort();
    expect(await p).toMatchObject({ name: 'AbortError' });
  });

  it('a slow answer that keeps coming is not cut off, but one that stalls is', async () => {
    const enc = new TextEncoder();
    const serve = (chunks: number, finish: boolean) => {
      globalThis.fetch = (async (_u: any, init: any) => {
        let n = 0;
        const body = new ReadableStream({
          start(ctl) {
            init.signal.addEventListener('abort', () => ctl.error(abortError()));
            const t = setInterval(() => {
              if (n++ < chunks) ctl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
              else {
                clearInterval(t);
                if (finish) ctl.close();
              }
            }, 800);
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }) as any;
    };
    serve(5, true);
    const ok = client().chat([{ role: 'user', content: 'hi' }]);
    await vi.advanceTimersByTimeAsync(6000);
    expect((await ok).content).toBe('aaaaa');
    serve(2, false);
    const stalled = client().chat([{ role: 'user', content: 'hi' }]).catch((e) => e);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await stalled).toBeInstanceOf(LlmTimeoutError);
  });
});

describe('rules and a stuck AI server', () => {
  const rule = (name: string, match: any, action: any) => addRule({ name, match, action });

  it('runs ordinary rules first and defers only emails that need the AI', async () => {
    const api = fakeMessenger([header({ id: 1, author: 'a@shop.test' }), header({ id: 2, author: 'b@bank.test' }), header({ id: 3, author: 'c@else.test' })]);
    await rule('move shop', { fromContains: 'shop.test' }, { kind: 'move', folderId: RECEIPTS.id });
    await rule('ai bank', { fromContains: 'bank.test', aiCategory: 'promo' }, { kind: 'flag' });
    const r = await applyRules([...api.store.values()], null, { deferAi: true });
    expect(r.count).toBe(1);
    expect([...r.applied.keys()]).toEqual([1]);
    expect(r.deferred.map((m) => m.id)).toEqual([2]);
  });

  it('a dead server is asked once, and later ordinary rules still run', async () => {
    const api = fakeMessenger([1, 2, 3].map((id) => header({ id, author: 'a@shop.test' })));
    await rule('ai', { fromContains: 'shop.test', aiCategory: 'promo' }, { kind: 'delete' });
    await rule('flag', { fromContains: 'shop.test' }, { kind: 'flag' });
    const down = vi.fn(async () => {
      throw new LlmTimeoutError(1000);
    });
    const r = await applyRules([...api.store.values()], { chat: down, complete: down, completeJson: down } as any);
    expect(down).toHaveBeenCalledTimes(1);
    expect(r.count).toBe(3);
    expect([...api.store.values()].every((m) => m.flagged)).toBe(true);
  });

  it('tagging follows moved mail to its new id and skips trashed mail', async () => {
    const api = fakeMessenger([header({ id: 1, author: 'a@shop.test' }), header({ id: 2, author: 'b@spam.test' }), header({ id: 3, author: 'c@else.test' })]);
    await rule('move', { fromContains: 'shop.test' }, { kind: 'move', folderId: RECEIPTS.id });
    await rule('trash', { fromContains: 'spam.test' }, { kind: 'delete' });
    const headers = [...api.store.values()];
    const left = await afterRules(headers, (await applyRules(headers, null, { deferAi: true })).applied);
    expect(left.map((m) => m.headerMessageId)).toEqual(['msg-1@example.com', 'msg-3@example.com']);
    expect(api.store.has(left[0].id)).toBe(true);
    expect(left[0].folder?.id).toBe(RECEIPTS.id);
  });

  it('tagging stops asking once the server is down', async () => {
    const headers = Array.from({ length: 10 }, (_, i) => header({ id: 100 + i }));
    fakeMessenger(headers);
    const down = vi.fn(async () => {
      throw new LlmError('refused');
    });
    await classifyMany({ chat: down, complete: down, completeJson: down } as any, headers, TAGS, { onError: () => {} });
    expect(down.mock.calls.length).toBeLessThanOrEqual(2); // two run in parallel
  });
});

describe('compose: formatting a rewrite would remove', () => {
  it('spots links, pictures and styling, but not plain paragraphs', () => {
    expect(hasFormatting('<p>Hi<br>there</p><div>x</div>')).toBe(false);
    for (const h of ['<a href="x">y</a>', '<img src="x">', '<b>x</b>', '<p style="color:red">x</p>', '<ul><li>x</li></ul>']) expect(hasFormatting(h)).toBe(true);
  });
});
