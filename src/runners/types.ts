import type { ButlerBackend, ButlerId, ButlerPurpose } from '../types.js';

export interface ButlerRequest {
  role: ButlerId;
  purpose: ButlerPurpose;
  systemPrompt: string;
  userMessage: string;      // 엔진이 인라인한 맥락
  schemaName: string;       // 'TaskBrief' 등. 복구 프롬프트에 쓴다
  timeoutMs: number;        // 기본 120000
}

export interface ButlerResponse {
  raw: string;
  json: unknown;            // 파싱·검증 전 원본(본문에서 꺼낸 JSON 객체, 못 꺼냈으면 undefined)
  durationMs: number;
  backend: ButlerBackend;
}

export interface ButlerRunner {
  run(req: ButlerRequest): Promise<ButlerResponse>;
}

/** 스키마가 두 번 깨졌다. 기본값으로 때우지 않고 엔진이 BUTLER_FAILED로 바꾼다. */
export class ButlerOutputError extends Error {
  constructor(public readonly role: ButlerId, message: string) {
    super(message);
    this.name = 'ButlerOutputError';
  }
}

/** 타임아웃·비정상 종료 같은 전송 오류. 엔진이 2회까지 다시 부른다. */
export class ButlerTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ButlerTransportError';
  }
}
