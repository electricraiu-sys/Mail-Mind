import { apiBase } from './settings';
import { extractJson } from './jsonTools';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  /** Server's finish_reason; "length" means the reply hit max_tokens or the context limit. */
  finishReason?: string;
}

export interface ChatOptions {
  tools?: ToolDef[];
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
  temperature?: number;
  jsonMode?: boolean;
  /** Upper bound on generated tokens. Unset = server default (often unlimited). */
  maxTokens?: number;
}

export interface JsonOptions extends ChatOptions {
  /** Number of items the reply should contain; sizes the output cap at TOKENS_PER_JSON_ITEM each. */
  items?: number;
}

/** Output budget per expected item in a JSON reply (one sender verdict, one summary, …). */
export const TOKENS_PER_JSON_ITEM = 200;
/** Fixed headroom on top of the per-item budget (brackets, a stray preamble). */
export const JSON_TOKEN_HEADROOM = 200;
/** Smallest cap for a JSON reply: models that think first spend most of it on reasoning, and a cut-off reply is thrown away. */
export const MIN_JSON_MAX_TOKENS = 4000;

export function jsonMaxTokens(opts: JsonOptions): number {
  if (opts.maxTokens) return opts.maxTokens;
  if (opts.items && opts.items > 0) return Math.max(MIN_JSON_MAX_TOKENS, opts.items * TOKENS_PER_JSON_ITEM + JSON_TOKEN_HEADROOM);
  return MIN_JSON_MAX_TOKENS;
}

export interface LlmConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  /**
   * "background" = low-priority work (the history junk scan) that should give way to everything else.
   * Every other request reports itself through `llmActivity.hook` so the background scan can pause.
   */
  priority?: 'normal' | 'background';
  /** Give up when the server sends nothing for this long (default DEFAULT_IDLE_TIMEOUT_MS). Output that keeps coming never times out. */
  idleTimeoutMs?: number;
}

/** Set by core/aiActivity.ts; called when a normal-priority request starts and when it ends. */
export const llmActivity: { hook: ((phase: 'start' | 'end') => void) | null } = { hook: null };

export class LlmError extends Error {
  constructor(message: string, public status?: number, public body?: string) {
    super(message);
    this.name = 'LlmError';
  }
}

/** The server accepted the request but then sent nothing for too long. */
export class LlmTimeoutError extends LlmError {
  constructor(ms: number) {
    super(`No response for ${Math.round(ms / 1000)} seconds`);
    this.name = 'LlmTimeoutError';
  }
}

/** Status 200 on an LlmError: the server replied, but not with an answer (e.g. LM Studio's "Unexpected endpoint"). */
function noAnswer(json: any): LlmError {
  return new LlmError(errorText(json) || 'the reply had no answer in it', 200);
}

function errorText(json: any): string {
  const e = json?.error;
  return !e ? '' : typeof e === 'string' ? e : String(e.message ?? JSON.stringify(e));
}

/** True when the server is unreachable or hung, so asking about the next email would fail the same way. */
export function isServerDown(err: unknown): boolean {
  return err instanceof LlmError && err.status === undefined;
}

/** Silence allowed before a request is given up. Generous: a big model can take minutes to load and read a long prompt. */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

/** Listing models needs no AI work, so a server that takes longer than this is stuck. */
const LIST_TIMEOUT_MS = 20_000;

/** True when the server rejected the request because the model can't use tools. */
export function isToolsUnsupported(err: unknown): boolean {
  if (!(err instanceof LlmError)) return false;
  const text = `${err.message} ${err.body ?? ''}`;
  return (err.status === 400 || err.status === 422 || err.status === 500 || err.status === 501) && /tool|function/i.test(text);
}

export function describeLlmError(err: unknown, baseUrl: string): string {
  if (err instanceof DOMException && err.name === 'AbortError') return 'Stopped.';
  if (err instanceof LlmError) {
    if (err.status === 403) {
      return `The AI server at ${baseUrl} refused the request (403). If you use Ollama, set the environment variable OLLAMA_ORIGINS=moz-extension://* and restart Ollama. For LM Studio, enable CORS in the server settings.`;
    }
    if (err.status === 200) {
      return `The AI server at ${baseUrl} replied, but not with an answer: ${err.message.slice(0, 300)}. Check the server address (it should usually end in /v1) and the model name.`;
    }
    if (err.status === 404) {
      return `The AI server returned 404. Check the base URL (it should usually end in /v1) and that the model name exists. Details: ${err.body?.slice(0, 300) ?? ''}`;
    }
    if (err instanceof LlmTimeoutError) {
      return `The AI server at ${baseUrl} stopped answering (${err.message.toLowerCase()}). It may be stuck or overloaded; try restarting it.`;
    }
    if (err.status === undefined) {
      return `Couldn't reach the AI server at ${baseUrl}. Is Ollama / LM Studio running? (${err.message})`;
    }
    return `AI server error ${err.status}: ${(err.body || err.message).slice(0, 400)}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export class LlmClient {
  constructor(public config: LlmConfig, private fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  private url(path: string): string {
    return apiBase(this.config.baseUrl) + path;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) h.Authorization = `Bearer ${this.config.apiKey}`;
    return h;
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), { ...init, headers: { ...this.headers(), ...(init.headers ?? {}) } });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      throw new LlmError(e instanceof Error ? e.message : String(e));
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new LlmError(`HTTP ${res.status}`, res.status, body);
    }
    return res;
  }

  async listModels(): Promise<string[]> {
    const json = await this.withIdleTimeout(undefined, async (signal) => (await this.request('/models', { method: 'GET', signal })).json(), LIST_TIMEOUT_MS);
    const data = json?.data ?? json?.models;
    if (!Array.isArray(data)) throw noAnswer(json);
    return data.map((m: any) => m.id ?? m.name).filter(Boolean).sort();
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResult> {
    const report = this.config.priority !== 'background' ? llmActivity.hook : null;
    report?.('start');
    try {
      return await this.withIdleTimeout(opts.signal, (signal, alive) => this.chatInner(messages, { ...opts, signal }, alive));
    } finally {
      report?.('end');
    }
  }

  /** Runs `fn` with a signal that also fires after a silence; `alive` restarts the clock. */
  private async withIdleTimeout<T>(outer: AbortSignal | undefined, fn: (signal: AbortSignal, alive: () => void) => Promise<T>, ms = this.config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS): Promise<T> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, ms);
    };
    if (outer?.aborted) stop();
    outer?.addEventListener('abort', stop, { once: true });
    alive();
    try {
      return await fn(controller.signal, alive);
    } catch (e) {
      if (timedOut && !outer?.aborted) throw new LlmTimeoutError(ms);
      throw e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', stop);
    }
  }

  private async chatInner(messages: ChatMessage[], opts: ChatOptions, alive: () => void): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages,
      stream: true,
      temperature: opts.temperature ?? this.config.temperature ?? 0.3,
    };
    if (opts.tools?.length) {
      body.tools = opts.tools;
      body.tool_choice = 'auto';
    }
    if (opts.jsonMode) body.response_format = { type: 'json_object' };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;

    const res = await this.request('/chat/completions', {
      method: 'POST',
      body: JSON.stringify(body),
      signal: opts.signal,
    });

    alive();
    const type = res.headers.get('content-type') ?? '';
    if (!res.body || type.includes('application/json')) {
      const json = await res.json();
      const choice = json?.choices?.[0];
      if (!choice) throw noAnswer(json);
      const msg = choice.message ?? {};
      const content = msg.content ?? '';
      if (content) opts.onDelta?.(content);
      return { content, toolCalls: normalizeToolCalls(msg.tool_calls ?? []), finishReason: choice.finish_reason ?? undefined };
    }
    return readStream(res.body, opts.onDelta, alive);
  }

  /** One-shot prompt without tools. */
  async complete(system: string, user: string, opts: ChatOptions = {}): Promise<string> {
    const r = await this.chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      opts,
    );
    return r.content;
  }

  /**
   * One-shot prompt that must return JSON. Output is capped (see jsonMaxTokens) so a model that
   * rambles or loops can't fill the context window. A reply cut off by that cap is treated as a
   * failure rather than parsed. The single retry is a fresh request with a stricter reminder —
   * the failed reply is never sent back, so a runaway answer can't inflate the retry's prompt.
   * Returns null when both attempts fail.
   */
  async completeJson<T>(system: string, user: string, opts: JsonOptions = {}): Promise<T | null> {
    const { items: _items, ...chatOpts } = opts;
    const maxTokens = jsonMaxTokens(opts);
    const attempt = async (userText: string, temperature: number): Promise<T | null> => {
      const r = await this.chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: userText },
        ],
        { ...chatOpts, temperature, maxTokens },
      );
      if (r.finishReason === 'length') return null;
      return extractJson<T>(r.content);
    };
    const first = await attempt(user, 0.1);
    if (first !== null) return first;
    return attempt(`${user}

Reply with ONLY the JSON — no explanation, no reasoning, nothing before or after it.`, 0);
  }

  async embed(model: string, inputs: string[], signal?: AbortSignal): Promise<number[][]> {
    const report = this.config.priority !== 'background' ? llmActivity.hook : null;
    report?.('start');
    let json: any;
    try {
      json = await this.withIdleTimeout(signal, async (sig) =>
        (await this.request('/embeddings', { method: 'POST', body: JSON.stringify({ model, input: inputs }), signal: sig })).json(),
      );
    } finally {
      report?.('end');
    }
    const data: any[] = json?.data ?? [];
    return data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding as number[]);
  }
}

function normalizeToolCalls(raw: any[]): ToolCall[] {
  return raw
    .filter((c) => c?.function?.name)
    .map((c, i) => ({
      id: c.id || `call_${Date.now().toString(36)}_${i}`,
      type: 'function' as const,
      function: {
        name: c.function.name,
        arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}),
      },
    }));
}

/** Parses an OpenAI-style SSE stream, accumulating content and tool-call fragments. */
export async function readStream(body: ReadableStream<Uint8Array>, onDelta?: (t: string) => void, onActivity?: () => void): Promise<ChatResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finishReason: string | undefined;
  let answered = false;
  const calls: { id?: string; name: string; args: string }[] = [];

  const handle = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let json: any;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    // The server accepted the request and then failed on it (prompt too long, model crashed).
    if (json?.error) throw new LlmError(errorText(json), 500, errorText(json));
    const choice = json?.choices?.[0];
    if (choice) answered = true;
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta ?? choice?.message ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onDelta?.(delta.content);
    }
    const tcs: any[] = delta.tool_calls ?? [];
    tcs.forEach((tc) => {
      // Standard servers send `index`; some (older Ollama) send whole calls with only an id.
      const idx =
        typeof tc.index === 'number' ? tc.index : tc.id || calls.length === 0 ? calls.length : calls.length - 1;
      if (!calls[idx]) calls[idx] = { name: '', args: '' };
      const slot = calls[idx];
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.name += tc.function.name;
      const a = tc.function?.arguments;
      if (typeof a === 'string') slot.args += a;
      else if (a && typeof a === 'object') slot.args = JSON.stringify(a);
    });
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    onActivity?.();
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer) handle(buffer);
  if (!answered) throw noAnswer(null);

  return {
    content,
    toolCalls: normalizeToolCalls(
      calls.filter(Boolean).map((c) => ({ id: c.id, function: { name: c.name, arguments: c.args || '{}' } })),
    ),
    finishReason,
  };
}
