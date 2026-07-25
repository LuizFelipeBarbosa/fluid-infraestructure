/**
 * The bench case contract.
 *
 * A case returns a verdict, not a console dump. That is what lets the same case body run as a CI
 * gate, as a local inner-loop check, and as a row in the generated validation report without three
 * copies of the logic.
 */

import type { SolverDevice } from '../../packages/solver/src/gpu/device.ts';
import type { RuntimeGPU } from './runtime.ts';

export interface CaseContext {
  readonly gpu: RuntimeGPU;
  /** Acquire a device sized for the given grid. Cases own their own devices so limits differ per case. */
  readonly device: (grid?: { nx: number; ny: number } | undefined) => Promise<SolverDevice>;
}

/**
 * A single asserted quantity. `pass` is what CI reads; `detail` is what a human reads when it fails.
 *
 * `tolerance` is deliberately nullable: some gates are exact equalities (still water must not move
 * — not "must move only a little"), and recording that distinction in the report is the difference
 * between a claim and a hope.
 */
export interface Assertion {
  readonly name: string;
  readonly pass: boolean;
  readonly value?: number | string | undefined;
  readonly expected?: number | string | undefined;
  readonly tolerance?: number | null | undefined;
  readonly detail?: string | undefined;
}

export interface CaseResult {
  readonly assertions: readonly Assertion[];
  /** Free-form measurements that are recorded but not gated (throughput, limits, timings). */
  readonly measurements?: Readonly<Record<string, number | string>> | undefined;
  readonly notes?: readonly string[] | undefined;
}

export interface BenchCase {
  readonly name: string;
  readonly tier: 'meta' | 'tier0' | 'tier1' | 'tier2' | 'tier4' | 'perf';
  readonly description: string;
  run(ctx: CaseContext): Promise<CaseResult>;
}

export const passed = (r: CaseResult): boolean => r.assertions.every((a) => a.pass);
