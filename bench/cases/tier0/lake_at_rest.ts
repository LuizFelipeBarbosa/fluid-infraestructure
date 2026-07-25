/**
 * M0 gate 2, 3 and 4 — the C-property (well-balancedness), its negative control, and a positive
 * control.
 *
 * Still water over sloping terrain must not move. Not "must move only a little": the gate is an
 * EXACT equality, `max|q| === 0.0`, because the formulation in docs/adr/0003 makes the slope term
 * identically zero in fp32 rather than merely small. A tolerance here would hide the one bug this
 * test exists to find.
 *
 * Three assertions, and the second and third are what make the first mean anything:
 *
 *   NULL     a flat lake over slope, bumps and a closed bowl stays perfectly still, and its total
 *            volume is bit-identical after 1000 steps.
 *   NEGATIVE the same lake, with depths derived from ABSOLUTE elevations instead of datum-relative
 *            ones, MUST move. If it does not, the null assertion is not sensitive enough to be
 *            evidence of anything, and the correct response is to fix the test.
 *   POSITIVE a perturbed lake MUST move, and must conserve mass while doing so. Without this,
 *            `max|q| === 0` is satisfied by a solver that never dispatches momentum at all.
 */

import { Solver } from '../../../packages/solver/src/Solver.ts';
import { SolverStatics } from '../../../packages/solver/src/SolverStatics.ts';
import type { SimParams } from '../../../packages/solver/src/gpu/buffers.ts';
import type { BenchCase, CaseContext, CaseResult, Assertion } from '../../harness/case.ts';
import {
  absoluteDatumDepths,
  buildTerrain,
  countNonZero,
  DATUM_M,
  lakeDepths,
  maxAbs,
  QUANTUM,
  sum,
  type Terrain,
} from './terrain.ts';

// 2048^2 is the default production grid (4.1 x 4.1 km at dx = 2 m); 4096^2 is the hard cap. Both
// are exercised here rather than only at the sizes that run quickly, because the failure this gate
// looks for is a precision failure and precision failures find you at scale.
const SIZES = [1024, 2048, 4096] as const;
const STEPS = 1000;

const PARAMS: Omit<SimParams, 'nx' | 'ny'> = {
  dx: 2.0,
  // Generous for still water and small enough to stay well inside CFL once the positive control
  // starts moving: dt = 0.5 * dx / sqrt(g*h) with h ~ 4 m gives ~0.16 s.
  dt: 0.05,
  // theta < 1 on purpose. The de Almeida stencil reads neighbouring faces, which is what makes the
  // ping-pong load-bearing; running this gate at theta = 1 would let a data race through.
  theta: 0.8,
  nManning: 0.03,
  hDry: 2e-4,
  froudeClamp: true,
};

async function runLake(
  ctx: CaseContext,
  terrain: Terrain,
  depths: Float32Array,
  steps: number,
): Promise<{ maxQx: number; maxQy: number; volume: number; h: Float32Array; clampGain: number }> {
  const { device } = await ctx.device({ nx: terrain.nx, ny: terrain.ny });
  const statics = await SolverStatics.create(device, terrain, terrain.z, {
    ...PARAMS,
    nx: terrain.nx,
    ny: terrain.ny,
  });
  const solver = new Solver(statics, depths);

  solver.step(steps);

  const { h, qx, qy } = solver.current;
  const [depth, fx, fy, ledger] = await Promise.all([
    solver.read(h),
    solver.read(qx),
    solver.read(qy),
    solver.readLedger(),
  ]);

  solver.destroy();
  statics.destroy();
  device.destroy();

  return {
    maxQx: maxAbs(fx),
    maxQy: maxAbs(fy),
    volume: sum(depth),
    h: depth,
    clampGain: ledger[0] ?? 0,
  };
}

export const lakeAtRest: BenchCase = {
  name: 'lake-at-rest',
  tier: 'tier0',
  description: 'Still water does not move (exact), with negative and positive controls.',

  async run(ctx: CaseContext): Promise<CaseResult> {
    const assertions: Assertion[] = [];
    const measurements: Record<string, number | string> = {
      steps: STEPS,
      theta: PARAMS.theta,
      'quantum (m)': QUANTUM,
      'datum (m)': DATUM_M,
    };

    // --- NULL: the C-property, at three grid sizes -----------------------------------------------
    for (const n of SIZES) {
      const terrain = buildTerrain(n, n);
      const initial = lakeDepths(terrain);
      const volume0 = sum(initial);
      const r = await runLake(ctx, terrain, initial, STEPS);

      const still = r.maxQx === 0 && r.maxQy === 0;
      assertions.push({
        name: `${n}x${n}: still water does not move`,
        pass: still,
        value: still ? '0 exactly' : `max|qx| ${r.maxQx.toExponential(3)}, max|qy| ${r.maxQy.toExponential(3)}`,
        expected: 0,
        tolerance: null,
      });
      assertions.push({
        name: `${n}x${n}: volume bit-identical after ${STEPS} steps`,
        pass: r.volume === volume0,
        value: r.volume,
        expected: volume0,
        tolerance: null,
        detail: r.volume === volume0 ? undefined : `drift ${(r.volume - volume0).toExponential(3)} m`,
      });
      assertions.push({
        name: `${n}x${n}: no water manufactured by a clamp`,
        pass: r.clampGain === 0,
        value: `${r.clampGain} um`,
        expected: 0,
        tolerance: null,
      });

      measurements[`wet cells @${n}`] = countNonZero(initial);
    }

    // --- NEGATIVE CONTROL ------------------------------------------------------------------------
    // Depths derived from absolute elevations. This MUST fail to stay still; if it does not, the
    // null assertion above is not measuring anything.
    {
      const terrain = buildTerrain(512, 512);
      const r = await runLake(ctx, terrain, absoluteDatumDepths(terrain), STEPS);
      const moved = r.maxQx > 0 || r.maxQy > 0;
      assertions.push({
        name: 'NEGATIVE CONTROL: absolute-datum depths DO move (proves the gate is sensitive)',
        pass: moved,
        value: moved
          ? `max|q| ${Math.max(r.maxQx, r.maxQy).toExponential(3)} m^2/s`
          : 'still — the gate is not sensitive',
        detail: moved
          ? `Deriving depth from 800 m absolute elevations rounds at 2^-14 m, four times coarser ` +
            `than the ${QUANTUM} m terrain quantum, so the flat surface is no longer flat to fp32.`
          : 'Deriving depth at an 800 m datum did not perturb the surface enough to move water. ' +
            'Fix the TEST (raise the datum or refine the quantum), not the solver.',
      });
      measurements['negative control max|q|'] = Math.max(r.maxQx, r.maxQy).toExponential(3);
    }

    // --- POSITIVE CONTROL ------------------------------------------------------------------------
    // A column of extra water must actually move, and the total must be conserved while it does.
    // This is what rules out "the solver passes because it does nothing".
    {
      const terrain = buildTerrain(512, 512);
      const perturbed = lakeDepths(terrain);
      const centre = Math.floor(terrain.ny / 2) * terrain.nx + Math.floor(terrain.nx / 2);
      perturbed[centre] = Math.fround(perturbed[centre]! + 1.0);
      const volume0 = sum(perturbed);

      const r = await runLake(ctx, terrain, perturbed, 200);
      const moved = r.maxQx > 0 || r.maxQy > 0;
      const drift = Math.abs(r.volume - volume0) / volume0;

      assertions.push({
        name: 'POSITIVE CONTROL: a perturbed lake does move',
        pass: moved,
        value: `max|q| ${Math.max(r.maxQx, r.maxQy).toExponential(3)} m^2/s`,
      });
      assertions.push({
        name: 'POSITIVE CONTROL: mass conserved while moving',
        pass: drift < 1e-6,
        value: drift.toExponential(3),
        expected: '< 1e-6',
        tolerance: 1e-6,
      });
      measurements['positive control drift'] = drift.toExponential(3);
    }

    return {
      assertions,
      measurements,
      notes: [
        'The exact gate is only meaningful because the terrain is quantised to 2^-16 m over a ' +
          '<64 m relative range, which keeps W - z inside fp32s mantissa. See terrain.ts.',
      ],
    };
  },
};

export default lakeAtRest;
