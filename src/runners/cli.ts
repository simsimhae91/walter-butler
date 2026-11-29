import { extractJsonObject, isRecord, safeParse } from '../util/json.js';
import { capture, freshSessionEnv } from '../util/proc.js';
import { ButlerTransportError, type ButlerRequest, type ButlerResponse, type ButlerRunner } from './types.js';

export interface CliButlerOptions {
  backend: 'claude' | 'codex';
  bin: string;
  model: string | null;
  extraArgs: string[];      // CLI 버전 차이 흡수용. 배열 그대로 붙인다
  cwd: string;              // 목표 작업 폴더
  env?: NodeJS.ProcessEnv;
  systemPromptFlag?: string | null;   // claude 전용: 시스템 프롬프트를 따로 넘기는 플래그
}

/** `claude --output-format json`의 래퍼에서 result 본문을 꺼낸다. 형식이 다르면 stdout 전체를 쓴다. */
export function unwrapClaudeJson(stdout: string): { text: string; isError: boolean } {
  const parsed = safeParse(stdout.trim());
  const pick = (value: unknown): { text: string; isError: boolean } | null =>
    (isRecord(value) && typeof value.result === 'string' ? { text: value.result, isError: value.is_error === true } : null);
  if (Array.isArray(parsed)) {
    for (let i = parsed.length - 1; i >= 0; i--) {
      const hit = pick(parsed[i]);
      if (hit) return hit;
    }
  }
  return pick(parsed) ?? { text: stdout, isError: false };
}

/**
 * 집사 두뇌를 실제 CLI로 부른다(§9.2).
 * - claude: `claude -p <prompt> --output-format json [--model m] [extraArgs]`
 * - codex:  `codex exec <prompt> [--model m] [extraArgs]`
 * 시스템 프롬프트는 --system-prompt류 플래그가 확인되면 따로 넘기고, 아니면 userMessage 앞에 붙인다.
 * 집사는 도구를 쓰지 않는다: 필요한 맥락은 엔진이 이미 인라인했다.
 * 주인의 Claude Code 환경(플러그인·MCP·스킬·훅)을 끌고 오지 않게 하는 플래그는 config의 extraArgs에 있다.
 */
export class CliButlerRunner implements ButlerRunner {
  constructor(private readonly opts: CliButlerOptions) {}

  async run(req: ButlerRequest): Promise<ButlerResponse> {
    const { backend, bin, model, extraArgs } = this.opts;
    // 시스템 프롬프트 플래그를 확인한 CLI면 따로 넘기고, 아니면 사용자 메시지 앞에 붙여 한 프롬프트로 보낸다
    const flag = backend === 'claude' ? this.opts.systemPromptFlag ?? null : null;
    const prompt = flag ? req.userMessage : `${req.systemPrompt}\n\n---\n\n${req.userMessage}`;
    const modelArgs = model ? ['--model', model] : [];
    const args = backend === 'claude'
      ? ['-p', prompt, '--output-format', 'json', ...(flag ? [flag, req.systemPrompt] : []), ...modelArgs, ...extraArgs]
      : ['exec', prompt, ...modelArgs, ...extraArgs];
    const started = Date.now();
    const out = await capture(bin, args, { cwd: this.opts.cwd, env: freshSessionEnv(this.opts.env), timeoutMs: req.timeoutMs, maxBytes: 8 * 1024 * 1024 });
    const who = `${req.role} 집사(${backend})`;
    if (out.error) throw new ButlerTransportError(`${who}: '${bin}' 실행 실패 — ${out.error}`);
    if (out.timedOut) throw new ButlerTransportError(`${who}: ${req.timeoutMs}ms 안에 응답하지 않음`);
    if (out.code !== 0) {
      const tail = (out.stderr.trim() || out.stdout.trim()).split('\n').slice(-3).join(' / ');
      throw new ButlerTransportError(`${who}: 종료 코드 ${out.code}${out.signal ? ` (${out.signal})` : ''} — ${tail}`);
    }
    const unwrapped = backend === 'claude' ? unwrapClaudeJson(out.stdout) : { text: out.stdout, isError: false };
    if (unwrapped.isError) throw new ButlerTransportError(`${who}: CLI가 오류를 돌려줌 — ${unwrapped.text.slice(0, 300)}`);
    return { raw: unwrapped.text, json: extractJsonObject(unwrapped.text), durationMs: Date.now() - started, backend };
  }
}
