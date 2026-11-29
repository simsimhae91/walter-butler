import type { AdapterConfig } from '../types.js';

export type {
  AdapterProbe, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerOrder, WorkerResult,
} from '../types.js';

/** CLI 수행원 어댑터 공통 옵션. 실행 파일은 WALTER_<ID>_BIN → config.bin → 기본 이름 순으로 정한다. */
export interface CliAdapterOptions {
  config?: Partial<AdapterConfig>;
  env?: NodeJS.ProcessEnv;                 // 실행 파일 결정과 자식 프로세스 환경에 쓴다
  childEnv?: Record<string, string>;       // 자식에게만 더 얹을 환경변수(테스트의 가짜 CLI 제어용)
  progressMs?: number;                     // git·로그 관찰 주기(기본 5000)
  graceMs?: number;                        // SIGTERM 뒤 SIGKILL까지 유예(기본 10000)
  observeMs?: number;                      // sz 전용: .sz/ 관찰 주기(기본 10000)
  repoPath?: string;                       // sz 전용: .sz/가 있는 저장소인지 볼 때
  requested?: boolean;                     // sz 전용: --worker sz로 직접 지목했는지
}

export function binFor(id: 'claude' | 'codex' | 'sz', opts: CliAdapterOptions): string {
  const env = opts.env ?? process.env;
  const fromEnv = env[`WALTER_${id.toUpperCase()}_BIN`];
  return fromEnv || opts.config?.bin || (id === 'codex' ? 'codex' : 'claude');
}

/** 수행원 이벤트를 사람이 읽는 한 줄로. 관제·레드팀·게이트가 보는 로그는 이 줄들이다. */
export function renderWorkerEvent(event: import('../types.js').WorkerEvent): string {
  switch (event.kind) {
    case 'init': return `[init] session ${event.sessionId ?? 'unknown'}`;
    case 'text': return event.text;
    case 'tool': return `[tool] ${event.name}: ${event.summary}`;
    case 'error': return `[error] ${event.message}`;
    case 'progress': return `[progress] commits ${event.commits} · files ${event.filesTouched}`;
    case 'exit': return `[exit] code ${event.code ?? 'null'}${event.signal ? ` signal ${event.signal}` : ''}`;
  }
}
