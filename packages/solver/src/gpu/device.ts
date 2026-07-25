/**
 * Device acquisition. This is ADR-0004: we create the GPUDevice, three.js is handed it.
 *
 * three.js's WebGPUBackend, when it creates the device itself, requests
 * `featureLevel: 'compatibility'` and `requiredLimits: {}`. Two consequences we cannot accept:
 *
 *   1. Compatibility mode caps us at the WebGPU *defaults* — 128 MiB per storage-buffer binding
 *      and 256 MiB per buffer — regardless of what the hardware can actually do.
 *   2. In compatibility mode a large share of devices expose ZERO storage buffers in the vertex
 *      stage, which is exactly the binding the water mesh wants.
 *
 * So the solver acquires the device with limits derived from `adapter.limits`, and the viewer
 * passes that device to `new WebGPURenderer({ device })`. No three.js fork is needed: its backend
 * only takes the compatibility path when no device is supplied.
 *
 * This module has no DOM and no three.js dependency (boundary B1) so `bench/` runs the identical
 * acquisition policy under Node/Dawn and Deno/wgpu that the browser runs.
 */

/** Number of full-grid f32 fields the solver binds. See gpu/buffers.ts for the itemised budget. */
export const SOLVER_F32_FIELDS = 14;

/** Every compute pass is designed to fit the WebGPU *default* of 8 storage buffers per stage. */
export const MAX_STORAGE_BUFFERS_PER_PASS = 8;

export interface GridExtent {
  readonly nx: number;
  readonly ny: number;
}

export interface DeviceRequest {
  /** Largest grid this device must be able to run. Drives the buffer-size limits we ask for. */
  readonly grid?: GridExtent | undefined;
  /**
   * Ask for `timestamp-query`. Always request it in bench and dev — CPU timers read ~16.6 ms at
   * 60 Hz whether the GPU spent 2 ms or 14 ms, so `performance.now()` cannot profile a frame.
   */
  readonly timing?: boolean | undefined;
  readonly label?: string | undefined;
}

export interface DeviceDiagnostics {
  readonly backend: string;
  readonly adapterInfo: GPUAdapterInfo;
  readonly features: readonly string[];
  /** True when the adapter reports the `core-features-and-limits` feature. */
  readonly core: boolean;
  readonly requested: Readonly<Record<string, number>>;
  /**
   * What the device actually has. Note this reports the WebGPU *defaults* for anything we asked
   * for below default — that is the spec's behaviour and it is the conservative one we want, but
   * it means `granted` is not a hardware capability reading. Use `adapterMax` for that.
   */
  readonly granted: Readonly<Record<string, number>>;
  /** The adapter's ceiling — the headroom we could ask for. Decides whether 4096^2 is reachable. */
  readonly adapterMax: Readonly<Record<string, number>>;
  /** Bytes for one full-grid f32 field, and the total across SOLVER_F32_FIELDS. */
  readonly bytesPerField: number;
  readonly bytesTotal: number;
}

export interface SolverDevice {
  readonly adapter: GPUAdapter;
  readonly device: GPUDevice;
  readonly diagnostics: DeviceDiagnostics;
}

export class DeviceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceError';
  }
}

/** The limits we care about, reported by `hello` and asserted by `check-device`. */
export const REPORTED_LIMITS = [
  'maxBufferSize',
  'maxStorageBufferBindingSize',
  'maxStorageBuffersPerShaderStage',
  'maxStorageTexturesPerShaderStage',
  'maxComputeWorkgroupStorageSize',
  'maxComputeInvocationsPerWorkgroup',
  'maxComputeWorkgroupSizeX',
  'maxComputeWorkgroupSizeY',
  'maxComputeWorkgroupsPerDimension',
  'maxTextureDimension2D',
] as const;

/**
 * Acquire a device sized for `grid`.
 *
 * We ask for exactly what the grid needs, clamped to what the adapter offers — asking for more than
 * the adapter supports is a validation error, and asking for the adapter's maximum wastes nothing
 * but hides the moment we outgrow the spec defaults. If the adapter cannot cover the grid we fail
 * loudly here rather than producing a silently truncated simulation later.
 */
export async function requestSolverDevice(
  gpu: GPU | undefined,
  request: DeviceRequest = {},
): Promise<SolverDevice> {
  if (!gpu) {
    throw new DeviceError(
      'No WebGPU implementation available (navigator.gpu is undefined). ' +
        'In a browser this means WebGPU is unavailable or disabled; in Node it means the `webgpu` ' +
        'package did not install its native binary — run `npm approve-scripts webgpu`.',
    );
  }

  // Deliberately NOT `featureLevel: 'compatibility'`. See the module comment.
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new DeviceError('requestAdapter returned null — no adapter available.');

  const { nx, ny } = request.grid ?? { nx: 2048, ny: 2048 };
  const bytesPerField = nx * ny * 4;

  const requiredLimits = planLimits(adapter.limits, bytesPerField);

  const requiredFeatures: GPUFeatureName[] = [];
  const has = (f: string) => adapter.features.has(f as GPUFeatureName);
  if (request.timing !== false && has('timestamp-query')) {
    requiredFeatures.push('timestamp-query' as GPUFeatureName);
  }
  // Signals we do not want the compatibility feature set. Harmless where unsupported.
  if (has('core-features-and-limits')) {
    requiredFeatures.push('core-features-and-limits' as GPUFeatureName);
  }

  const device = await adapter.requestDevice({
    label: request.label ?? 'climatesim-solver',
    requiredFeatures,
    requiredLimits,
  });

  // An uncaptured error in a compute pass is otherwise silent — the simulation just produces
  // wrong numbers. Surface it immediately and noisily.
  device.addEventListener?.('uncapturederror', (event) => {
    const err = (event as GPUUncapturedErrorEvent).error;
    console.error(`[webgpu] uncaptured ${err.constructor.name}: ${err.message}`);
  });

  const granted: Record<string, number> = {};
  const adapterMax: Record<string, number> = {};
  for (const key of REPORTED_LIMITS) {
    granted[key] = Number(device.limits[key as keyof GPUSupportedLimits] ?? 0);
    adapterMax[key] = Number(adapter.limits[key as keyof GPUSupportedLimits] ?? 0);
  }

  return {
    adapter,
    device,
    diagnostics: {
      backend: detectBackend(),
      adapterInfo: adapter.info,
      features: [...device.features].sort(),
      core: device.features.has('core-features-and-limits' as GPUFeatureName),
      requested: requiredLimits,
      granted,
      adapterMax,
      bytesPerField,
      bytesTotal: bytesPerField * SOLVER_F32_FIELDS,
    },
  };
}

/**
 * Decide what to ask for. Exported so a unit test can check the arithmetic without a GPU —
 * the buffer-budget cliff is at 4096², where a packed vec4 layout would need exactly 256 MiB,
 * simultaneously the default maxBufferSize and 2x the default maxStorageBufferBindingSize.
 * Separate r32float buffers keep each field at a quarter of that.
 */
export function planLimits(
  available: GPUSupportedLimits,
  bytesPerField: number,
): Record<string, number> {
  const want = (key: keyof GPUSupportedLimits, need: number): number => {
    const max = Number(available[key] ?? 0);
    if (max < need) {
      throw new DeviceError(
        `Adapter cannot satisfy ${String(key)}: need ${need.toLocaleString()}, ` +
          `adapter maximum is ${max.toLocaleString()}. Reduce the grid size.`,
      );
    }
    return need;
  };

  return {
    maxBufferSize: want('maxBufferSize', bytesPerField),
    maxStorageBufferBindingSize: want('maxStorageBufferBindingSize', bytesPerField),
    maxStorageBuffersPerShaderStage: want(
      'maxStorageBuffersPerShaderStage',
      MAX_STORAGE_BUFFERS_PER_PASS,
    ),
  };
}

function detectBackend(): string {
  const g = globalThis as Record<string, unknown>;
  if (typeof g['Deno'] !== 'undefined') return 'deno/wgpu';
  if (typeof g['process'] !== 'undefined') return 'node/dawn';
  return 'browser';
}
