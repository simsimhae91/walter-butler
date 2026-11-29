import type { WalterConfig, WorkerAdapter, WorkerId } from '../types.js';
import type { Clock } from '../util/time.js';
import { MockAdapter } from './mock.js';

export interface AdapterDeps {
  config: WalterConfig;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  repoPath: string;
  requested?: WorkerId[];     // --worker로 직접 지목한 수행원
}

/** 아직 붙이지 않은 수행원: 계획에서 빠지도록 available=false만 돌려준다. */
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
      return new MockAdapter({ clock: deps.clock, scriptPath: deps.env.WALTER_MOCK_SCRIPT ?? null });
    default:
      return unavailable(id, '어댑터가 아직 없습니다');
  }
}

export { MockAdapter } from './mock.js';
