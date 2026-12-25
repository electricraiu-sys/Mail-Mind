import type { ToolHandler } from './agent';
import type { ChatMessage } from './llm';
import { isLocalUrl, type Settings } from './settings';

/**
 * The AI server's context size: how much text (instructions + conversation + answer) the model can see at once.
 * Ollama silently drops the start of anything longer, which looks like a forgetful or confused AI. The
 * OpenAI-style API doesn't report the size, so this asks each server's own API, warns when it is small, and
 * works out what fits.
 */

export const CONTEXT_KEY = 'contextInfo';
export type ServerKind = 'ollama' | 'lmstudio' | 'llamacpp';

export interface ContextInfo {
  baseUrl: string;
  model: string;
  tokens: number;
  server: ServerKind;
}

/** Below this the chat has to leave tools out and forgets quickly, so the user is told. */
export const SMALL_CONTEXT = 8192;
export const RECOMMENDED_CONTEXT = 16384;
/** Low on purpose (English prose is nearer 4), so an estimate errs towards fitting. */
const CHARS_PER_TOKEN = 3.5;
const PROBE_MS = 4000;

type Server = Pick<Settings, 'baseUrl' | 'apiKey' | 'model'>;

const positive = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null);

/**
 * Asks the server for the context size in use. Null when it can't tell (e.g. Ollama hasn't loaded the model yet).
 * Only asks servers on this computer or LAN.
 */
export async function detectContext(s: Server, fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<ContextInfo | null> {
  if (!s.model || !isLocalUrl(s.baseUrl)) return null;
  const root = s.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const ask = async (path: string, body?: unknown): Promise<any> => {
    try {
      const res = await fetchImpl(root + path, {
        method: body ? 'POST' : 'GET',
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(PROBE_MS),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const info = (tokens: number | null, server: ServerKind) => (tokens ? { baseUrl: s.baseUrl, model: s.model, tokens, server } : null);

  const ps = await ask('/api/ps');
  if (Array.isArray(ps?.models)) {
    const full = s.model.includes(':') ? s.model : `${s.model}:latest`;
    const loaded = ps.models.find((m: any) => m?.name === full || m?.model === full);
    const tokens = positive(loaded?.context_length);
    if (tokens) return info(tokens, 'ollama');
    // Not loaded: only a size set in the model itself is certain. (model_info has the maximum, not what is used.)
    const show = await ask('/api/show', { model: s.model });
    return info(positive(Number(String(show?.parameters ?? '').match(/^\s*num_ctx\s+(\d+)/m)?.[1])), 'ollama');
  }
  const lm = await ask('/api/v0/models');
  if (Array.isArray(lm?.data)) return info(positive(lm.data.find((m: any) => m?.id === s.model)?.loaded_context_length), 'lmstudio');
  const props = await ask('/props');
  return info(positive(props?.default_generation_settings?.n_ctx), 'llamacpp');
}

/** What was last detected for this server and model. */
export async function getContextInfo(s: Server): Promise<ContextInfo | null> {
  const stored = await messenger.storage.local.get(CONTEXT_KEY);
  const c = stored?.[CONTEXT_KEY] as ContextInfo | undefined;
  return c && c.baseUrl === s.baseUrl && c.model === s.model ? c : null;
}

/** Detects again and remembers the answer; falls back to the last known one while the model isn't loaded. */
export async function refreshContextInfo(s: Server, fetchImpl?: typeof fetch): Promise<ContextInfo | null> {
  const known = await getContextInfo(s);
  const found = await detectContext(s, fetchImpl);
  if (!found) return known;
  if (found.tokens !== known?.tokens || found.server !== known.server) await messenger.storage.local.set({ [CONTEXT_KEY]: found });
  return found;
}

/** How to raise the context size, for each server. */
export function contextFix(server: ServerKind): string {
  const n = RECOMMENDED_CONTEXT;
  if (server === 'ollama') return `Set the environment variable OLLAMA_CONTEXT_LENGTH to ${n} (or raise “Context length” in the Ollama app's settings), then quit and restart Ollama.`;
  if (server === 'lmstudio') return `In LM Studio, reload the model with its context length set to ${n}.`;
  return `Restart llama-server with -c ${n}.`;
}

export function contextWarning(info: ContextInfo | null): string | null {
  if (!info || info.tokens >= SMALL_CONTEXT) return null;
  return `The AI can only see ${info.tokens.toLocaleString()} tokens at a time, which is too small for MailMind to work well: it may forget what you asked or miss parts of emails. ${contextFix(info.server)} If your graphics card runs out of memory, try ${SMALL_CONTEXT}.`;
}

// ---------------------------------------------------------------------------
// Fitting a chat request into the context
// ---------------------------------------------------------------------------

/** Offered even when nothing suggests them, most useful first. */
const CORE_TOOLS = ['search_messages', 'get_message', 'propose_actions', 'find_emails_about', 'summarize_messages', 'draft_reply', 'find_junk_candidates'];
const ALWAYS = 2;

/** Words in the user's request that call for a tool. */
const TOOL_WORDS: [RegExp, string[]][] = [
  [/\b(delete|trash|remove|move|archive|mark|flag|star|get rid|yes|do it|them|those|these)\b/i, ['propose_actions']],
  [/\b(folders?|file|filing|sort|organi[sz]e|tidy)\b/i, ['suggest_filing', 'list_folders', 'create_folder']],
  [/\b(junk|spam|clean|promo\w*|clutter)\b/i, ['find_junk_candidates']],
  [/\b(who|senders?|most|how many)\b/i, ['group_by_sender']],
  [/\b(rules?|filters?|automatic\w*|always|future|from now on)\b/i, ['propose_rule', 'list_rules']],
  [/\b(repl(y|ies)|respond|answer)\b/i, ['draft_reply', 'find_followups']],
  [/\b(write|draft|compose|new email|send)\b/i, ['draft_email', 'draft_reply']],
  [/\b(attach\w*|files?|documents?|pdfs?|photos?|invoices?|receipts?)\b/i, ['list_attachments', 'find_emails_about']],
  [/\b(about|related|regarding|everything|anything|all)\b/i, ['find_emails_about']],
  [/\b(threads?|conversations?|discussion)\b/i, ['summarize_thread']],
  [/\b(summar\w*|compare|overview)\b/i, ['summarize_messages', 'summarize_thread']],
  [/\b(calendar|events?|meetings?|appointments?|deadlines?|dates?|to-?dos?|tasks?)\b/i, ['extract_events']],
  [/\b(waiting|follow\w*|answered|nudge|chase|unanswered)\b/i, ['find_followups']],
  [/\b(unsubscribe|newsletters?|subscriptions?|mailing lists?|marketing)\b/i, ['find_subscriptions']],
  [/\b(tag\w*|label\w*)\b/i, ['suggest_tags', 'propose_actions']],
  [/\b(briefing|digest|missed?|today|morning)\b/i, ['daily_digest']],
  [/\b(categor\w*|topics?|groups?)\b/i, ['list_smart_categories', 'find_in_smart_category', 'suggest_smart_categories', 'set_sender_category', 'sort_into_smart_categories']],
  [/\b(like|similar|meaning)\b/i, ['semantic_search']],
];

export interface ContextPlan {
  /** Names of the tools to describe to the model; undefined = all. */
  offer?: Set<string>;
  historyCharBudget: number;
  maxToolResultChars: number;
}

const MAX_RESULT = 8000;
const MIN_HISTORY = 2000;

/** Splits the context between instructions, tools, conversation and answer. Unknown size = the user's settings as they are. */
export function planContext(o: { tokens: number | null | undefined; systemChars: number; tools: ToolHandler[]; history: ChatMessage[]; historyCharBudget: number }): ContextPlan {
  if (!o.tokens) return { historyCharBudget: o.historyCharBudget, maxToolResultChars: MAX_RESULT };
  const forAnswer = Math.min(2048, o.tokens / 4);
  const room = Math.floor((o.tokens - forAnswer) * CHARS_PER_TOKEN) - o.systemChars;
  const size = new Map(o.tools.map((t) => [t.def.function.name, JSON.stringify(t.def).length]));
  const all = [...size.values()].reduce((a, b) => a + b, 0);
  const wantHistory = Math.min(o.historyCharBudget, MAX_RESULT, Math.floor(room * 0.5));
  const forTools = room - wantHistory;

  let used = all;
  let offer: Set<string> | undefined;
  if (all > forTools) {
    offer = new Set();
    used = 0;
    const picks = rankTools(o.history);
    picks.concat([...size.keys()].filter((n) => !picks.includes(n))).forEach((name, i) => {
      const n = size.get(name);
      if (n === undefined || (i >= ALWAYS && used + n > forTools)) return;
      offer!.add(name);
      used += n;
    });
  }
  const historyCharBudget = Math.min(o.historyCharBudget, Math.max(MIN_HISTORY, room - used));
  return { offer, historyCharBudget, maxToolResultChars: Math.min(MAX_RESULT, Math.max(1000, Math.floor(historyCharBudget * 0.7))) };
}

/** Tools by how likely this conversation needs them: the basics, then what was asked for, then recently used, then the rest of the core. */
export function rankTools(history: ChatMessage[]): string[] {
  const asked = history.filter((m) => m.role === 'user' && !m.content?.startsWith('[TOOL RESULT')).slice(-3).reverse();
  const matched = asked.flatMap((m) => TOOL_WORDS.filter(([re]) => re.test(m.content ?? '')).flatMap(([, names]) => names));
  const recent = history.slice(-20).flatMap((m) => m.tool_calls?.map((c) => c.function.name) ?? []);
  return [...new Set([...CORE_TOOLS.slice(0, ALWAYS), ...matched, ...recent, ...CORE_TOOLS])];
}
