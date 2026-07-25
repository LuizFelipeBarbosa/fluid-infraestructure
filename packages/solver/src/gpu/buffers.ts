/**
 * Every GPUBuffer the solver owns, sized and itemised.
 *
 * The budget is printed rather than assumed because the interesting number is not "does it fit on
 * my machine" but "does it fit inside the WebGPU defaults". A packed vec4<f32> state layout at
 * 4096^2 needs exactly 268,435,456 B = 256 MiB, which is simultaneously the default `maxBufferSize`
 * and twice the default `maxStorageBufferBindingSize` — it dies at precisely the grid size we are
 * aiming for. Separate r32float buffers keep each field at 64 MiB, which fits with room to spare.
 */

import { SOLVER_F32_FIELDS } from './device.ts';

/** Ledger channels, in fixed-point NANOMETRES of depth. See continuity.wgsl on the cast. */
export const LEDGER_CHANNELS = 16;

export interface GridSize {
  readonly nx: number;
  readonly ny: number;
}

/** Buffers that depend only on the terrain, and are therefore shared by every Solver on it. */
export interface StaticBuffers {
  readonly z: GPUBuffer;
  readonly dzx: GPUBuffer;
  readonly dzy: GPUBuffer;
  readonly params: GPUBuffer;
}

/** Buffers that carry simulation state. Two Solvers over one terrain is how compare mode works. */
export interface StateBuffers {
  /** [current, next]; the index flips every substep. See docs/adr/0007. */
  readonly h: readonly [GPUBuffer, GPUBuffer];
  readonly qx: readonly [GPUBuffer, GPUBuffer];
  readonly qy: readonly [GPUBuffer, GPUBuffer];
  readonly k: GPUBuffer;
  readonly ledger: GPUBuffer;
  /** dt / hMax / simTime, GPU-resident. Never round-tripped through the host. docs/adr/0011. */
  readonly clock: GPUBuffer;
  readonly partialSum: GPUBuffer;
  readonly partialMax: GPUBuffer;
}

export interface BufferBudget {
  readonly cells: number;
  readonly bytesPerField: number;
  readonly fields: number;
  readonly totalBytes: number;
  readonly largestBindingBytes: number;
}

/**
 * Computed on call, not at module scope.
 *
 * Under Node the WebGPU enums arrive from Dawn and are installed onto `globalThis` by the entry
 * point — but ESM hoists every import above the first statement, so any module-level reference to
 * `GPUBufferUsage` evaluates before they exist. Keeping this lazy makes the solver indifferent to
 * import order, which is worth more than the nanoseconds it costs.
 */
const storageUsage = (): GPUBufferUsageFlags =>
  GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;

export function budgetFor({ nx, ny }: GridSize): BufferBudget {
  const cells = nx * ny;
  const bytesPerField = cells * 4;
  return {
    cells,
    bytesPerField,
    fields: SOLVER_F32_FIELDS,
    totalBytes: bytesPerField * SOLVER_F32_FIELDS,
    largestBindingBytes: bytesPerField,
  };
}

export function createStaticBuffers(device: GPUDevice, grid: GridSize): StaticBuffers {
  const size = grid.nx * grid.ny * 4;
  const field = (label: string) => device.createBuffer({ label, size, usage: storageUsage() });
  return {
    z: field('static.z'),
    dzx: field('static.dzx'),
    dzy: field('static.dzy'),
    params: device.createBuffer({
      label: 'static.params',
      size: SIM_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }),
  };
}

export function createStateBuffers(device: GPUDevice, grid: GridSize): StateBuffers {
  const size = grid.nx * grid.ny * 4;
  const field = (label: string) => device.createBuffer({ label, size, usage: storageUsage() });
  const pair = (label: string) =>
    [field(`${label}[0]`), field(`${label}[1]`)] as const satisfies readonly [GPUBuffer, GPUBuffer];

  return {
    h: pair('state.h'),
    qx: pair('state.qx'),
    qy: pair('state.qy'),
    k: field('state.k'),
    ledger: device.createBuffer({
      label: 'state.ledger',
      size: LEDGER_CHANNELS * 4,
      usage: storageUsage(),
    }),
    clock: device.createBuffer({ label: 'state.clock', size: CLOCK_BYTES, usage: storageUsage() }),
    partialSum: device.createBuffer({
      label: 'state.partialSum',
      size: partialCount(grid) * 4,
      usage: storageUsage(),
    }),
    partialMax: device.createBuffer({
      label: 'state.partialMax',
      size: partialCount(grid) * 4,
      usage: storageUsage(),
    }),
  };
}

export function destroyStatic(b: StaticBuffers): void {
  b.z.destroy();
  b.dzx.destroy();
  b.dzy.destroy();
  b.params.destroy();
}

export function destroyState(b: StateBuffers): void {
  for (const buf of [
    ...b.h,
    ...b.qx,
    ...b.qy,
    b.k,
    b.ledger,
    b.clock,
    b.partialSum,
    b.partialMax,
  ])
    buf.destroy();
}

// --- SimParams ---------------------------------------------------------------------------------
//
// Must match the struct in common.wgsl exactly. WGSL uniform layout rounds the struct to a multiple
// of 16 bytes; the field order here is chosen so nothing straddles a boundary and no padding is
// needed between members.

export const SIM_PARAMS_BYTES = 64;

/** Open-boundary flags. Must match the EDGE_* constants in common.wgsl. */
export const EDGE = { WEST: 1, EAST: 2, NORTH: 4, SOUTH: 8 } as const;

export interface SimParams {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly dt: number;
  readonly theta: number;
  readonly nManning: number;
  readonly hDry: number;
  readonly froudeClamp: boolean;
  /** Uniform rainfall in m/s. The first Forcing; 0 for a dry run. */
  readonly rainRate?: number | undefined;
  /** Bitmask of EDGE.*. Only EAST and SOUTH are supported — see `assertSupportedEdges`. */
  readonly openEdges?: number | undefined;
  /** Roughness below `shallowDepth`. Defaults to `nManning`, i.e. no override. */
  readonly nShallow?: number | undefined;
  /** Depth below which `nShallow` applies. 0 disables the override; analytic cases use 0. */
  readonly shallowDepth?: number | undefined;

  /** Courant number. LISFLOOD-FP ships 0.7; 0.4-0.5 is the safer band and our default. */
  readonly alphaCfl?: number | undefined;
  /**
   * Cap on the depth that drives the CFL condition. Without it one deep cell — a canalised reach
   * crossing the tile — sets the timestep for a floodplain orders of magnitude shallower.
   */
  readonly maxDepthForDt?: number | undefined;
  /** Ceiling on dt, so a nearly dry domain cannot step over the water's arrival. */
  readonly dtMax?: number | undefined;
  /** Substeps between reductions. 0 = fixed timestep (analytic benchmarks); 16 is the default. */
  readonly dtIntervalSteps?: number | undefined;
}

/** Must match RED_WG * RED_ITEMS in common.wgsl. */
export const REDUCE_CELLS_PER_WORKGROUP = 256 * 64;

export function partialCount(grid: GridSize): number {
  return Math.max(1, Math.ceil((grid.nx * grid.ny) / REDUCE_CELLS_PER_WORKGROUP));
}

/** dt, hMax, simTime, reductions — must match `Clock` in common.wgsl. */
export const CLOCK_BYTES = 16;

/**
 * Faces are stored per cell as the EAST and SOUTH face of each (see common.wgsl), so the west face
 * of column 0 and the north face of row 0 have no storage at all. A wall needs none — the flux is
 * simply absent — but a transmissive outflow does, so those two edges cannot currently be opened.
 *
 * This throws rather than ignoring the flag. Silently dropping a requested open boundary would show
 * up as water mysteriously ponding against the domain edge, which is a genuinely hard thing to
 * diagnose from the output.
 */
export function assertSupportedEdges(openEdges: number): void {
  const unsupported = openEdges & (EDGE.WEST | EDGE.NORTH);
  if (unsupported !== 0) {
    const names = [
      unsupported & EDGE.WEST ? 'WEST' : '',
      unsupported & EDGE.NORTH ? 'NORTH' : '',
    ].filter(Boolean);
    throw new Error(
      `Open ${names.join(' and ')} boundary requested, but the per-cell face layout stores only ` +
        'east and south faces, so those edges have no face to carry the outflow. Orient the ' +
        'domain so it drains east/south, or extend the face buffers by one row and column.',
    );
  }
}

export function packSimParams(p: SimParams): ArrayBuffer {
  const openEdges = p.openEdges ?? 0;
  assertSupportedEdges(openEdges);

  const buffer = new ArrayBuffer(SIM_PARAMS_BYTES);
  const u32 = new Uint32Array(buffer);
  const f32 = new Float32Array(buffer);
  u32[0] = p.nx;
  u32[1] = p.ny;
  f32[2] = p.dx;
  f32[3] = p.dt;
  f32[4] = p.theta;
  f32[5] = p.nManning;
  f32[6] = p.hDry;
  u32[7] = p.froudeClamp ? 1 : 0;
  f32[8] = p.rainRate ?? 0;
  u32[9] = openEdges;
  f32[10] = p.nShallow ?? p.nManning;
  f32[11] = p.shallowDepth ?? 0;
  f32[12] = p.alphaCfl ?? 0.5;
  f32[13] = p.maxDepthForDt ?? 3.0;
  f32[14] = p.dtMax ?? 10.0;
  u32[15] = p.dtIntervalSteps ?? 0;
  return buffer;
}
