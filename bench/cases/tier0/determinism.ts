/**
 * M0 gate 5 — the race detector.
 *
 * Run the identical simulation three times on the same device and bit-compare. Any difference is
 * unambiguously a data race: same hardware, same driver, same shader, same inputs, so there is no
 * legitimate source of variation.
 *
 * This is deliberately a SEPARATE test from "the answer changed" (a golden-value comparison).
 * A golden mismatch across devices is usually a driver or a toolchain difference and needs
 * judgement; a same-device determinism failure needs none. Keeping them apart is what lets this one
 * stay an exact, non-negotiable gate that nobody is ever tempted to loosen.
 *
 * It must run at theta < 1. At theta = 1 the momentum update reads only the face it writes, so a
 * hypothetical in-place update would be safe and this would prove nothing. The de Almeida stencil
 * reads the neighbouring faces, which is what makes the buffer discipline matter at all.
 *
 * The scenario has to be one where water actually moves. Still water is trivially deterministic.
 */

import { Solver } from '../../../packages/solver/src/Solver.ts';
import { SolverStatics } from '../../../packages/solver/src/SolverStatics.ts';
import type { BenchCase, CaseContext, CaseResult, Assertion } from '../../harness/case.ts';
import { buildTerrain, lakeDepths, maxAbs } from './terrain.ts';

const N = 512;
const STEPS = 300;
const REPEATS = 3;
const THETA = 0.8;

/** A ridge of extra water, so the whole domain is in motion rather than one quiet corner. */
function perturbedLake(nx: number, ny: number, base: Float32Array): Float32Array {
  const h = Float32Array.from(base);
  for (let j = Math.floor(ny * 0.4); j < Math.floor(ny * 0.6); j++) {
    for (let i = Math.floor(nx * 0.4); i < Math.floor(nx * 0.6); i++) {
      const n = j * nx + i;
      h[n] = Math.fround(h[n]! + 0.75);
    }
  }
  return h;
}

async function runOnce(
  ctx: CaseContext,
  options: { unsafeAliasQForRaceControl?: boolean; size?: number; steps?: number } = {},
): Promise<{ h: Float32Array; qx: Float32Array }> {
  const n = options.size ?? N;
  const terrain = buildTerrain(n, n);
  const { device } = await ctx.device({ nx: n, ny: n });
  const statics = await SolverStatics.create(device, terrain, terrain.z, {
    nx: n,
    ny: n,
    dx: 2.0,
    dt: 0.05,
    theta: THETA,
    nManning: 0.03,
    hDry: 2e-4,
    froudeClamp: true,
  });
  const solver = new Solver(statics, perturbedLake(n, n, lakeDepths(terrain)), options);

  solver.step(options.steps ?? STEPS);
  const h = await solver.read(solver.current.h);
  const qx = await solver.read(solver.current.qx);

  solver.destroy();
  statics.destroy();
  device.destroy();
  return { h, qx };
}

/**
 * Build a Solver with `qIn` and `qOut` aliased and try to step it, returning the validation error
 * WebGPU raises — or null if it accepts the aliasing, which would be the alarming outcome.
 *
 * A small grid and ten steps: we are testing what the API permits, not what the physics does.
 */
async function captureAliasValidationError(ctx: CaseContext): Promise<string | null> {
  const n = 128;
  const terrain = buildTerrain(n, n);
  const { device } = await ctx.device({ nx: n, ny: n });
  const statics = await SolverStatics.create(device, terrain, terrain.z, {
    nx: n,
    ny: n,
    dx: 2.0,
    dt: 0.05,
    theta: THETA,
    nManning: 0.03,
    hDry: 2e-4,
    froudeClamp: true,
  });
  const solver = new Solver(statics, perturbedLake(n, n, lakeDepths(terrain)), {
    unsafeAliasQForRaceControl: true,
  });

  device.pushErrorScope('validation');
  solver.step(10);
  const error = await device.popErrorScope();

  solver.destroy();
  statics.destroy();
  device.destroy();
  return error ? error.message : null;
}

function countDifferences(a: Float32Array, b: Float32Array): { count: number; maxDelta: number } {
  let count = 0;
  let maxDelta = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      count++;
      const d = Math.abs(a[i]! - b[i]!);
      if (d > maxDelta) maxDelta = d;
    }
  }
  return { count, maxDelta };
}

export const determinism: BenchCase = {
  name: 'determinism',
  tier: 'tier0',
  description: 'Identical runs are bit-identical. Detects read-write races in the theta stencil.',

  async run(ctx: CaseContext): Promise<CaseResult> {
    const runs = [];
    for (let r = 0; r < REPEATS; r++) runs.push(await runOnce(ctx));

    const assertions: Assertion[] = [];
    const reference = runs[0]!;
    const cells = reference.h.length;

    // The test is worthless if the reference run is a still lake, so prove it moved first.
    const motion = maxAbs(reference.qx);
    assertions.push({
      name: 'PRECONDITION: water is actually moving',
      pass: motion > 1e-4,
      value: `max|qx| ${motion.toExponential(3)} m^2/s`,
      expected: '> 1e-4',
      detail: motion > 1e-4 ? undefined : 'A still domain is trivially deterministic — fix the scenario.',
    });

    for (let r = 1; r < REPEATS; r++) {
      const run = runs[r]!;
      const dh = countDifferences(reference.h, run.h);
      const dq = countDifferences(reference.qx, run.qx);

      assertions.push({
        name: `run 1 vs run ${r + 1}: depth bit-identical`,
        pass: dh.count === 0,
        value: dh.count === 0 ? '0 differing floats' : `${dh.count}/${cells} differ`,
        expected: 0,
        tolerance: null,
        detail:
          dh.count === 0
            ? undefined
            : `max deviation ${dh.maxDelta.toExponential(3)} m. Same device, same inputs — this is ` +
              'a race. Check that every kernel reading a neighbour writes to a different buffer.',
      });
      assertions.push({
        name: `run 1 vs run ${r + 1}: discharge bit-identical`,
        pass: dq.count === 0,
        value: dq.count === 0 ? '0 differing floats' : `${dq.count}/${cells} differ`,
        expected: 0,
        tolerance: null,
        detail:
          dq.count === 0
            ? undefined
            : `max deviation ${dq.maxDelta.toExponential(3)} m^2/s. See docs/adr/0007.`,
      });
    }

    // --- STRUCTURAL CONTROL ----------------------------------------------------------------------
    // Attempting the in-place update the ping-pong exists to prevent, and asserting that WebGPU
    // REFUSES it.
    //
    // This began life as a behavioural control — run the aliased version twice and show it diverges.
    // It does not diverge, at any grid size or step count measured on this device, and the reason
    // turned out to be better than the test: binding one buffer as both `read-only-storage` and
    // `storage` inside a single synchronisation scope is a WebGPU validation error, so the dispatch
    // never executes at all. The race is not merely discouraged, it is unrepresentable.
    //
    // Asserting the validation error is therefore the stronger claim and the true one. See
    // docs/adr/0007 for the correction.
    // The assertion is that an error is RAISED, not that it says any particular thing. Dawn and
    // wgpu both reject this, in quite different words — Dawn talks about "writable usage ... in the
    // same synchronization scope", wgpu about "an exclusive usage ... within the usage scope" — and
    // matching on message text would have made this gate a portability trap rather than a check.
    const aliasError = await captureAliasValidationError(ctx);
    const rejected = aliasError !== null;

    assertions.push({
      name: 'STRUCTURAL CONTROL: WebGPU rejects an in-place q update',
      pass: rejected,
      value: aliasError ? aliasError.split('\n')[0]!.slice(0, 120) : 'no validation error raised',
      detail: rejected
        ? 'The API forbids binding one buffer as read-only and writable in the same scope, so the ' +
          'ping-pong is enforced by the platform rather than by our discipline alone.'
        : 'The aliased binding was ACCEPTED. If that is ever true, this gate reverts to being the ' +
          'only thing standing between us and a silent race — treat it as a release blocker.',
    });

    return {
      assertions,
      measurements: {
        grid: `${N}x${N}`,
        steps: STEPS,
        repeats: REPEATS,
        theta: THETA,
        cells,
      },
      notes: [
        'theta must stay below 1 here. At theta = 1 momentum reads only the face it writes, so a ' +
          'hypothetical in-place update would be safe and the gate would prove nothing.',
        'This case still earns its place after the structural control: WebGPU validation cannot ' +
          'catch races WITHIN a single read_write binding, where an invocation touches a ' +
          'neighbour element rather than its own. Those remain ours to avoid.',
      ],
    };
  },
};

export default determinism;
