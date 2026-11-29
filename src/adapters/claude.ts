import type { AdapterProbe, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerId, WorkerOrder } from '../types.js';
import { isRecord, safeParse } from '../util/json.js';
import { freshSessionEnv, probeBin } from '../util/proc.js';
import { CliWorkerHandle, clipEnds, clipText, type CliWorkerSpec, type ParsedLine } from './cliworker.js';
import { binFor, type CliAdapterOptions } from './types.js';

function toolSummary(input: unknown): string {
  if (!isRecord(input)) return '';
  const key = ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'prompt'].find((k) => typeof input[k] === 'string');
  return clipText(key ? String(input[key]) : JSON.stringify(input), 300);
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
}

/** `claude -p --output-format stream-json --verbose`의 NDJSON 한 줄 → 수행원 이벤트. 모르는 줄은 text로 남긴다. */
export function parseClaudeLine(line: string, at: string): ParsedLine {
  const raw = (): ParsedLine => ({ events: [{ kind: 'text', at, text: clipText(line) }] });
  const obj = safeParse(line);
  if (!isRecord(obj)) return raw();
  const sessionId = typeof obj.session_id === 'string' ? obj.session_id : undefined;
  // 생성 중 조각(--include-partial-messages). 내용은 완성된 메시지로 따로 오므로 싣지 않고, 살아 있다는 표식만 남긴다
  if (obj.type === 'stream_event') {
    const event = isRecord(obj.event) ? obj.event : {};
    const delta = isRecord(event.delta) ? event.delta : {};
    if (event.type === 'error') {
      const error = isRecord(event.error) ? event.error : {};
      return { events: [{ kind: 'error', at, message: `[stream] ${clipText(typeof error.message === 'string' ? error.message : line, 300)}` }] };
    }
    if (event.type !== 'content_block_delta') return { events: [] };
    const thinking = delta.type === 'thinking_delta' || delta.type === 'signature_delta';
    return { events: [{ kind: 'text', at, text: thinking ? '[thinking]' : '[writing]' }] };
  }
  // 도구 호출이 오래 걸릴 때 CLI가 30초마다 내는 신호: 그 호출이 아직 돌고 있다
  if (obj.type === 'tool_progress') {
    const seconds = typeof obj.elapsed_time_seconds === 'number' ? ` ${Math.round(obj.elapsed_time_seconds)}초째` : '';
    return { events: [{ kind: 'text', at, text: `[running] ${typeof obj.tool_name === 'string' ? obj.tool_name : 'tool'}${seconds}` }] };
  }
  if (obj.type === 'init' || (obj.type === 'system' && (obj.subtype === 'init' || obj.subtype === undefined))) {
    return { events: [{ kind: 'init', at, sessionId: sessionId ?? null }], ...(sessionId ? { sessionId } : {}) };
  }
  // 아는 시스템 줄은 짧게 줄인다. 원문은 stdout.jsonl에 그대로 있고, 집사에게 주는 로그 꼬리를 소음으로 채우지 않는다.
  if (obj.type === 'system') {
    const str = (value: unknown): string => (typeof value === 'string' ? value : '');
    switch (obj.subtype) {
      case 'hook_started':
        return { events: [] };
      case 'hook_response':
        if (obj.exit_code === 0 || obj.exit_code === undefined || obj.exit_code === null) return { events: [] };
        return { events: [{ kind: 'text', at, text: `[hook] ${str(obj.hook_name) || 'hook'} 실패(exit ${String(obj.exit_code)}): ${clipText(str(obj.stderr) || str(obj.output), 200)}` }] };
      case 'thinking_tokens':
        return { events: [{ kind: 'text', at, text: '[thinking]' }] }; // 살아 있다는 신호(정체로 오해하지 않게 남긴다)
      case 'task_started':
        return { events: [{ kind: 'text', at, text: `[task] 시작${obj.is_backgrounded === true ? '(백그라운드)' : ''}: ${clipText(str(obj.description) || str(obj.task_type) || 'task', 200)}` }] };
      case 'task_notification':
        return { events: [{ kind: 'text', at, text: `[task] ${str(obj.status) || 'unknown'}: ${clipText(str(obj.summary) || str(obj.task_id), 200)}` }] };
      case 'permission_denied':
        return { events: [{ kind: 'error', at, message: `[permission] ${str(obj.tool_name) || 'tool'} 실행이 승인되지 않음: ${clipText(str(obj.message) || str(obj.decision_reason), 200)}` }] };
      default:
        return raw();
    }
  }
  if (obj.type === 'rate_limit_event') {
    const info = isRecord(obj.rate_limit_info) ? obj.rate_limit_info : {};
    const used = typeof info.utilization === 'number' ? ` ${Math.round(info.utilization * 100)}%` : '';
    return { events: [{ kind: 'text', at, text: `[rate-limit] ${String(info.status ?? 'unknown')} ${String(info.rateLimitType ?? '')}${used}`.replace(/\s+/g, ' ').trim() }] };
  }
  if (obj.type === 'assistant' || obj.type === 'user') {
    const message = isRecord(obj.message) ? obj.message : {};
    const content = Array.isArray(message.content) ? message.content : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [];
    const events: WorkerEvent[] = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        events.push({ kind: 'text', at, text: clipText(block.text) });
      } else if (block.type === 'tool_use') {
        events.push({ kind: 'tool', at, name: typeof block.name === 'string' ? block.name : 'tool', summary: toolSummary(block.input) });
      } else if (block.type === 'tool_result') {
        const text = clipEnds(blockText(block.content));
        // 도구가 낸 출력이다(0이 아닌 코드로 끝난 명령의 출력 포함). 수행원이 쓴 글과 구분해 둔다
        if (block.is_error === true) events.push({ kind: 'error', at, message: text || '도구 오류', from: 'tool' });
        else if (text.trim()) events.push({ kind: 'text', at, text: `[result] ${text}`, from: 'tool' });
      }
    }
    return events.length > 0 ? { events, ...(sessionId ? { sessionId } : {}) } : { events: [], ...(sessionId ? { sessionId } : {}) };
  }
  if (obj.type === 'result') {
    const result = typeof obj.result === 'string' ? obj.result : '';
    const failed = obj.is_error === true;
    const text = result || (typeof obj.subtype === 'string' ? `(결과 본문 없음: ${obj.subtype})` : '');
    const denials = Array.isArray(obj.permission_denials)
      ? obj.permission_denials.filter(isRecord).map((d) => {
        const input = isRecord(d.tool_input) ? d.tool_input : {};
        const what = typeof input.command === 'string' ? input.command : JSON.stringify(input);
        return `${typeof d.tool_name === 'string' ? d.tool_name : 'tool'}: ${clipText(what, 200)}`;
      })
      : [];
    return {
      events: [failed ? { kind: 'error', at, message: clipText(text || '수행원이 오류로 끝남') } : { kind: 'text', at, text: clipText(text) }],
      finalMessage: text,
      ...(denials.length > 0 ? { denials } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }
  return raw();
}

/** Claude Code를 수행원으로 쓴다. sz 어댑터가 이것을 상속한다. */
export class ClaudeAdapter implements WorkerAdapter {
  readonly id: WorkerId = 'claude';

  constructor(protected readonly opts: CliAdapterOptions = {}) {}

  protected binId(): 'claude' | 'sz' {
    return 'claude';
  }

  bin(): string {
    return binFor(this.binId(), this.opts);
  }

  protected env(): NodeJS.ProcessEnv {
    return { ...freshSessionEnv(this.opts.env ?? process.env), ...(this.opts.childEnv ?? {}) };
  }

  async probe(): Promise<AdapterProbe> {
    const probe = await probeBin(this.bin(), this.opts.env ?? process.env);
    return { available: probe.available, version: probe.version, detail: probe.detail };
  }

  /** claude -p <prompt> --output-format stream-json --verbose [--resume <sessionId>] [--model ...] [extraArgs] */
  protected args(prompt: string, sessionId: string | null): string[] {
    const model = this.opts.config?.model;
    return [
      '-p', prompt, '--output-format', 'stream-json', '--verbose',
      ...(sessionId ? ['--resume', sessionId] : []),
      ...(model ? ['--model', model] : []),
      ...(this.opts.config?.extraArgs ?? []),
    ];
  }

  protected firstPrompt(order: WorkerOrder): string {
    return order.prompt;
  }

  /** 엔진이 죽은 뒤 남은 프로세스가 이 목표의 것인지 명령줄로 알아볼 수 있게 붙이는 표식. */
  protected tag(order: WorkerOrder): string {
    return `[walter ${order.goalId} ${order.runId}]`;
  }

  /** 세션이 있으면 --resume + 지시문, 없으면 지시서 + 로그 꼬리 + 지시문으로 새 세션. */
  protected steerPrompt(order: WorkerOrder, message: string, sessionId: string | null, logTail: string): string {
    if (sessionId) return `${message}\n\n${this.tag(order)}`;
    return `${order.prompt}\n\n## 지금까지의 로그(꼬리)\n${logTail || '(없음)'}\n\n## 새 지시\n${message}`;
  }

  protected spec(order: WorkerOrder): CliWorkerSpec {
    return {
      worker: this.id,
      bin: this.bin(),
      order,
      env: this.env(),
      progressMs: this.opts.progressMs ?? 5000,
      graceMs: this.opts.graceMs ?? 10000,
      firstArgs: this.args(this.firstPrompt(order), null),
      steerArgs: ({ message, sessionId, logTail }) => this.args(this.steerPrompt(order, message, sessionId, logTail), sessionId),
      parseLine: parseClaudeLine,
    };
  }

  async start(order: WorkerOrder): Promise<WorkerHandle> {
    return CliWorkerHandle.start(this.spec(order));
  }
}
