import type { ChatMessage, LlmClient, ToolDef } from './llm';
import { isToolsUnsupported } from './llm';
import { toolsToPrompt, parseToolCall } from './jsonTools';
import { truncate } from './text';

export interface ToolHandler {
  def: ToolDef;
  run(args: Record<string, any>, signal?: AbortSignal): Promise<string>;
}

export interface AgentEvents {
  onAssistantStart?(): void;
  onDelta?(text: string): void;
  onAssistantEnd?(fullText: string, hadToolCall: boolean): void;
  onToolStart?(name: string, args: Record<string, any>): void;
  onToolEnd?(name: string, result: string, isError: boolean): void;
  onModeSwitch?(mode: 'native' | 'json'): void;
  /** The reply just shown was false (see ClaimGuard) and is being replaced: remove it from the screen. */
  onRetract?(): void;
}

/**
 * Small local models sometimes write "I've prepared a proposal, click Approve" without ever calling the tool
 * that shows it. This catches that: if a reply claims a card exists but no card tool ran this turn, the model
 * is sent back once to actually make the call.
 */
export interface ClaimGuard {
  /** Tools that put a card on screen for the user. */
  tools: string[];
  /** Matches a reply that says such a card was prepared. */
  claim: RegExp;
  /** Told to the model when it claims a card without calling a tool. */
  nudge: string;
  /** Appended if the model still makes the claim without a tool call. */
  correction: string;
}

export interface AgentOptions {
  llm: LlmClient;
  system: string;
  /** Conversation so far (user/assistant/tool messages, no system). Mutated in place. */
  history: ChatMessage[];
  tools: ToolHandler[];
  /** Names of the tools to describe to the model, to save space (default all). The others still work if it asks for one. */
  offer?: Set<string>;
  mode: 'native' | 'json';
  maxSteps?: number;
  maxToolResultChars?: number;
  historyCharBudget?: number;
  events?: AgentEvents;
  signal?: AbortSignal;
  claimGuard?: ClaimGuard;
}

export interface AgentResult {
  mode: 'native' | 'json';
  steps: number;
  finalText: string;
}

function msgChars(m: ChatMessage): number {
  return (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
}

const isToolResult = (m: ChatMessage) => m.role === 'tool' || (m.role === 'user' && !!m.content?.startsWith('[TOOL RESULT'));
/** Something the user asked, not a tool result (compatibility mode sends those with the user role too). */
const isQuestion = (m: ChatMessage) => m.role === 'user' && !isToolResult(m);

/** What an older tool result is cut to when the current request alone is over budget. */
const OLD_RESULT_CHARS = 300;
const MIN_LAST_RESULT_CHARS = 1000;

/**
 * Makes the prompt fit a small local context window. Drops whole old turns first; the current turn always keeps
 * the user's question and every tool call with its result, but older results in it are shortened if needed.
 */
export function trimHistory(history: ChatMessage[], budget: number): ChatMessage[] {
  let out = [...history];
  let total = out.reduce((n, m) => n + msgChars(m), 0);
  while (total > budget) {
    const next = out.findIndex((m, i) => i > 0 && isQuestion(m));
    if (next < 0) break;
    total -= out.slice(0, next).reduce((n, m) => n + msgChars(m), 0);
    out = out.slice(next);
  }
  const results = out.flatMap((m, i) => (isToolResult(m) ? [i] : []));
  const last = results[results.length - 1];
  for (const i of results) {
    if (total <= budget) break;
    const content = out[i].content ?? '';
    const max = i === last ? Math.max(MIN_LAST_RESULT_CHARS, content.length - (total - budget)) : OLD_RESULT_CHARS;
    const short = truncate(content, max);
    total -= content.length - short.length;
    out[i] = { ...out[i], content: short };
  }
  return out;
}

function parseArgs(raw: string): Record<string, any> | null {
  if (!raw || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return null;
  }
}

export async function runAgent(o: AgentOptions): Promise<AgentResult> {
  const maxSteps = o.maxSteps ?? 8;
  const maxResult = o.maxToolResultChars ?? 8000;
  const budget = o.historyCharBudget ?? 24000;
  const ev = o.events ?? {};
  const byName = new Map(o.tools.map((t) => [t.def.function.name, t]));
  const offer = o.offer && new Set(o.offer);
  const offered = () => o.tools.filter((t) => !offer || offer.has(t.def.function.name)).map((t) => t.def);
  let mode = o.mode;
  let finalText = '';
  const guard = o.claimGuard;
  let cardShown = false;
  let nudged = false;
  /** Sent with the next request only (never saved): the false reply and the nudge about it. */
  let retry: ChatMessage[] = [];

  /**
   * Checks a final reply. Returns null if the model should get another go; otherwise the reply to keep, with a
   * correction added if it still claims a card that doesn't exist.
   */
  const checkClaim = (content: string): string | null => {
    if (!guard || cardShown || !guard.claim.test(content)) return content;
    if (!nudged) {
      nudged = true;
      ev.onRetract?.();
      retry = [
        { role: 'assistant', content },
        { role: 'user', content: guard.nudge },
      ];
      return null;
    }
    ev.onDelta?.(guard.correction);
    return content + guard.correction;
  };

  const runTool = async (name: string, args: Record<string, any> | null): Promise<string> => {
    const tool = byName.get(name);
    if (tool) offer?.add(name); // described from now on, so a wrong guess at its arguments can be corrected
    ev.onToolStart?.(name, args ?? {});
    let result: string;
    let isError = false;
    if (!tool) {
      result = `ERROR: unknown tool "${name}". Available: ${[...byName.keys()].join(', ')}`;
      isError = true;
    } else if (args === null) {
      result = 'ERROR: tool arguments were not valid JSON. Try again with valid JSON arguments.';
      isError = true;
    } else {
      try {
        result = await tool.run(args, o.signal);
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') throw e;
        result = `ERROR: ${e instanceof Error ? e.message : String(e)}`;
        isError = true;
      }
    }
    result = truncate(result, maxResult);
    if (!isError && guard?.tools.includes(name) && !/nothing (was )?proposed|^no matching/i.test(result)) cardShown = true;
    ev.onToolEnd?.(name, result, isError);
    return result;
  };

  for (let step = 1; step <= maxSteps; step++) {
    if (o.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const trimmed = trimHistory(o.history, budget);
    const defs = offered();
    const system = mode === 'json' ? `${o.system}\n\n${toolsToPrompt(defs)}` : o.system;
    const messages: ChatMessage[] = [{ role: 'system', content: system }, ...trimmed, ...retry];
    retry = [];

    ev.onAssistantStart?.();
    let content = '';
    let toolCalls: { id: string; name: string; args: string }[] = [];
    try {
      const r = await o.llm.chat(messages, {
        tools: mode === 'native' ? defs : undefined,
        signal: o.signal,
        onDelta: mode === 'native' ? ev.onDelta : undefined,
      });
      content = r.content;
      toolCalls = r.toolCalls.map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments }));
    } catch (e) {
      if (mode === 'native' && isToolsUnsupported(e)) {
        mode = 'json';
        ev.onModeSwitch?.('json');
        step--;
        continue;
      }
      throw e;
    }

    if (mode === 'native') {
      if (toolCalls.length) {
        o.history.push({
          role: 'assistant',
          content: content || null,
          tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })),
        });
        ev.onAssistantEnd?.(content, true);
        for (const c of toolCalls) {
          const result = await runTool(c.name, parseArgs(c.args));
          o.history.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: result });
        }
        continue;
      }
      const kept = checkClaim(content);
      if (kept === null) continue;
      content = kept;
      o.history.push({ role: 'assistant', content });
      ev.onAssistantEnd?.(content, false);
      finalText = content;
      return { mode, steps: step, finalText };
    }

    // JSON fallback mode: the model writes {"tool":..., "args":...} in plain text.
    const call = parseToolCall(content, [...byName.keys()]);
    if (call) {
      o.history.push({ role: 'assistant', content });
      ev.onAssistantEnd?.('', true);
      const result = await runTool(call.name, call.args);
      o.history.push({ role: 'user', content: `[TOOL RESULT: ${call.name}]\n${result}\n[END TOOL RESULT]` });
      continue;
    }
    ev.onDelta?.(content);
    const kept = checkClaim(content);
    if (kept === null) continue;
    content = kept;
    o.history.push({ role: 'assistant', content });
    ev.onAssistantEnd?.(content, false);
    finalText = content;
    return { mode, steps: step, finalText };
  }

  finalText = `I stopped after ${maxSteps} steps to avoid looping. Tell me how you'd like to continue.`;
  o.history.push({ role: 'assistant', content: finalText });
  ev.onAssistantStart?.();
  ev.onDelta?.(finalText);
  ev.onAssistantEnd?.(finalText, false);
  return { mode, steps: maxSteps, finalText };
}
