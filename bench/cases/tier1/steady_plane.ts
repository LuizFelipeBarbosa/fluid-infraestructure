/**
 * Reference quantities for steady rainfall on an inclined plane, and an honest account of what each
 * one can and cannot validate.
 *
 * THE DISCHARGE LAW is exact and assumption-free. At steady state every drop that fell upstream of
 * a point must pass through it, so
 *
 *     q(x) = i * x
 *
 * follows from conservation alone — no friction law, no slope, no closure. It validates the source
 * term, the flux divergence and mass conservation together, and it holds for any bed slope. This is
 * the strongest gate on the plane.
 *
 * THE KINEMATIC DEPTH is a modelling assumption, and its limits matter:
 *
 *     h(x) = (n * i * x / sqrt(S0))^(3/5)
 *
 * It assumes the friction slope equals the BED slope — that the water surface runs exactly parallel
 * to the bed. A local-inertial scheme does not assume that. Drop the time derivative from the Bates
 * momentum equation and what survives balances friction against the WATER-SURFACE slope:
 *
 *     dh/dx = S0 - n^2 (i x)^2 / h^(10/3)
 *
 * Since h grows downslope, dh/dx > 0, the effective driving slope is less than S0, and the true
 * depth is correspondingly GREATER than kinematic by roughly
 *
 *     h / h_kinematic  ~=  (1 - (dh/dx) / S0)^(-3/10)
 *
 * That correction is under 0.2% on a 1% slope beyond x = 250 m, and around 8% on a 0.1% slope at
 * x = 50 m. So the kinematic solution is a sound reference in the first regime and a misleading one
 * in the second.
 *
 * This is not a subtle distinction to get wrong. Benchmarked naively against kinematic on a 0.1%
 * slope, this solver reports a ~10% error near the upstream end that DOES NOT SHRINK under grid
 * refinement — measured convergence orders of 0.12 and then 0.06 across a 4x refinement, where a
 * genuine discretisation error would halve. Reading that as a solver bug and "fixing" it would mean
 * breaking a correct scheme to match an inapplicable reference.
 *
 * The full diffusive-wave reference (integrating the ODE above) belongs with the rest of the
 * SWASHES suite at M2. Until then this case gates the exact quantities and characterises the rest.
 */

export const N_MANNING = 0.03;

/** h(x) = (n*i*x/sqrt(S0))^(3/5). Valid where dh/dx << S0. */
export function kinematicDepth(x: number, slope: number, rainRate: number): number {
  return Math.pow((N_MANNING * rainRate * x) / Math.sqrt(slope), 3 / 5);
}

/**
 * How far above kinematic the diffusive solution sits at `x`, to first order.
 *
 * Uses the kinematic profile's own gradient, `dh/dx = 0.6 * h / x`, which is accurate wherever the
 * correction is small — precisely the regime where a first-order correction is meaningful.
 */
export function diffusiveCorrection(x: number, slope: number, rainRate: number): number {
  const h = kinematicDepth(x, slope, rainRate);
  const dhdx = (0.6 * h) / x;
  const driving = 1 - dhdx / slope;
  return driving > 0 ? Math.pow(driving, -3 / 10) : Number.NaN;
}
