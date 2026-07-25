/**
 * Terrain, pipelines and layouts — everything that depends on the bundle but not on the storm.
 *
 * Split out from `Solver` so two simulations can share one terrain. That is what makes compare mode
 * ("this storm versus that storm on the same neighbourhood") a second `Solver` rather than a
 * second copy of the elevation model, and it is far cheaper to arrange now than to retrofit once
 * every pass has baked its bind groups into one object.
 */

import {
  createStaticBuffers,
  destroyStatic,
  packSimParams,
  type GridSize,
  type SimParams,
  type StaticBuffers,
} from './gpu/buffers.ts';
import {
  assertNoAbsoluteElevation,
  assertStorageBudget,
  createLayouts,
  type Layouts,
} from './gpu/layouts.ts';
import { loadShaders, shaderDigest, type ShaderSources } from './shaders/index.ts';

export interface Pipelines {
  readonly initFaces: GPUComputePipeline;
  readonly momentumX: GPUComputePipeline;
  readonly momentumY: GPUComputePipeline;
  readonly limiter: GPUComputePipeline;
  readonly continuity: GPUComputePipeline;
  readonly sources: GPUComputePipeline;
  readonly reduceCells: GPUComputePipeline;
  readonly reduceFinal: GPUComputePipeline;
}

export const WORKGROUP_SIZE = 8;

export class SolverStatics {
  readonly device: GPUDevice;
  readonly grid: GridSize;
  readonly buffers: StaticBuffers;
  readonly layouts: Layouts;
  readonly pipelines: Pipelines;
  readonly shaders: ShaderSources;
  /** The parameters these pipelines were built with. `dt` here is the INITIAL dt only. */
  readonly params: SimParams;
  /** Hash of the shader text that produced these pipelines; recorded with every benchmark. */
  readonly shaderDigest: string;
  private readonly initFacesGroup: GPUBindGroup;

  /**
   * Fields are declared and assigned rather than using TypeScript parameter properties — Node's
   * strip-only type stripping rejects those, and `bench/` runs this source directly with no build
   * step so that benchmarks exercise the shipping code rather than an artefact of it.
   */
  private constructor(parts: {
    device: GPUDevice;
    grid: GridSize;
    buffers: StaticBuffers;
    layouts: Layouts;
    pipelines: Pipelines;
    shaders: ShaderSources;
    params: SimParams;
    shaderDigest: string;
    initFacesGroup: GPUBindGroup;
  }) {
    this.device = parts.device;
    this.grid = parts.grid;
    this.buffers = parts.buffers;
    this.layouts = parts.layouts;
    this.pipelines = parts.pipelines;
    this.shaders = parts.shaders;
    this.params = parts.params;
    this.shaderDigest = parts.shaderDigest;
    this.initFacesGroup = parts.initFacesGroup;
  }

  /**
   * @param elevation Datum-relative metres, row-major, `nx*ny` long. NOT absolute elevation —
   *   the caller subtracts `grid.datumOffsetM` first. See docs/adr/0003.
   */
  static async create(
    device: GPUDevice,
    grid: GridSize,
    elevation: Float32Array,
    params: SimParams,
  ): Promise<SolverStatics> {
    if (elevation.length !== grid.nx * grid.ny) {
      throw new Error(
        `elevation has ${elevation.length} samples, expected ${grid.nx * grid.ny} for ` +
          `${grid.nx}x${grid.ny}`,
      );
    }
    // Cheap, and they turn two architectural rules into failures at construction rather than
    // conventions someone has to remember.
    assertNoAbsoluteElevation();
    assertStorageBudget();

    const shaders = await loadShaders();
    const layouts = createLayouts(device);
    const buffers = createStaticBuffers(device, grid);

    device.queue.writeBuffer(buffers.z, 0, elevation);
    device.queue.writeBuffer(buffers.params, 0, packSimParams(params));

    const pipeline = (
      label: string,
      layout: GPUBindGroupLayout,
      code: string,
      entryPoint: string,
    ): GPUComputePipeline =>
      device.createComputePipeline({
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label, code }), entryPoint },
      });

    const pipelines: Pipelines = {
      initFaces: pipeline('initFaces', layouts.initFaces, shaders.init_faces, 'initFaces'),
      // Same module, same layout, two entry points — dispatched with different bind groups.
      momentumX: pipeline('momentumX', layouts.momentum, shaders.momentum, 'momentumX'),
      momentumY: pipeline('momentumY', layouts.momentum, shaders.momentum, 'momentumY'),
      limiter: pipeline('limiter', layouts.limiter, shaders.limiter, 'limiterK'),
      continuity: pipeline('continuity', layouts.continuity, shaders.continuity, 'continuity'),
      sources: pipeline('sources', layouts.sources, shaders.sources, 'sources'),
      reduceCells: pipeline('reduceCells', layouts.reduceCells, shaders.reduce_cells, 'reduceCells'),
      reduceFinal: pipeline('reduceFinal', layouts.reduceFinal, shaders.reduce_final, 'reduceFinal'),
    };

    const initFacesGroup = device.createBindGroup({
      label: 'initFaces',
      layout: layouts.initFaces,
      entries: [
        { binding: 0, resource: { buffer: buffers.z } },
        { binding: 1, resource: { buffer: buffers.dzx } },
        { binding: 2, resource: { buffer: buffers.dzy } },
        { binding: 3, resource: { buffer: buffers.params } },
      ],
    });

    const statics = new SolverStatics({
      device,
      grid,
      buffers,
      layouts,
      pipelines,
      shaders,
      params,
      shaderDigest: shaderDigest(shaders),
      initFacesGroup,
    });
    statics.computeFaceDeltas();
    return statics;
  }

  /** Runs once. After this, `z` is never read again by anything. */
  private computeFaceDeltas(): void {
    const encoder = this.device.createCommandEncoder({ label: 'initFaces' });
    const pass = encoder.beginComputePass({ label: 'initFaces' });
    pass.setPipeline(this.pipelines.initFaces);
    pass.setBindGroup(0, this.initFacesGroup);
    pass.dispatchWorkgroups(this.workgroupsX, this.workgroupsY);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  get workgroupsX(): number {
    return Math.ceil(this.grid.nx / WORKGROUP_SIZE);
  }
  get workgroupsY(): number {
    return Math.ceil(this.grid.ny / WORKGROUP_SIZE);
  }

  destroy(): void {
    destroyStatic(this.buffers);
  }
}
