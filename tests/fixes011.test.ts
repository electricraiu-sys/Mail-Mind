import { describe, expect, it } from 'vitest';
import { getBackfillState, newMonthCache, runBackfillStep } from '../src/core/backfill';
import { LlmClient, LlmError, llmActivity } from '../src/core/llm';
import { addRule, applyRules, heldBack } from '../src/core/rules';
import { executeAction } from '../src/core/actions';
import { fakeMessenger, header } from './helpers';

describe('AI rules', () => {
  const says = (category: string) => ({ completeJson: async () => ({ category }) }) as any;

  it('never trash mail that looks important or is flagged', async () => {
    const recent = new Date();
    const api = fakeMessenger([
      header({ id: 1, subject: 'Big sale this weekend', date: recent }),
      header({ id: 2, subject: 'Your invoice #1234', date: recent }),
      header({ id: 3, subject: 'Big sale', date: recent, flagged: true }),
    ]);
    await addRule({ name: 'trash junk', match: { aiCategory: 'junk' }, action: { kind: 'delete' } });
    const r = await applyRules([...api.store.values()], says('junk'));
    expect([...r.applied.keys()]).toEqual([1]);
  });

  it('only hold back for clutter categories and destructive actions', () => {
    const h = header({ subject: 'Your invoice #1234', date: new Date() });
    const rule = (aiCategory: any, kind: any) => ({ match: { aiCategory }, action: { kind } }) as any;
    expect(heldBack(rule('junk', 'delete'), h)).toBe(true);
    expect(heldBack(rule('junk', 'move'), h)).toBe(false);
    expect(heldBack(rule('finance', 'delete'), h)).toBe(false);
    expect(heldBack({ match: { fromContains: 'x' }, action: { kind: 'delete' } } as any, h)).toBe(false);
  });

  it('report that the AI could not be asked', async () => {
    const api = fakeMessenger([header({ id: 1 })]);
    await addRule({ name: 'ai', match: { aiCategory: 'promo' }, action: { kind: 'flag' } });
    const down = { completeJson: async () => { throw new LlmError('refused'); } } as any;
    expect((await applyRules([...api.store.values()], down)).aiError).toBeInstanceOf(LlmError);
    expect((await applyRules([...api.store.values()], says('personal'))).aiError).toBeUndefined();
  });
});

describe('junk scan', () => {
  it('retries a month whose search timed out before moving on', async () => {
    const api = fakeMessenger([]);
    api.messages.query = () => new Promise(() => {}) as any;
    const realNow = Date.now;
    const now = new Date('2021-06-15T12:00:00').getTime();
    // Every search is already past its deadline.
    let t = realNow();
    Date.now = () => (t += 60_000);
    try {
      const step = () => runBackfillStep({ llm: {} as any, now, cache: newMonthCache() });
      expect(await step()).toBe('idle');
      expect(await step()).toBe('idle');
      expect((await getBackfillState())!.month).toBe('2021-06');
      expect(await step()).toBe('advanced');
    } finally {
      Date.now = realNow;
    }
  });
});

describe('windows and background script share one action lock', () => {
  it('runs each action inside it', async () => {
    fakeMessenger([header({ id: 1 })]);
    const names: string[] = [];
    const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (n: string, fn: any) => (names.push(n), fn()) } } });
    try {
      await executeAction('mark_read', [1]);
    } finally {
      if (old) Object.defineProperty(globalThis, 'navigator', old);
      else delete (globalThis as any).navigator;
    }
    expect(names).toEqual(['mailmind-actions']);
  });
});

describe('embeddings', () => {
  it('count as AI use, so background work gives way', async () => {
    const phases: string[] = [];
    llmActivity.hook = (p) => void phases.push(p);
    try {
      const f = (async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }))) as any;
      expect(await new LlmClient({ baseUrl: 'http://x/v1', model: 'm' }, f).embed('e', ['a'])).toEqual([[1, 2]]);
    } finally {
      llmActivity.hook = null;
    }
    expect(phases).toEqual(['start', 'end']);
  });
});
