/**
 * Synthetic terrain for the Tier 0 invariants.
 *
 * WHY THE ELEVATIONS ARE QUANTISED — this is the whole point of the lake-at-rest gate, so it is
 * worth being precise rather than hand-waving.
 *
 * The well-balancedness condition the solver must satisfy is that for a flat water surface,
 *
 *   surfaceDelta = (hB - hA) - dz  ==  0   exactly,   where dz = zA - zB
 *
 * Substituting h = W - z gives ((W - zB) - (W - zA)) - (zA - zB), which is zero in real arithmetic
 * for any terrain. In fp32 it is zero only if `W - z` is computed without rounding. Sterbenz's
 * lemma guarantees a subtraction is exact when the operands are within a factor of two, which does
 * NOT cover a 40 m water surface over a 0.5 m bed — so exactness has to come from the operands
 * being representable rather than from their ratio.
 *
 * Quantising elevations to 2^-16 m (0.015 mm) over a range under 64 m means every z, every W, and
 * every difference between them fits inside fp32's 24-bit mantissa. The arithmetic is then exact by
 * construction, and any motion the solver produces is the SCHEME's fault, which is exactly what we
 * want the gate to measure.
 *
 * The same construction at an 800 m absolute datum is NOT exact: at that magnitude fp32's ULP is
 * 2^-14 m, four times coarser than the quantum, so `W - z` rounds. That is not a contrived
 * difference — it is precisely what happens if a bundle ships absolute elevations and the loader
 * derives depth from them. `absoluteDatumDepths` below reproduces it, and the negative control
 * asserts it genuinely breaks. See docs/adr/0003.
 */

/** 2^-16 m = 0.0153 mm. Far finer than any real DEM's vertical accuracy. */
export const QUANTUM = 2 ** -16;

/** A representative São Paulo tile elevation, used only to build the negative control. */
export const DATUM_M = 800;

const quantise = (v: number): number => Math.fround(Math.round(v / QUANTUM) * QUANTUM);

export interface Terrain {
  readonly nx: number;
  readonly ny: number;
  /** Datum-relative metres, row-major, quantised. Range is roughly [0, 60). */
  readonly z: Float32Array;
  /** A flat water-surface elevation, datum-relative, that leaves part of the domain dry. */
  readonly surface: number;
}

/**
 * A 1% regional slope, two scales of sinusoidal bumps, and a closed bowl.
 *
 * The bowl matters: it is a depression with no outlet, which is the feature a pluvial simulator
 * exists to find and the feature that DEM conditioning would destroy if we ever filled sinks before
 * simulating. Having one in the very first test keeps that honest.
 */
export function buildTerrain(nx: number, ny: number): Terrain {
  const z = new Float32Array(nx * ny);

  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const bowlRadius = Math.min(nx, ny) * 0.18;

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const slope = 0.01 * i; // 1% grade eastward, in metres per cell
      const bumps =
        1.5 * Math.sin((i / nx) * Math.PI * 6) * Math.cos((j / ny) * Math.PI * 4) +
        0.4 * Math.sin((i / nx) * Math.PI * 23) * Math.sin((j / ny) * Math.PI * 19);

      const r = Math.hypot(i - cx, j - cy) / bowlRadius;
      const bowl = r < 1 ? -4 * (1 - r * r) : 0;

      z[j * nx + i] = quantise(20 + slope + bumps + bowl);
    }
  }
  return { nx, ny, z, surface: quantise(24) };
}

/**
 * Depths for a flat water surface, computed the way the solver requires: from datum-relative
 * elevations. Exact in fp32 for quantised terrain, so `surfaceDelta` is identically zero.
 */
export function lakeDepths(t: Terrain): Float32Array {
  const h = new Float32Array(t.z.length);
  for (let n = 0; n < t.z.length; n++) {
    h[n] = Math.max(0, Math.fround(t.surface - t.z[n]!));
  }
  return h;
}

/**
 * The negative control: identical water surface, depths derived from ABSOLUTE elevations.
 *
 * Every subtraction here rounds to the ULP at 800 m, so the resulting depth field no longer
 * satisfies `(hB - hA) == dz` exactly. The terrain handed to the solver is unchanged — only the way
 * the depths were computed differs, which is exactly the mistake this models.
 */
export function absoluteDatumDepths(t: Terrain): Float32Array {
  const h = new Float32Array(t.z.length);
  const surfaceAbs = Math.fround(t.surface + DATUM_M);
  for (let n = 0; n < t.z.length; n++) {
    const zAbs = Math.fround(t.z[n]! + DATUM_M);
    h[n] = Math.max(0, Math.fround(surfaceAbs - zAbs));
  }
  return h;
}

/** Largest absolute value in a field. The lake-at-rest gate compares this against exactly 0. */
export function maxAbs(field: Float32Array): number {
  let m = 0;
  for (let n = 0; n < field.length; n++) {
    const v = Math.abs(field[n]!);
    if (v > m) m = v;
  }
  return m;
}

/** Kahan-compensated sum, so the reference total is not itself a source of fp32 drift. */
export function sum(field: Float32Array): number {
  let total = 0;
  let compensation = 0;
  for (let n = 0; n < field.length; n++) {
    const y = field[n]! - compensation;
    const t = total + y;
    compensation = t - total - y;
    total = t;
  }
  return total;
}

export function countNonZero(field: Float32Array): number {
  let n = 0;
  for (let i = 0; i < field.length; i++) if (field[i] !== 0) n++;
  return n;
}
