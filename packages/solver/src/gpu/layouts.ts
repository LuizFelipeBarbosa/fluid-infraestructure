/**
 * Bind group layouts, written by hand.
 *
 * `layout: 'auto'` is never used in a solver pass. Three reasons, in increasing order of how much
 * they cost to discover late:
 *
 *   1. An auto layout is derived from what the shader happens to reference, so deleting a use of a
 *      binding silently changes the layout and invalidates every bind group built against it.
 *   2. Auto layouts cannot be shared between pipelines, which is exactly what the x/y momentum
 *      passes need — one layout, two bind groups.
 *   3. Declaring bindings explicitly makes the per-pass storage-buffer count reviewable. Every pass
 *      here fits the WebGPU default of 8 per stage, which is what keeps the project runnable on
 *      hardware nobody on the team owns.
 *
 * The `z` buffer appears in exactly one layout — `initFaces`. `assertNoAbsoluteElevation` below
 * turns docs/adr/0003 from a convention into a test.
 */

export const STORAGE_LIMIT_PER_STAGE = 8;

type Entry = GPUBindGroupLayoutEntry;

const storage = (binding: number, readOnly: boolean): Entry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: readOnly ? 'read-only-storage' : 'storage' },
});

const uniform = (binding: number): Entry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: 'uniform' },
});

/**
 * Which buffer each binding carries, per pass. This is the machine-readable form of the shader's
 * `@group(0) @binding(n)` declarations; keeping it here rather than in comments is what lets the
 * ADR-0003 assertion below be exact instead of a grep over shader text.
 */
export const BINDINGS = {
  initFaces: ['z', 'dzx', 'dzy', 'params'],
  momentum: ['h', 'qIn', 'qOut', 'dz', 'clock', 'params'],
  limiter: ['h', 'qx', 'qy', 'k', 'clock', 'params'],
  continuity: ['hIn', 'hOut', 'qx', 'qy', 'k', 'ledger', 'clock', 'params'],
  sources: ['h', 'ledger', 'clock', 'params'],
  reduceCells: ['h', 'partialSum', 'partialMax', 'params'],
  reduceFinal: ['partialSum', 'partialMax', 'clock', 'params'],
} as const satisfies Record<string, readonly string[]>;

export type PassId = keyof typeof BINDINGS;

export interface Layouts {
  readonly initFaces: GPUBindGroupLayout;
  readonly momentum: GPUBindGroupLayout;
  readonly limiter: GPUBindGroupLayout;
  readonly continuity: GPUBindGroupLayout;
  readonly sources: GPUBindGroupLayout;
  readonly reduceCells: GPUBindGroupLayout;
  readonly reduceFinal: GPUBindGroupLayout;
}

export function createLayouts(device: GPUDevice): Layouts {
  return {
    initFaces: device.createBindGroupLayout({
      label: 'initFaces',
      entries: [storage(0, true), storage(1, false), storage(2, false), uniform(3)],
    }),
    // One layout, two bind groups: (h, qxA, qxB, dzx) and (h, qyA, qyB, dzy).
    momentum: device.createBindGroupLayout({
      label: 'momentum',
      entries: [
        storage(0, true),
        storage(1, true),
        storage(2, false),
        storage(3, true),
        storage(4, true), // clock
        uniform(5),
      ],
    }),
    limiter: device.createBindGroupLayout({
      label: 'limiter',
      entries: [
        storage(0, true),
        storage(1, true),
        storage(2, true),
        storage(3, false),
        storage(4, true), // clock
        uniform(5),
      ],
    }),
    continuity: device.createBindGroupLayout({
      label: 'continuity',
      entries: [
        storage(0, true),
        storage(1, false),
        storage(2, true),
        storage(3, true),
        storage(4, true),
        storage(5, false), // ledger: atomic<u32>
        storage(6, true), // clock
        uniform(7),
      ],
    }),
    // Updates h in place — safe, because every invocation touches only its own cell.
    sources: device.createBindGroupLayout({
      label: 'sources',
      entries: [storage(0, false), storage(1, false), storage(2, true), uniform(3)],
    }),
    reduceCells: device.createBindGroupLayout({
      label: 'reduceCells',
      entries: [storage(0, true), storage(1, false), storage(2, false), uniform(3)],
    }),
    reduceFinal: device.createBindGroupLayout({
      label: 'reduceFinal',
      entries: [storage(0, true), storage(1, true), storage(2, false), uniform(3)],
    }),
  };
}

/**
 * ADR 0003, enforced structurally.
 *
 * A grep for `z` in shader source is defeated by renaming the binding, routing elevation through a
 * uniform, or any expression that reconstructs absolute height from something else. Asserting over
 * the declared bindings is exact: if `z` is not bound to a pass, that pass cannot read it.
 */
export function assertNoAbsoluteElevation(): void {
  const offenders = (Object.keys(BINDINGS) as PassId[]).filter(
    (pass) => pass !== 'initFaces' && (BINDINGS[pass] as readonly string[]).includes('z'),
  );
  if (offenders.length > 0) {
    throw new Error(
      `ADR-0003 violation: ${offenders.join(', ')} bind the absolute elevation buffer. ` +
        'Only initFaces may read z; every other pass uses depth and precomputed face deltas.',
    );
  }
}

/** Every pass must fit the WebGPU default storage-buffer budget. */
export function assertStorageBudget(): void {
  for (const [pass, bindings] of Object.entries(BINDINGS)) {
    const storageCount = bindings.filter((b) => b !== 'params').length;
    if (storageCount > STORAGE_LIMIT_PER_STAGE) {
      throw new Error(
        `Pass "${pass}" declares ${storageCount} storage buffers, over the default limit of ` +
          `${STORAGE_LIMIT_PER_STAGE}. Split the pass rather than raising the limit — the limit is ` +
          'what keeps this runnable on hardware we do not own.',
      );
    }
  }
}
