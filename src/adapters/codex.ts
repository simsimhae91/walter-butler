import type { AdapterProbe, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerOrder } from '../types.js';
import { isRecord, safeParse } from '../util/json.js';
import { freshSessionEnv, probeBin } from '../util/proc.js';
import { CliWorkerHandle, clipText, type ParsedLine } from './cliworker.js';
import { binFor, type CliAdapterOptions } from './types.js';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const command = (value: unknown): string => (Array.isArray(value) ? value.join(' ') : text(value));

/**
 * `codex exec` 출력 한 줄 → 수행원 이벤트.
 * --json이면 msg 계열(구형)과 item 계열(신형)을 text/tool로 옮기고, 형식을 모르면 줄 전체를 text로 둔다.
 * 파싱 실패가 작업 실패가 되면 안 된다.
 */
export function parseCodexLine(line: string, at: string): ParsedLine {
  const raw = (): ParsedLine => ({ events: [{ kind: 'text', at, text: clipText(line) }] });
  const obj = safeParse(line);
  if (!isRecord(obj)) return raw();

  if (isRecord(obj.msg)) {
    const msg = obj.msg;
    switch (msg.type) {
      case 'session_configured': return { events: [{ kind: 'init', at, sessionId: text(msg.session_id) || null }], sessionId: text(msg.session_id) || null };
      case 'agent_message': return { events: [{ kind: 'text', at, text: clipText(text(msg.message)) }], finalMessage: text(msg.message) };
      case 'exec_command_begin': return { events: [{ kind: 'tool', at, name: 'exec', summary: clipText(command(msg.command), 300) }] };
      case 'exec_command_end': return { events: [{ kind: 'text', at, text: `[result] exit ${String(msg.exit_code ?? '?')} ${clipText(text(msg.stdout) || text(msg.aggregated_output), 2000)}`.trim(), from: 'tool' }] };
      case 'error': return { events: [{ kind: 'error', at, message: clipText(text(msg.message) || line) }] };
      case 'task_complete': return text(msg.last_agent_message) ? { events: [], finalMessage: text(msg.last_agent_message) } : raw();
      default: return raw();
    }
  }

  if (typeof obj.type === 'string') {
    if (obj.type === 'thread.started') return { events: [{ kind: 'init', at, sessionId: text(obj.thread_id) || null }], sessionId: text(obj.thread_id) || null };
    if (obj.type === 'error' || obj.type === 'turn.failed') {
      const detail = isRecord(obj.error) ? text(obj.error.message) : text(obj.message);
      return { events: [{ kind: 'error', at, message: clipText(detail || line) }] };
    }
    if (obj.type.startsWith('item.') && isRecord(obj.item)) {
      const item = obj.item;
      const completed = obj.type === 'item.completed';
      const events: WorkerEvent[] = [];
      if (item.type === 'agent_message' && text(item.text)) {
        return completed ? { events: [{ kind: 'text', at, text: clipText(text(item.text)) }], finalMessage: text(item.text) } : { events: [] };
      }
      if (item.type === 'command_execution') {
        if (!completed) events.push({ kind: 'tool', at, name: 'exec', summary: clipText(command(item.command), 300) });
        else events.push({ kind: 'text', at, text: `[result] exit ${String(item.exit_code ?? '?')} ${clipText(text(item.aggregated_output), 2000)}`.trim(), from: 'tool' });
        return { events };
      }
      if (item.type === 'file_change' && completed) {
        const changes = Array.isArray(item.changes) ? item.changes.map((c) => (isRecord(c) ? text(c.path) : '')).filter(Boolean).join(', ') : '';
        return { events: [{ kind: 'tool', at, name: 'edit', summary: changes || '파일 변경' }] };
      }
      if (item.type === 'error') return { events: [{ kind: 'error', at, message: clipText(text(item.message) || line) }] };
    }
  }
  return raw();
}

/** Codex CLI를 수행원으로 쓴다. --resume이 없으므로 STEER는 종료 후 새 exec + 지시문이다. */
export class CodexAdapter implements WorkerAdapter {
  readonly id = 'codex' as const;

  constructor(private readonly opts: CliAdapterOptions = {}) {}

  bin(): string {
    return binFor('codex', this.opts);
  }

  async probe(): Promise<AdapterProbe> {
    const probe = await probeBin(this.bin(), this.opts.env ?? process.env);
    return { available: probe.available, version: probe.version, detail: probe.detail };
  }

  /** codex exec <prompt> [--model ...] [extraArgs] — cwd가 작업 폴더다. --json 여부는 extraArgs가 정한다. */
  private args(prompt: string): string[] {
    const model = this.opts.config?.model;
    return ['exec', prompt, ...(model ? ['--model', model] : []), ...(this.opts.config?.extraArgs ?? [])];
  }

  async start(order: WorkerOrder): Promise<WorkerHandle> {
    return CliWorkerHandle.start({
      worker: this.id,
      bin: this.bin(),
      order,
      env: { ...freshSessionEnv(this.opts.env ?? process.env), ...(this.opts.childEnv ?? {}) },
      progressMs: this.opts.progressMs ?? 5000,
      graceMs: this.opts.graceMs ?? 10000,
      firstArgs: this.args(order.prompt),
      steerArgs: ({ message, logTail }) => this.args(`${order.prompt}\n\n## 지금까지의 로그(꼬리)\n${logTail || '(없음)'}\n\n## 새 지시\n${message}`),
      parseLine: parseCodexLine,
    });
  }
}
