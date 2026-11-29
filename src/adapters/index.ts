import type { WalterConfig, WorkerAdapter, WorkerId } from '../types.js';
import { capture } from '../util/proc.js';
import type { Clock } from '../util/time.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { MockAdapter } from './mock.js';
import { SzAdapter } from './sz.js';
import { binFor } from './types.js';

export interface AdapterDeps {
  config: WalterConfig;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  repoPath: string;
}

/** 모르는 id: 계획에서 빠지도록 available=false만 돌려준다. */
function unavailable(id: WorkerId, detail: string): WorkerAdapter {
  return {
    id,
    probe: async () => ({ available: false, version: null, detail }),
    start: async () => { throw new Error(`${id} 수행원을 띄울 수 없습니다: ${detail}`); },
  };
}

export function resolveAdapter(id: WorkerId, deps: AdapterDeps): WorkerAdapter {
  switch (id) {
    case 'mock':
      return new MockAdapter({ clock: deps.clock, scriptPath: deps.env.WALTER_MOCK_SCRIPT ?? null, stepDelayMs: Number(deps.env.WALTER_MOCK_DELAY_MS ?? 0) || 0 });
    case 'claude':
      return new ClaudeAdapter({ config: deps.config.adapters.claude, env: deps.env });
    case 'codex':
      return new CodexAdapter({ config: deps.config.adapters.codex, env: deps.env });
    case 'sz':
      return new SzAdapter({ config: deps.config.adapters.sz, env: deps.env, repoPath: deps.repoPath });
    default:
      return unavailable(id, `모르는 수행원: ${String(id)}`);
  }
}

export type Detectable = 'claude' | 'codex' | 'sz' | 'butler';

/**
 * 설치된 CLI의 --help를 읽어, 실제로 있는 플래그만 config.json 기본값에 넣는다(§18-11: 플래그를 추측하지 않는다).
 * 이미 값이 있는 항목은 건드리지 않는다. 주인은 .walter/config.json의 extraArgs로 언제든 바꿀 수 있다.
 */
export async function detectConfig(base: WalterConfig, env: NodeJS.ProcessEnv, which: Detectable[]): Promise<{ config: WalterConfig; notes: string[] }> {
  const config: WalterConfig = structuredClone(base);
  const notes: string[] = [];
  const cache = new Map<string, Promise<string>>();
  const help = (bin: string, args: string[]): Promise<string> => {
    const key = `${bin} ${args.join(' ')}`;
    if (!cache.has(key)) cache.set(key, capture(bin, args, { env, timeoutMs: 15000 }).then((out) => (out.error || out.code !== 0 ? '' : out.stdout)));
    return cache.get(key) as Promise<string>;
  };

  for (const id of ['claude', 'sz'] as const) {
    if (!which.includes(id) || config.adapters[id].extraArgs.length > 0) continue;
    const text = await help(binFor(id, { env, config: config.adapters[id] }), ['--help']);
    if (text.includes('--permission-mode') && /"auto"/.test(text)) {
      // 실측: acceptEdits로는 헤드리스 수행원의 셸 명령(테스트 실행·커밋)이 전부 승인 대기에 걸려 아무것도 끝내지 못한다.
      config.adapters[id].extraArgs = ['--permission-mode', 'auto'];
      notes.push(`수행원 ${id}: --permission-mode auto (Claude Code의 자동 승인 모드: 테스트 실행·커밋까지 스스로 하고, 위험한 동작은 Claude Code가 막습니다)`);
    } else if (text.includes('--permission-mode') && text.includes('acceptEdits')) {
      config.adapters[id].extraArgs = ['--permission-mode', 'acceptEdits'];
      notes.push(`수행원 ${id}: --permission-mode acceptEdits (파일 수정만 허용. 셸 명령은 승인 대기에 걸려 수행원이 테스트·커밋을 못 할 수 있습니다)`);
    }
    if (text.includes('--include-partial-messages')) {
      // 실측: 수행원이 긴 파일 하나를 쓰는 동안 스트림에는 완성된 메시지가 올 때까지(600줄에 149초) 한 줄도 오지 않는다.
      // 조각을 받아야 "쓰는 중"과 "멈춤"을 가릴 수 있다. 조각의 내용은 로그에 싣지 않는다.
      config.adapters[id].extraArgs = [...config.adapters[id].extraArgs, '--include-partial-messages'];
      notes.push(`수행원 ${id}: --include-partial-messages (긴 출력을 쓰는 동안에도 살아 있는지 봅니다. 없으면 쓰는 중인 수행원이 정체로 보일 수 있습니다)`);
    }
  }
  if (which.includes('codex') && config.adapters.codex.extraArgs.length === 0) {
    const text = await help(binFor('codex', { env, config: config.adapters.codex }), ['exec', '--help']);
    const flags: string[] = [];
    if (text.includes('--json')) flags.push('--json');
    if (text.includes('--sandbox') && text.includes('workspace-write')) flags.push('--sandbox', 'workspace-write');
    if (text.includes('--skip-git-repo-check')) flags.push('--skip-git-repo-check');
    if (flags.length > 0) {
      config.adapters.codex.extraArgs = flags;
      notes.push(`수행원 codex: ${flags.join(' ')} (작업 폴더 안 쓰기 허용, git 저장소가 아니어도 실행)`);
    }
  }
  if (which.includes('butler') && config.butler.extraArgs.length === 0) {
    if (config.butler.backend === 'claude') {
      // 집사는 읽고 판단만 한다. 주인의 Claude Code 환경(플러그인·MCP·스킬·훅·개인 설정)을 끌고 오면
      // 호출마다 수만~십수만 토큰이 붙고, 훅이 끼워 넣는 지시가 집사 판단을 흐린다.
      const text = await help(binFor('claude', { env, config: config.adapters.claude }), ['--help']);
      const flags: string[] = [];
      if (text.includes('--tools')) flags.push('--tools', '');
      if (text.includes('--strict-mcp-config')) flags.push('--strict-mcp-config');
      if (text.includes('--disable-slash-commands')) flags.push('--disable-slash-commands');
      if (text.includes('--setting-sources')) flags.push('--setting-sources', 'project,local');
      if (text.includes('--no-session-persistence')) flags.push('--no-session-persistence');
      if (flags.length > 0) {
        config.butler.extraArgs = flags;
        notes.push(`집사 두뇌 claude: ${flags.map((f) => f || '""').join(' ')} (도구·MCP·스킬·개인 설정 없이 읽고 판단만, 세션 기록도 남기지 않음)`);
      }
      if (/--system-prompt </.test(text)) config.butler.systemPromptFlag = '--system-prompt';
    } else if (config.butler.backend === 'codex') {
      const text = await help(binFor('codex', { env, config: config.adapters.codex }), ['exec', '--help']);
      const flags: string[] = [];
      if (text.includes('--sandbox') && text.includes('read-only')) flags.push('--sandbox', 'read-only');
      if (text.includes('--skip-git-repo-check')) flags.push('--skip-git-repo-check');
      if (text.includes('--ephemeral')) flags.push('--ephemeral');
      if (flags.length > 0) {
        config.butler.extraArgs = flags;
        notes.push(`집사 두뇌 codex: ${flags.join(' ')} (읽고 판단만, 세션 기록도 남기지 않음)`);
      }
    }
  }
  return { config, notes };
}

export { ClaudeAdapter } from './claude.js';
export { CodexAdapter } from './codex.js';
export { MockAdapter } from './mock.js';
export { SzAdapter } from './sz.js';
export { binFor } from './types.js';
