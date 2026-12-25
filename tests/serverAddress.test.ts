import { describe, expect, it } from 'vitest';
import { apiBase, getSettings } from '../src/core/settings';
import { describeLlmError, LlmClient, LlmError } from '../src/core/llm';
import { repairUnansweredScans } from '../src/core/repair';
import { runTagBackfillStep, getTagBackfillState } from '../src/core/tagBackfill';
import { TAG_KEYS, TAGS } from '../src/core/autotag';
import { fakeMessenger, header } from './helpers';

/** Like LM Studio: unknown paths get status 200 and an error. */
const lmStudio = (async (url: any) => {
  const path = new URL(url).pathname;
  if (path === '/v1/models') return Response.json({ data: [{ id: 'g' }] });
  if (path === '/v1/chat/completions') return Response.json({ choices: [{ message: { content: 'ready' } }] });
  return Response.json({ error: `Unexpected endpoint or method. (POST ${path})` });
}) as unknown as typeof fetch;
const client = (baseUrl: string) => new LlmClient({ baseUrl, model: 'g' }, lmStudio);
const sse = (text: string) => (async () => new Response(text, { headers: { 'content-type': 'text/event-stream' } })) as any;

describe('server address', () => {
  it('adds /v1 only when there is no path', () => {
    expect(apiBase('http://127.0.0.1:1234')).toBe('http://127.0.0.1:1234/v1');
    expect(apiBase(' http://127.0.0.1:1234/ ')).toBe('http://127.0.0.1:1234/v1');
    expect(apiBase('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
    expect(apiBase('https://x.com/api/openai')).toBe('https://x.com/api/openai');
    expect(apiBase('')).toBe('');
  });

  it('works with the address LM Studio shows', async () => {
    expect(await client('http://127.0.0.1:1234').listModels()).toEqual(['g']);
    expect(await client('http://127.0.0.1:1234').complete('', 'hi')).toBe('ready');
  });

  it('a reply without an answer is an error, never an empty answer', async () => {
    const bad = client('http://127.0.0.1:1234/wrong');
    await expect(bad.listModels()).rejects.toThrow('Unexpected endpoint');
    const e = await bad.complete('', 'hi').catch((x) => x);
    expect(e).toBeInstanceOf(LlmError);
    expect(describeLlmError(e, 'u')).toContain('/v1');
    const one = (text: string) => new LlmClient({ baseUrl: 'http://x/v1', model: 'g' }, sse(text)).complete('', 'hi');
    await expect(one('')).rejects.toThrow('no answer');
    await expect(one('event: error\ndata: {"error":{"message":"context overflow"}}\n\n')).rejects.toMatchObject({ status: 500, message: 'context overflow' });
  });

  it('older mail is not ticked off when the server gives no answer, however often it is tried', async () => {
    fakeMessenger([header({ date: new Date('2021-06-02T10:00:00') })]);
    const step = () => runTagBackfillStep({ llm: client('http://127.0.0.1:1234/wrong'), defs: TAGS, allKeys: TAG_KEYS, back: 1, now: new Date('2021-06-15T12:00:00').getTime() });
    for (let i = 0; i < 5; i++) await expect(step()).rejects.toThrow('Unexpected endpoint');
    expect((await getTagBackfillState())!.checked['2021-06']).toEqual([]);
  });
});

describe('repairing scans that ran without answers', () => {
  const stored = async (key: string) => (await (globalThis as any).messenger.storage.local.get(key))[key];

  it('corrects the address and restarts the scans, once', async () => {
    const { storage } = fakeMessenger([]);
    await storage.local.set({ settings: { baseUrl: 'http://127.0.0.1:1234' }, tagBackfill: { tagged: 5 }, junkBackfill: { scored: 3 }, smartDiscoveryAt: 1 });
    expect(await repairUnansweredScans()).toBe(true);
    expect((await getSettings()).baseUrl).toBe('http://127.0.0.1:1234/v1');
    for (const k of ['tagBackfill', 'junkBackfill', 'smartDiscoveryAt']) expect(await stored(k)).toBeUndefined();
    await storage.local.set({ tagBackfill: { tagged: 0 } });
    expect(await repairUnansweredScans()).toBe(false);
    expect(await stored('tagBackfill')).toBeDefined();
  });

  it('with a good address, restarts only scans that never got a result', async () => {
    const { storage } = fakeMessenger([]);
    await storage.local.set({ settings: { baseUrl: 'http://127.0.0.1:1234/v1' }, tagBackfill: { tagged: 0 }, junkBackfill: { scored: 3 } });
    expect(await repairUnansweredScans()).toBe(true);
    expect(await stored('tagBackfill')).toBeUndefined();
    expect(await stored('junkBackfill')).toBeDefined();
  });
});
