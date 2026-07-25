/**
 * Steady rainfall on an inclined plane — the momentum sign check, and the first test of the source
 * term and the flux divergence together.
 *
 * This is the most relevant analytic case in the suite because it *is* the product's regime: rain
 * falling on a slope, with friction, running off. Everything else validates a component.
 *
 * It is also the only cheap gate that can catch a sign error in the water-surface slope term.
 * Lake-at-rest structurally cannot: `surfaceDelta` is identically zero there, so momentum could be
 * wired backwards and the C-property would still hold perfectly. Here, a flipped sign drives water
 * uphill and the profile inverts.
 *
 * WHAT IS GATED AND WHY. The discharge law q(x) = i*x follows from conservation alone and holds for
 * any bed slope, any friction law — so it is gated hard, on both slopes, to a part in 10^3. The
 * kinematic depth solution is gated only where it is a valid reference (see steady_plane.ts): on a
 * 1% slope beyond x = 250 m, where the diffusive-wave correction is under 0.2%. On a 0.1% slope the
 * correction reaches ~8% near the upstream end, so there the case *characterises* the deviation and
 * checks it matches the predicted correction, rather than gating against a reference that does not
 * apply.
 *
 * Delestre et al. (2013), IJNMF 72(3):269-300 — use the hal-02633461 erratum.
 */

import { Solver } from '../../../packages/solver/src/Solver.ts';
import { SolverStatics } from '../../../packages/solver/src/SolverStatics.ts';
import { EDGE } from '../../../packages/solver/src/gpu/buffers.ts';
import type { BenchCase, CaseContext, CaseResult, Assertion } from '../../harness/case.ts';
import { diffusiveCorrection, kinematicDepth, N_MANNING } from './steady_plane.ts';

const LENGTH = 1000;
/** The case is 1D; the extra rows make the north/south walls explicit and catch y-direction leaks. */
const NY = 4;
const DX = 4;
const DT = 0.5;
/** Steady to the last digit well before this — verified identical at 20 000, 40 000 and 80 000 s. */
const SECONDS = 40000;

const RAIN_MM_PER_HOUR = 100;
const RAIN_RATE = RAIN_MM_PER_HOUR / 1000 / 3600; // m/s

/** Excludes the upstream singularity (h -> 0 as x -> 0) and the transmissive outflow boundary. */
const WINDOW = { from: 50, to: 950 };
/** Where the kinematic reference is sound: the diffusive correction is under 0.2% here. */
const KINEMATIC_WINDOW = { from: 250, to: 950 };

interface Profile {
  /** Depth at cell centres, x = (i + 0.5) * dx. */
  readonly h: Float32Array;
  /** Unit-width discharge at EAST faces, x = (i + 1) * dx. */
  readonly q: Float32Array;
  readonly nx: number;
}

async function runPlane(ctx: CaseContext, slope: number): Promise<Profile> {
  const nx = Math.round(LENGTH / DX);
  const z = new Float32Array(nx * NY);

  // Bed descends eastward; x is measured from the closed upstream edge. The datum is arbitrary —
  // absolute elevation never enters solver arithmetic (docs/adr/0003) — so it is simply shifted to
  // keep z positive.
  for (let i = 0; i < nx; i++) {
    const zi = Math.fround(slope * LENGTH - slope * ((i + 0.5) * DX));
    for (let j = 0; j < NY; j++) z[j * nx + i] = zi;
  }

  const { device } = await ctx.device({ nx, ny: NY });
  const statics = await SolverStatics.create(
    device,
    { nx, ny: NY },
    z,
    {
      nx,
      ny: NY,
      dx: DX,
      dt: DT,
      theta: 1.0, // Plain Bates: this case measures the scheme, not the stencil weighting.
      nManning: N_MANNING,
      // The upstream end is genuinely near-zero depth. A rain-on-grid threshold would truncate
      // exactly the part of the profile the analytic solution is thinnest at.
      hDry: 1e-6,
      froudeClamp: true,
      rainRate: RAIN_RATE,
      openEdges: EDGE.EAST,
      // Disable the thin-film roughness override: it is a numerical damping choice, and this case
      // exists to measure the physics underneath it.
      shallowDepth: 0,
    },
  );

  const solver = new Solver(statics, new Float32Array(nx * NY));
  const steps = Math.round(SECONDS / DT);
  // Chunked so a divergence surfaces as NaN in the profile rather than a hung queue.
  for (let done = 0; done < steps; done += 2000) solver.step(Math.min(2000, steps - done));

  const hAll = await solver.read(solver.current.h);
  const qAll = await solver.read(solver.current.qx);

  const row = Math.floor(NY / 2);
  const h = new Float32Array(nx);
  const q = new Float32Array(nx);
  for (let i = 0; i < nx; i++) {
    h[i] = hAll[row * nx + i]!;
    q[i] = qAll[row * nx + i]!;
  }

  solver.destroy();
  statics.destroy();
  device.destroy();
  return { h, q, nx };
}

export const swashesRainPlane: BenchCase = {
  name: 'swashes-rain-plane',
  tier: 'tier1',
  description: 'Steady rain on an inclined plane. Gates conservation; catches a momentum sign error.',

  async run(ctx: CaseContext): Promise<CaseResult> {
    const assertions: Assertion[] = [];
    const measurements: Record<string, number | string> = {
      'rain (mm/h)': RAIN_MM_PER_HOUR,
      'manning n': N_MANNING,
      'domain (m)': LENGTH,
      'dx (m)': DX,
      'settle (s)': SECONDS,
    };

    for (const slope of [0.001, 0.01]) {
      const { h, q, nx } = await runPlane(ctx, slope);
      const tag = `S0=${slope}`;

      if (!h.every(Number.isFinite) || !q.every(Number.isFinite)) {
        assertions.push({ name: `${tag}: profile is finite`, pass: false, value: 'diverged' });
        continue;
      }

      // --- Conservation. Exact, and independent of every modelling choice. -----------------------
      // q is stored at the EAST face of each cell, so its station is (i+1)*dx, not the cell centre.
      // Comparing it against i*x_centre instead produces a tidy 4% "error" at x = 50 that is purely
      // a half-cell offset — worth stating, because it looks exactly like a real bias.
      let worstQ = 0;
      let worstQAt = 0;
      for (let i = 0; i < nx; i++) {
        const xFace = (i + 1) * DX;
        if (xFace < WINDOW.from || xFace > WINDOW.to) continue;
        const err = Math.abs(q[i]! / (RAIN_RATE * xFace) - 1);
        if (err > worstQ) {
          worstQ = err;
          worstQAt = xFace;
        }
      }
      assertions.push({
        name: `${tag}: discharge law q(x) = i*x`,
        pass: worstQ < 2e-3,
        value: `worst ${worstQ.toExponential(3)} at x=${worstQAt}m`,
        expected: '< 2e-3',
        tolerance: 2e-3,
        detail: 'Pure conservation — validates the rain source, the flux divergence and continuity.',
      });

      // --- Momentum direction. A flipped slope sign inverts the profile. -------------------------
      const at = (x: number) => h[Math.round(x / DX - 0.5)]!;
      const rising = at(250) < at(500) && at(500) < at(750);
      assertions.push({
        name: `${tag}: depth increases downslope (momentum sign)`,
        pass: rising,
        value: `h(250)=${at(250).toFixed(5)} h(500)=${at(500).toFixed(5)} h(750)=${at(750).toFixed(5)}`,
        detail: rising
          ? undefined
          : 'Depth decreases downslope: the water-surface slope term has the wrong sign and water ' +
            'is being driven uphill. Nothing in Tier 0 can detect this.',
      });

      // --- Depth against kinematic, gated only where kinematic is a valid reference. -------------
      if (slope === 0.01) {
        let sumErr = 0;
        let sumRef = 0;
        let linf = 0;
        for (let i = 0; i < nx; i++) {
          const x = (i + 0.5) * DX;
          if (x < KINEMATIC_WINDOW.from || x > KINEMATIC_WINDOW.to) continue;
          const exact = kinematicDepth(x, slope, RAIN_RATE);
          const err = Math.abs(h[i]! - exact);
          sumErr += err;
          sumRef += exact;
          linf = Math.max(linf, err / exact);
        }
        const l1 = sumErr / sumRef;
        assertions.push({
          name: `${tag}: depth vs kinematic, L1 over x in [${KINEMATIC_WINDOW.from}, ${KINEMATIC_WINDOW.to}]`,
          pass: l1 < 0.02,
          value: l1.toExponential(3),
          expected: '< 2e-2',
          tolerance: 0.02,
        });
        assertions.push({
          name: `${tag}: depth vs kinematic, Linf`,
          pass: linf < 0.05,
          value: linf.toExponential(3),
          expected: '< 5e-2',
          tolerance: 0.05,
        });
        measurements[`${tag} L1 vs kinematic`] = l1.toExponential(3);
      }

      // --- Characterise the model difference rather than gate on it. -----------------------------
      // On the shallow slope the diffusive correction is large near the upstream end. Check the
      // solver sits ABOVE kinematic by roughly the predicted factor: right direction, right order.
      // A failure here means the deviation is not the known model difference and wants explaining.
      {
        const x = 500;
        const i = Math.round(x / DX - 0.5);
        const ratio = h[i]! / kinematicDepth(x, slope, RAIN_RATE);
        const predicted = diffusiveCorrection(x, slope, RAIN_RATE);
        const agrees = ratio > 1 && Math.abs(ratio - predicted) < 0.01;
        assertions.push({
          name: `${tag}: excess over kinematic matches the diffusive-wave correction at x=500m`,
          pass: agrees,
          value: `measured ${ratio.toFixed(4)}, predicted ${predicted.toFixed(4)}`,
          tolerance: 0.01,
          detail:
            'The local-inertial scheme balances friction against the WATER-SURFACE slope, not the ' +
            'bed slope, so it correctly sits above the kinematic solution. See steady_plane.ts.',
        });
        measurements[`${tag} h/h_kin at x=500`] = ratio.toFixed(4);
        measurements[`${tag} predicted`] = predicted.toFixed(4);
      }

      measurements[`${tag} h(950m)`] = h[Math.round(950 / DX - 0.5)]!.toFixed(5);
    }

    return {
      assertions,
      measurements,
      notes: [
        'The kinematic depth solution is NOT gated on the 0.1% slope: the diffusive-wave ' +
          'correction reaches ~8% there and does not shrink under refinement (measured convergence ' +
          'orders 0.12 then 0.06 across a 4x refinement). Gating it would mean breaking a correct ' +
          'scheme to match an inapplicable reference.',
        'The full diffusive-wave reference, and the convergence-order study, land with the rest of ' +
          'SWASHES at M2.',
      ],
    };
  },
};

export default swashesRainPlane;
