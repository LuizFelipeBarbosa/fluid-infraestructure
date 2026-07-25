/**
 * One simulation over a shared terrain.
 *
 * Owns the mutable state (h, qx, qy, the limiter scratch and the ledger) and the bind groups for
 * both ping-pong parities. Two Solvers against one `SolverStatics` is compare mode.
 *
 * Pass order per substep:
 *   momentumX -> momentumY -> limiter -> continuity -> sources
 *
 * `reduce_hmax` (the GPU-resident adaptive timestep) slots in after sources; the ordering above is
 * otherwise final.
 */

import {
  createStateBuffers,
  destroyState,
  partialCount,
  CLOCK_BYTES,
  LEDGER_CHANNELS,
  type GridSize,
  type SimParams,
  type StateBuffers,
} from './gpu/buffers.ts';
import { SolverStatics } from './SolverStatics.ts';

/** Bind groups for one ping-pong parity. Built twice at construction, never inside the step loop. */
interface Parity {
  readonly momentumX: GPUBindGroup;
  readonly momentumY: GPUBindGroup;
  readonly limiter: GPUBindGroup;
  readonly continuity: GPUBindGroup;
  readonly sources: GPUBindGroup;
  /** The reduction reads whichever h generation the substep just wrote. */
  readonly reduceCells: GPUBindGroup;
}

export class Solver {
  private parityIndex = 0;
  private readonly parities: readonly [Parity, Parity];
  private stepsRun = 0;

  readonly statics: SolverStatics;
  readonly buffers: StateBuffers;

  private readonly aliasQ: boolean;
  private readonly reduceFinalGroup: GPUBindGroup;

  /**
   * Fields are declared and assigned rather than using TypeScript parameter properties: Node's
   * strip-only type stripping, which is how `bench/` runs the shipping source with no build step,
   * rejects them outright. Same reason there are no enums or namespaces anywhere in this package.
   *
   * @param initialDepth Depth in metres, row-major. Not water-surface elevation — depth.
   * @param options.unsafeAliasQForRaceControl Bind `qIn` and `qOut` to the SAME buffer, restoring
   *   the read-write race that docs/adr/0007 exists to prevent. It is here for exactly one caller:
   *   the negative control in `bench/cases/tier0/determinism.ts`, which has to demonstrate that the
   *   determinism gate can actually fail. A gate nobody has seen fail is a hope, not a measurement.
   *   Never set this in a simulation whose output anyone will look at.
   */
  constructor(
    statics: SolverStatics,
    initialDepth: Float32Array,
    options: { unsafeAliasQForRaceControl?: boolean } = {},
  ) {
    this.statics = statics;
    this.aliasQ = options.unsafeAliasQForRaceControl ?? false;
    const { device, grid } = statics;
    if (initialDepth.length !== grid.nx * grid.ny) {
      throw new Error(
        `initialDepth has ${initialDepth.length} samples, expected ${grid.nx * grid.ny}`,
      );
    }

    this.buffers = createStateBuffers(device, grid);
    device.queue.writeBuffer(this.buffers.h[0], 0, initialDepth);

    // Seed the clock. From here the GPU owns dt: `params.dt` is only ever the initial value, and
    // when dtIntervalSteps is 0 it is also the permanent one.
    const clock = new Float32Array(4);
    clock[0] = statics.params.dt;
    device.queue.writeBuffer(this.buffers.clock, 0, clock);

    this.parities = [this.buildParity(0), this.buildParity(1)] as const;
    this.reduceFinalGroup = statics.device.createBindGroup({
      label: 'reduceFinal',
      layout: statics.layouts.reduceFinal,
      entries: [
        { binding: 0, resource: { buffer: this.buffers.partialSum } },
        { binding: 1, resource: { buffer: this.buffers.partialMax } },
        { binding: 2, resource: { buffer: this.buffers.clock } },
        { binding: 3, resource: { buffer: statics.buffers.params } },
      ],
    });
  }

  private buildParity(parity: 0 | 1): Parity {
    const { device, layouts, buffers: statics } = this.statics;
    const { h, qx, qy, k, ledger, clock, partialSum, partialMax } = this.buffers;
    const cur = parity;
    const next = (1 - parity) as 0 | 1;
    const b = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({
      binding,
      resource: { buffer },
    });
    // Where momentum reads q and where it writes it. Normally opposite parities, flipping each
    // substep. The race control pins BOTH to buffer 0 — not merely `qDst = cur`, which would make
    // the parity flip alternate between two independent q fields and model something that is not
    // an in-place update at all.
    const qSrc = this.aliasQ ? 0 : cur;
    const qDst = this.aliasQ ? 0 : next;

    return {
      // Momentum reads the current q and writes the other one — never in place. docs/adr/0007.
      momentumX: device.createBindGroup({
        label: `momentumX[${parity}]`,
        layout: layouts.momentum,
        entries: [
          b(0, h[cur]),
          b(1, qx[qSrc]),
          b(2, qx[qDst]),
          b(3, statics.dzx),
          b(4, clock),
          b(5, statics.params),
        ],
      }),
      momentumY: device.createBindGroup({
        label: `momentumY[${parity}]`,
        layout: layouts.momentum,
        entries: [
          b(0, h[cur]),
          b(1, qy[qSrc]),
          b(2, qy[qDst]),
          b(3, statics.dzy),
          b(4, clock),
          b(5, statics.params),
        ],
      }),
      // The limiter and continuity both consume the freshly written q, i.e. the `next` parity.
      limiter: device.createBindGroup({
        label: `limiter[${parity}]`,
        layout: layouts.limiter,
        entries: [
          b(0, h[cur]),
          b(1, qx[qDst]),
          b(2, qy[qDst]),
          b(3, k),
          b(4, clock),
          b(5, statics.params),
        ],
      }),
      continuity: device.createBindGroup({
        label: `continuity[${parity}]`,
        layout: layouts.continuity,
        entries: [
          b(0, h[cur]),
          b(1, h[next]),
          b(2, qx[qDst]),
          b(3, qy[qDst]),
          b(4, k),
          b(5, ledger),
          b(6, clock),
          b(7, statics.params),
        ],
      }),
      // Applied to the depth continuity just wrote, i.e. the `next` parity.
      sources: device.createBindGroup({
        label: `sources[${parity}]`,
        layout: layouts.sources,
        entries: [b(0, h[next]), b(1, ledger), b(2, clock), b(3, statics.params)],
      }),
      reduceCells: device.createBindGroup({
        label: `reduceCells[${parity}]`,
        layout: layouts.reduceCells,
        entries: [b(0, h[next]), b(1, partialSum), b(2, partialMax), b(3, statics.params)],
      }),
    };
  }

  /**
   * Encode `count` substeps into one command buffer.
   *
   * Batching matters: at the grid sizes we care about a substep is a fraction of a millisecond, so
   * per-step submission makes the whole thing dispatch-latency-bound rather than compute-bound.
   */
  step(count = 1): void {
    const { device, pipelines, workgroupsX, workgroupsY, params } = this.statics;
    const encoder = device.createCommandEncoder({ label: `step x${count}` });
    const interval = params.dtIntervalSteps ?? 0;
    const partials = partialCount(this.statics.grid);

    for (let n = 0; n < count; n++) {
      const p = this.parities[this.parityIndex]!;
      const pass = encoder.beginComputePass({ label: `substep ${this.stepsRun + n}` });

      pass.setPipeline(pipelines.momentumX);
      pass.setBindGroup(0, p.momentumX);
      pass.dispatchWorkgroups(workgroupsX, workgroupsY);

      pass.setPipeline(pipelines.momentumY);
      pass.setBindGroup(0, p.momentumY);
      pass.dispatchWorkgroups(workgroupsX, workgroupsY);

      pass.setPipeline(pipelines.limiter);
      pass.setBindGroup(0, p.limiter);
      pass.dispatchWorkgroups(workgroupsX, workgroupsY);

      pass.setPipeline(pipelines.continuity);
      pass.setBindGroup(0, p.continuity);
      pass.dispatchWorkgroups(workgroupsX, workgroupsY);

      // Sources last: rain lands on the depth the flux update just produced, so a cell that both
      // drains and receives in one substep does so in the physically sensible order.
      pass.setPipeline(pipelines.sources);
      pass.setBindGroup(0, p.sources);
      pass.dispatchWorkgroups(workgroupsX, workgroupsY);

      const globalStepAfter = this.stepsRun + n + 1;

      // Recompute dt on a FIXED global step schedule, not per submit. Batching 1000 steps or
      // stepping 1000 times must land the reduction on exactly the same substeps, or two runs of
      // the same scenario diverge and replay, compare mode and shared links all stop meaning
      // anything. This is the whole reason dt lives on the GPU. docs/adr/0011.
      if (interval > 0 && globalStepAfter % interval === 0) {
        pass.setPipeline(pipelines.reduceCells);
        pass.setBindGroup(0, p.reduceCells);
        pass.dispatchWorkgroups(partials);

        pass.setPipeline(pipelines.reduceFinal);
        pass.setBindGroup(0, this.reduceFinalGroup);
        pass.dispatchWorkgroups(1);
      }

      pass.end();
      this.parityIndex = 1 - this.parityIndex;
    }

    device.queue.submit([encoder.finish()]);
    this.stepsRun += count;
  }

  /** The buffer holding the current generation of each field. */
  get current(): { h: GPUBuffer; qx: GPUBuffer; qy: GPUBuffer } {
    const i = this.parityIndex;
    // Under the race control q lives in a single buffer, so the parity index does not address it.
    const q = this.aliasQ ? 0 : i;
    return { h: this.buffers.h[i]!, qx: this.buffers.qx[q]!, qy: this.buffers.qy[q]! };
  }

  get steps(): number {
    return this.stepsRun;
  }

  get grid(): GridSize {
    return this.statics.grid;
  }

  /**
   * Copy a field back to the CPU.
   *
   * Only benchmarks and the ~1 Hz mass ledger do this. The render path samples the same buffers on
   * the GPU with no readback at all, and `just check-no-readback` will assert that once the viewer
   * exists.
   */
  async read(buffer: GPUBuffer): Promise<Float32Array> {
    const { device } = this.statics;
    const size = this.grid.nx * this.grid.ny * 4;
    const staging = device.createBuffer({
      label: 'readback',
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder({ label: 'readback' });
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const copy = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return copy;
  }

  /**
   * Total water volume on the ground, and the deepest cell, measured by the same GPU reduction the
   * timestep uses.
   *
   * The partial sums come back in f32 and are combined here in f64. That split is deliberate: the
   * GPU is good at touching 16.8M cells once, and terrible at accumulating them without drift, so
   * it produces a few hundred pairwise-summed partials and the host finishes the job at a precision
   * f32 cannot reach. Naive f32 accumulation across the whole grid drifts ~1e-3 relative — three
   * orders worse than the residual the ledger exists to detect.
   *
   * This is a readback, so it belongs at ~1 Hz on a HUD or at the end of a benchmark, never in the
   * frame loop.
   */
  async measure(): Promise<{ volume: number; depthSum: number; hMax: number }> {
    const { device, pipelines, grid, params } = this.statics;
    const partials = partialCount(grid);

    const encoder = device.createCommandEncoder({ label: 'ledger.measure' });
    const pass = encoder.beginComputePass({ label: 'ledger.measure' });
    pass.setPipeline(pipelines.reduceCells);
    // Each parity's reduceCells binds h[1 - parity], so the group that reads the CURRENT
    // generation is the opposite parity's.
    pass.setBindGroup(0, this.parities[1 - this.parityIndex]!.reduceCells);
    pass.dispatchWorkgroups(partials);
    pass.end();

    const bytes = partials * 4;
    const stagingSum = device.createBuffer({
      label: 'ledger.sum',
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const stagingMax = device.createBuffer({
      label: 'ledger.max',
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    encoder.copyBufferToBuffer(this.buffers.partialSum, 0, stagingSum, 0, bytes);
    encoder.copyBufferToBuffer(this.buffers.partialMax, 0, stagingMax, 0, bytes);
    device.queue.submit([encoder.finish()]);

    await Promise.all([stagingSum.mapAsync(GPUMapMode.READ), stagingMax.mapAsync(GPUMapMode.READ)]);
    const sums = new Float32Array(stagingSum.getMappedRange().slice(0));
    const maxes = new Float32Array(stagingMax.getMappedRange().slice(0));
    stagingSum.unmap();
    stagingMax.unmap();
    stagingSum.destroy();
    stagingMax.destroy();

    let depthSum = 0;
    let compensation = 0;
    let hMax = 0;
    for (let i = 0; i < partials; i++) {
      const y = sums[i]! - compensation;
      const t = depthSum + y;
      compensation = t - depthSum - y;
      depthSum = t;
      if (maxes[i]! > hMax) hMax = maxes[i]!;
    }

    const cellArea = params.dx * params.dx;
    return { volume: depthSum * cellArea, depthSum, hMax };
  }

  /** dt, hMax, simTime and the reduction count, as the GPU last wrote them. */
  async readClock(): Promise<{ dt: number; hMax: number; simTime: number; reductions: number }> {
    const { device } = this.statics;
    const staging = device.createBuffer({
      label: 'clock.readback',
      size: CLOCK_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder({ label: 'clock.readback' });
    encoder.copyBufferToBuffer(this.buffers.clock, 0, staging, 0, CLOCK_BYTES);
    device.queue.submit([encoder.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const v = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return { dt: v[0]!, hMax: v[1]!, simTime: v[2]!, reductions: v[3]! };
  }

  /** Ledger channels, in micrometres of depth. Channel 0 is clamp gain — water created by a clamp. */
  async readLedger(): Promise<Uint32Array> {
    const { device } = this.statics;
    const size = LEDGER_CHANNELS * 4;
    const staging = device.createBuffer({
      label: 'ledger.readback',
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder({ label: 'ledger.readback' });
    encoder.copyBufferToBuffer(this.buffers.ledger, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const copy = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return copy;
  }

  destroy(): void {
    destroyState(this.buffers);
  }
}
