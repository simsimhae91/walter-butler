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
    if (text.includes('--permission-mode') && text.includes('acceptEdits')) {
      config.adapters[id].extraArgs = ['--permission-mode', 'acceptEdits'];
      notes.push(`수행원 ${id}: --permission-mode acceptEdits (작업 폴더 안 파일 수정 허용. 셸 명령 권한은 Claude Code 설정을 따릅니다)`);
    }
  }
  if (which.includes('codex') && config.adapters.codex.extraArgs.length === 0) {
    const text = await help(binFor('codex', { env, config: config.adapters.codex }), ['exec', '--help']);
    const flags: string[] = [];
    if (text.includes('--json')) flags.push('--json');
    if (text.includes('--sandbox') && text.includes('workspace-write')) flags.push('--sandbox', 'workspace-write');
    if (flags.length > 0) {
      config.adapters.codex.extraArgs = flags;
      notes.push(`수행원 codex: ${flags.join(' ')} (작업 폴더 안 쓰기 허용)`);
    }
  }
  if (which.includes('butler') && config.butler.extraArgs.length === 0) {
    if (config.butler.backend === 'claude') {
      const text = await help(binFor('claude', { env, config: config.adapters.claude }), ['--help']);
      if (text.includes('--tools')) {
        config.butler.extraArgs = ['--tools', ''];
        notes.push('집사 두뇌 claude: --tools "" (도구 없이 읽고 판단만)');
      }
    } else if (config.butler.backend === 'codex') {
      const text = await help(binFor('codex', { env, config: config.adapters.codex }), ['exec', '--help']);
      if (text.includes('--sandbox') && text.includes('read-only')) {
        config.butler.extraArgs = ['--sandbox', 'read-only'];
        notes.push('집사 두뇌 codex: --sandbox read-only (읽고 판단만)');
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
