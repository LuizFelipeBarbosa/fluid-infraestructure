/**
 * Snapshot export: periodic depth + flow fields from a bundle run, packaged for a precomputed
 * viewer, plus the run's headline answer — where the water accumulates.
 *
 * This is the "precomputed depth fields + a scrubber" mechanism research-digest.md names as the
 * no-WebGPU fallback — used here to put pixels on screen before the M1a live viewer exists. It is
 * a DISPLAY artefact, not a data product: fields are downsampled and quantised for size, and the
 * honest numbers (band fractions, accumulation peaks) are computed BEFORE the lossy encoding.
 *
 * Display encoding, stated where it is done rather than tribal:
 *   - terrain: mean-pooled, u16 over the tile's min..max range;
 *   - depth:   MAX-pooled (a one-cell channel must not be diluted invisible), u8 at 1 cm steps
 *              capped at 2.55 m — fine for an ankle/knee/waist legend, useless for anything else;
 *   - flow:    velocity v = q/h averaged over wet cells, pooled a further 2x, i8 pairs at
 *              0.025 m/s steps capped ±3.175 m/s. Direction is the signal; magnitude is a tint.
 */

import type { Csb0Manifest } from '../../packages/bundle/src/reader.ts';

interface Frame {
  /** Simulation time, seconds. */
  readonly t: number;
  /** Fraction of full-res cells at or above each band threshold, same order as `bands` in meta. */
  readonly bands: readonly number[];
  /** Base64 u8 depth, row-major on the display grid. */
  readonly h: string;
  /** Base64 interleaved i8 (vx, vy) on the flow grid; +x east, +y south, 1 unit = 0.025 m/s. */
  readonly v: string;
}

/** Where water collects: a pond, ranked by capped water volume rather than by single-cell depth —
 * a broad knee-deep floodplain matters more than one deep canyon pixel, and depths beyond the
 * trustworthy cap must not decide a ranking. */
export interface AccumulationPoint {
  readonly rank: number;
  /** Display-world metres (x east of the west edge, z south of the north edge). */
  readonly x: number;
  readonly z: number;
  readonly peakM: number;
  /** Hectares at or above knee depth (0.4 m) within the pond radius, at the pond's peak. */
  readonly areaHa: number;
  /** When the peak was reached, seconds; the last frame means "still rising when the run ended". */
  readonly tPeakS: number;
  readonly stillRising: boolean;
  readonly near: { readonly name: string; readonly km: number } | null;
}

export const BAND_THRESHOLDS_M = [0.1, 0.4, 1.0] as const;

const DEPTH_STEP_M = 0.01;
const DEPTH_MAX_M = 2.55;
const FLOW_STEP_MPS = 0.025;
const FLOW_MAX_MPS = 127 * FLOW_STEP_MPS;
/** Below this a cell is film, not flow; q/h there is numerical noise amplified. */
const FLOW_MIN_DEPTH_M = 0.05;

/** Accumulation detection: only peaks at least knee-ish deep… */
const ACC_MIN_PEAK_M = 0.35;
/** …at least this far apart (one point per pond, not one per cell)… */
const ACC_RADIUS_M = 600;
/** …and clear of the boundary, where the closed walls stack water artificially. */
const ACC_MARGIN_M = 1000;
const ACC_MAX_POINTS = 15;

/** A labelled point on the map, already in the bundle's projected CRS (tools/pois/*.json). */
export interface Poi {
  readonly name: string;
  readonly e: number;
  readonly n: number;
}

export class SnapshotExporter {
  private readonly frames: Frame[] = [];
  private readonly manifest: Csb0Manifest;
  private readonly rainMmPerHour: number;
  /** Pooling factor keeping the display grid near 1024² whatever the simulation grid is. */
  private readonly pool: number;
  /** POIs in display-world metres, pre-filtered to the domain. */
  private readonly placedPois: readonly { name: string; x: number; z: number }[];
  /** Running peak depth and its time, on the display grid — the accumulation evidence. */
  private readonly hMaxDisp: Float32Array;
  private readonly tPeakDisp: Float32Array;
  private lastCaptureT = 0;
  private cachedAccumulation: AccumulationPoint[] | undefined;

  constructor(manifest: Csb0Manifest, rainMmPerHour: number, pois: readonly Poi[] = []) {
    this.manifest = manifest;
    this.rainMmPerHour = rainMmPerHour;
    this.pool = Math.max(1, Math.ceil(Math.max(manifest.grid.nx, manifest.grid.ny) / 1024));

    const [dw, dh] = this.displayShape();
    this.hMaxDisp = new Float32Array(dw * dh);
    this.tPeakDisp = new Float32Array(dw * dh);

    const { grid } = manifest;
    const westEdge = grid.originX - grid.dx / 2;
    const northEdge = grid.originY + grid.dx / 2;
    this.placedPois = pois
      .map((p) => ({ name: p.name, x: p.e - westEdge, z: northEdge - p.n }))
      .filter((p) => p.x >= 0 && p.x <= dw * grid.dx * this.pool && p.z >= 0 && p.z <= dh * grid.dx * this.pool);
  }

  /** qx/qy are the solver's unit-width discharge fields; omit them for an all-dry frame. */
  capture(t: number, h: Float32Array, qx?: Float32Array, qy?: Float32Array): void {
    const { nx } = this.manifest.grid;
    const pool = this.pool;
    this.lastCaptureT = t;
    this.cachedAccumulation = undefined;
    const bands = BAND_THRESHOLDS_M.map((threshold) => {
      let count = 0;
      for (let i = 0; i < h.length; i++) if (h[i]! >= threshold) count++;
      return count / h.length;
    });

    const [dw, dh] = this.displayShape();
    const pooled = new Uint8Array(dw * dh);
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        let deepest = 0;
        for (let sy = 0; sy < pool; sy++) {
          for (let sx = 0; sx < pool; sx++) {
            deepest = Math.max(deepest, h[(y * pool + sy) * nx + (x * pool + sx)]!);
          }
        }
        const d = y * dw + x;
        if (deepest > this.hMaxDisp[d]!) {
          this.hMaxDisp[d] = deepest;
          this.tPeakDisp[d] = t;
        }
        pooled[d] = Math.round(Math.min(deepest, DEPTH_MAX_M) / DEPTH_STEP_M);
      }
    }
    this.frames.push({ t, bands, h: toBase64(pooled), v: toBase64(this.flowField(h, qx, qy)) });
  }

  private flowField(h: Float32Array, qx?: Float32Array, qy?: Float32Array): Uint8Array {
    const { nx } = this.manifest.grid;
    const pool = this.pool * 2;
    const [fw, fh] = this.flowShape();
    const v = new Int8Array(fw * fh * 2);
    if (!qx || !qy) return new Uint8Array(v.buffer);

    for (let y = 0; y < fh; y++) {
      for (let x = 0; x < fw; x++) {
        let sumX = 0;
        let sumY = 0;
        let wet = 0;
        for (let sy = 0; sy < pool; sy++) {
          for (let sx = 0; sx < pool; sx++) {
            const i = (y * pool + sy) * nx + (x * pool + sx);
            const depth = h[i]!;
            if (depth < FLOW_MIN_DEPTH_M) continue;
            sumX += qx[i]! / depth;
            sumY += qy[i]! / depth;
            wet++;
          }
        }
        if (wet === 0) continue;
        const f = (y * fw + x) * 2;
        v[f] = Math.round(clamp(sumX / wet, -FLOW_MAX_MPS, FLOW_MAX_MPS) / FLOW_STEP_MPS);
        v[f + 1] = Math.round(clamp(sumY / wet, -FLOW_MAX_MPS, FLOW_MAX_MPS) / FLOW_STEP_MPS);
      }
    }
    return new Uint8Array(v.buffer);
  }

  /**
   * The run's answer: ponds, scored by CAPPED water volume in a neighbourhood (summed-area table,
   * so the whole grid scores in one pass), greedily suppressed within ACC_RADIUS_M so one pond
   * yields one point, boundary margin excluded because the closed walls stack water there. The
   * cap keeps untrustworthy >2.55 m depths from deciding the ranking, and volume-not-depth keeps
   * a broad urban floodplain ahead of a single deep canyon pixel.
   */
  accumulation(): AccumulationPoint[] {
    if (this.cachedAccumulation) return this.cachedAccumulation;
    const [dw, dh] = this.displayShape();
    const dxDisp = this.manifest.grid.dx * this.pool;
    const margin = Math.ceil(ACC_MARGIN_M / dxDisp);
    const radiusCells = Math.max(1, Math.round(ACC_RADIUS_M / dxDisp));
    const radiusCells2 = radiusCells ** 2;

    // Summed-area tables over capped peak depth (the score) and knee-or-deeper cells (the area).
    const satDepth = new Float64Array((dw + 1) * (dh + 1));
    const satKnee = new Float64Array((dw + 1) * (dh + 1));
    for (let y = 0; y < dh; y++) {
      let rowDepth = 0;
      let rowKnee = 0;
      for (let x = 0; x < dw; x++) {
        const hMax = this.hMaxDisp[y * dw + x]!;
        rowDepth += Math.min(hMax, DEPTH_MAX_M);
        rowKnee += hMax >= 0.4 ? 1 : 0;
        satDepth[(y + 1) * (dw + 1) + (x + 1)] = satDepth[y * (dw + 1) + (x + 1)]! + rowDepth;
        satKnee[(y + 1) * (dw + 1) + (x + 1)] = satKnee[y * (dw + 1) + (x + 1)]! + rowKnee;
      }
    }
    const boxSum = (sat: Float64Array, x: number, y: number): number => {
      const x0 = Math.max(0, x - radiusCells);
      const y0 = Math.max(0, y - radiusCells);
      const x1 = Math.min(dw, x + radiusCells + 1);
      const y1 = Math.min(dh, y + radiusCells + 1);
      return (
        sat[y1 * (dw + 1) + x1]! - sat[y0 * (dw + 1) + x1]! -
        sat[y1 * (dw + 1) + x0]! + sat[y0 * (dw + 1) + x0]!
      );
    };

    const candidates: { i: number; score: number }[] = [];
    for (let y = margin; y < dh - margin; y++) {
      for (let x = margin; x < dw - margin; x++) {
        if (this.hMaxDisp[y * dw + x]! < ACC_MIN_PEAK_M) continue;
        candidates.push({ i: y * dw + x, score: boxSum(satDepth, x, y) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);

    const kept: { x: number; y: number; i: number }[] = [];
    for (const { i } of candidates) {
      if (kept.length >= ACC_MAX_POINTS) break;
      const x = i % dw;
      const y = Math.floor(i / dw);
      if (kept.some((k) => (k.x - x) ** 2 + (k.y - y) ** 2 < radiusCells2)) continue;
      kept.push({ x, y, i });
    }

    const cellHa = (dxDisp * dxDisp) / 10_000;
    this.cachedAccumulation = kept.map((k, rank) => {
      const wx = (k.x + 0.5) * dxDisp;
      const wz = (k.y + 0.5) * dxDisp;
      let near: AccumulationPoint['near'] = null;
      for (const p of this.placedPois) {
        const km = Math.hypot(p.x - wx, p.z - wz) / 1000;
        if (!near || km < near.km) near = { name: p.name, km: Math.round(km * 10) / 10 };
      }
      const tPeakS = this.tPeakDisp[k.i]!;
      return {
        rank: rank + 1,
        x: wx,
        z: wz,
        peakM: Math.round(this.hMaxDisp[k.i]! * 100) / 100,
        areaHa: Math.round(boxSum(satKnee, k.x, k.y) * cellHa),
        tPeakS,
        stillRising: tPeakS >= this.lastCaptureT,
        near,
      };
    });
    return this.cachedAccumulation;
  }

  private displayShape(): [number, number] {
    const { nx, ny } = this.manifest.grid;
    return [Math.floor(nx / this.pool), Math.floor(ny / this.pool)];
  }

  private flowShape(): [number, number] {
    const { nx, ny } = this.manifest.grid;
    return [Math.floor(nx / (this.pool * 2)), Math.floor(ny / (this.pool * 2))];
  }

  async write(path: string, z: Float32Array, extras: Record<string, unknown>): Promise<void> {
    const { grid, quality, capabilities, attribution, disclaimer } = this.manifest;
    const pool = this.pool;
    const [dw, dh] = this.displayShape();
    const [fw, fh] = this.flowShape();

    let zMin = Infinity;
    let zMax = -Infinity;
    for (let i = 0; i < z.length; i++) {
      if (z[i]! < zMin) zMin = z[i]!;
      if (z[i]! > zMax) zMax = z[i]!;
    }
    const terrain = new Uint16Array(dw * dh);
    const scale = zMax > zMin ? 65535 / (zMax - zMin) : 0;
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        let sum = 0;
        for (let sy = 0; sy < pool; sy++) {
          for (let sx = 0; sx < pool; sx++) sum += z[(y * pool + sy) * grid.nx + (x * pool + sx)]!;
        }
        terrain[y * dw + x] = Math.round((sum / (pool * pool) - zMin) * scale);
      }
    }

    const payload = {
      version: 2,
      meta: {
        bundle: this.manifest.bundleId,
        source: quality.demSource,
        demType: quality.demType,
        fidelityTier: capabilities.fidelityTier,
        epsg: grid.crs.epsg,
        originX: grid.originX,
        originY: grid.originY,
        dxSimM: grid.dx,
        westEdgeM: grid.originX - grid.dx / 2,
        northEdgeM: grid.originY + grid.dx / 2,
        datumOffsetM: grid.datumOffsetM,
        elevationMinM: grid.datumOffsetM + zMin,
        elevationMaxM: grid.datumOffsetM + zMax,
        rainMmPerHour: this.rainMmPerHour,
        bands: BAND_THRESHOLDS_M,
        depthStepM: DEPTH_STEP_M,
        depthMaxM: DEPTH_MAX_M,
        warnings: quality.warnings ?? [],
        attribution,
        disclaimer,
        ...extras,
      },
      terrain: { w: dw, h: dh, dxM: grid.dx * pool, zMinM: zMin, zMaxM: zMax, data: toBase64(new Uint8Array(terrain.buffer)) },
      flow: { w: fw, h: fh, dxM: grid.dx * pool * 2, stepMps: FLOW_STEP_MPS, minDepthM: FLOW_MIN_DEPTH_M },
      pois: this.placedPois,
      accumulation: this.accumulation(),
      frames: this.frames,
    };

    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, JSON.stringify(payload));
    console.log(
      `  exported ${this.frames.length} frames (${dw}x${dh} depth, ${fw}x${fh} flow) ` +
        `and ${payload.accumulation.length} accumulation points to ${path}`,
    );
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
