import { describe, expect, it } from 'vitest';
import { contextWarning, detectContext, getContextInfo, planContext, rankTools, refreshContextInfo } from '../src/core/contextSize';
import { runAgent, trimHistory, type ToolHandler } from '../src/core/agent';
import { createTools } from '../src/core/tools';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import type { ChatMessage } from '../src/core/llm';
import { fakeMessenger } from './helpers';

const s = { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'gemma4' };
const server = (routes: Record<string, unknown>) =>
  (async (url: any) => {
    const path = new URL(url).pathname;
    return path in routes ? new Response(JSON.stringify(routes[path])) : new Response('nope', { status: 404 });
  }) as unknown as typeof fetch;

describe('detecting the context size', () => {
  it('reads it from Ollama, LM Studio and llama.cpp', async () => {
    const ollama = server({ '/api/ps': { models: [{ name: 'other:latest', context_length: 1 }, { name: 'gemma4:latest', context_length: 4096 }] } });
    expect(await detectContext(s, ollama)).toMatchObject({ tokens: 4096, server: 'ollama' });
    const unloaded = server({ '/api/ps': { models: [] }, '/api/show': { parameters: 'temperature 1\nnum_ctx                        32768' } });
    expect((await detectContext(s, unloaded))?.tokens).toBe(32768);
    const lm = server({ '/api/ps': { error: 'Unexpected endpoint' }, '/api/v0/models': { data: [{ id: 'gemma4', loaded_context_length: 8192, max_context_length: 131072 }] } });
    expect(await detectContext(s, lm)).toMatchObject({ tokens: 8192, server: 'lmstudio' });
    expect(await detectContext(s, server({ '/props': { default_generation_settings: { n_ctx: 2048 } } }))).toMatchObject({ tokens: 2048, server: 'llamacpp' });
  });

  it('says nothing when it is unknown, and never asks a server on the internet', async () => {
    expect(await detectContext(s, server({ '/api/ps': { models: [] }, '/api/show': { model_info: { 'gemma.context_length': 131072 } } }))).toBeNull();
    const boom = (() => { throw new Error('asked'); }) as any;
    expect(await detectContext({ ...s, baseUrl: 'https://api.example.com/v1' }, boom)).toBeNull();
    expect(contextWarning(null)).toBeNull();
  });

  it('remembers the size while the model is not loaded, but not for another model', async () => {
    fakeMessenger([]);
    await refreshContextInfo(s, server({ '/api/ps': { models: [{ name: 'gemma4:latest', context_length: 4096 }] } }));
    expect((await refreshContextInfo(s, server({ '/api/ps': { models: [] } })))?.tokens).toBe(4096);
    expect(await getContextInfo({ ...s, model: 'x' })).toBeNull();
  });

  it('warns below 8192 with the fix for that server', () => {
    const info = { ...s, tokens: 4096, server: 'ollama' as const };
    expect(contextWarning(info)).toContain('OLLAMA_CONTEXT_LENGTH');
    expect(contextWarning({ ...info, server: 'lmstudio' })).toContain('LM Studio');
    expect(contextWarning({ ...info, tokens: 8192 })).toBeNull();
  });
});

describe('fitting a request into the context', () => {
  const tools = createTools({ llm: {} as any, settings: { ...DEFAULT_SETTINGS, embeddingModel: 'e' }, ui: {} as any });
  const ask = (content: string): ChatMessage[] => [{ role: 'user', content }];
  const plan = (tokens: number | null, text: string) => planContext({ tokens, systemChars: 3900, tools, history: ask(text), historyCharBudget: 24000 });
  const toolChars = (offer?: Set<string>) => tools.filter((t) => !offer || offer.has(t.def.function.name)).reduce((n, t) => n + JSON.stringify(t.def).length, 0);

  it('changes nothing when the size is unknown or roomy', () => {
    expect(plan(null, 'hi')).toEqual({ historyCharBudget: 24000, maxToolResultChars: 8000 });
    expect(plan(16384, 'hi')).toEqual({ offer: undefined, historyCharBudget: 24000, maxToolResultChars: 8000 });
  });

  it.each([4096, 6144, 8192, 12288])('fits a full request into %i tokens', (tokens) => {
    const p = plan(tokens, 'delete all the newsletters from last year');
    const h: ChatMessage[] = ask('q');
    for (const id of ['1', '2', '3']) h.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'x', arguments: '{}' } }] }, { role: 'tool', tool_call_id: id, content: 'x'.repeat(p.maxToolResultChars) });
    const history = trimHistory(h, p.historyCharBudget).reduce((n, m) => n + (m.content?.length ?? 0), 0);
    expect((3900 + toolChars(p.offer) + history) / 3.5).toBeLessThan(tokens - 900); // leaves room for the answer
    if (p.offer) expect([...p.offer]).toEqual(expect.arrayContaining(['search_messages', 'get_message', 'propose_actions']));
  });

  it('keeps the tools the request, or the one before it, calls for', () => {
    expect(plan(4096, 'unsubscribe me from newsletters').offer).toContain('find_subscriptions');
    expect(plan(4096, 'put that meeting in my calendar').offer).toContain('extract_events');
    expect(rankTools([...ask('unsubscribe me'), { role: 'assistant', content: 'ok' }, ...ask('go on')])).toContain('find_subscriptions');
  });

  it('a tool that was left out still runs, and is described from then on', async () => {
    const tool = (name: string): ToolHandler => ({ def: { type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {} } } } as any, run: async () => `${name} ran` });
    const seen: string[][] = [];
    const replies = [{ content: '', toolCalls: [{ id: '1', type: 'function', function: { name: 'b', arguments: '{}' } }] }, { content: 'done', toolCalls: [] }];
    const llm = { chat: async (_m: any, o: any) => (seen.push(o.tools.map((t: any) => t.function.name)), replies.shift()) } as any;
    const history = ask('x');
    await runAgent({ llm, system: '', history, tools: [tool('a'), tool('b')], offer: new Set(['a']), mode: 'native' });
    expect(seen).toEqual([['a'], ['a', 'b']]);
    expect(history.some((m) => m.content === 'b ran')).toBe(true);
  });
});
