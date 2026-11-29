import type { ButlerId, ButlerReport } from '../types.js';
import { arbiter } from './arbiter.js';
import type { ButlerDef } from './contract.js';
import { gate } from './gate.js';
import { intent } from './intent.js';
import { monitor } from './monitor.js';
import { redteam } from './redteam.js';
import { retro } from './retro.js';
import { strategy } from './strategy.js';

type ReportOf<K extends ButlerId> = Extract<ButlerReport, { role: K }>['report'];

/** 7명 고정(§3-4). 5번은 예산·재무관이 아니라 중재자다. */
export const BUTLERS: { [K in ButlerId]: ButlerDef<ReportOf<K>> } = {
  intent, strategy, monitor, redteam, arbiter, gate, retro,
};

export const SEATS: ButlerId[] = ['intent', 'strategy', 'monitor', 'redteam', 'arbiter', 'gate', 'retro'];

export { arbiter, gate, intent, monitor, redteam, retro, strategy };
export { consult, gateCriteria, ownerWordsForWorker } from './contract.js';
export type { ButlerContext, ButlerDef, EvidenceFacts, RunObservation, WorkerStatus } from './contract.js';
export { enforceGate, citesWorkerResult } from './gate.js';
export { enforceArbiter } from './arbiter.js';
