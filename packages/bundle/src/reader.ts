/**
 * The csb/0 bundle reader.
 *
 * Decode is split from transport: `decodeManifest`/`decodeZ` work on bytes and run identically
 * under Node, Deno and (later) the browser — gzip via `DecompressionStream`, hashing via
 * `crypto.subtle`, both web APIs all three runtimes ship. `loadBundle` is the filesystem
 * convenience for bench and tests.
 *
 * Two spec rules are enforced here and are not negotiable (spec/csb-0.schema.json):
 *   - an unknown MAJOR version is refused, never guessed at;
 *   - `yAxis: "down"` is asserted — stated once in the spec, asserted in BOTH readers, because a
 *     silent row flip is the most common geospatial pipeline bug there is.
 *
 * The physical invariants (finite, non-negative, quantised) are re-checked on every load even
 * though `csim validate` checked them at write time: the reader is the last line before bytes
 * reach a GPU where a single NaN destroys the whole domain, and trusting a file to still be what
 * its writer validated is how corrupted caches become physics bugs.
 */

export interface Csb0Grid {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly dy: number;
  readonly originX: number;
  readonly originY: number;
  readonly yAxis: string;
  readonly crs: { readonly epsg: number; readonly maxScaleErrorPpm: number };
  readonly verticalDatum: { readonly epsg: number; readonly confidence: string };
  readonly datumOffsetM: number;
  readonly zQuantBits: number;
}

export interface Csb0Layer {
  readonly id: string;
  readonly path: string;
  readonly dtype: string;
  readonly sha256: string;
}

export interface Csb0Manifest {
  readonly csbVersion: string;
  readonly bundleId: string;
  readonly grid: Csb0Grid;
  readonly layers: readonly Csb0Layer[];
  readonly quality: {
    readonly demSource: string;
    readonly demType: string;
    readonly demBuiltUpRmseM: number;
    readonly coverageFraction: number;
    readonly warnings?: readonly string[];
  };
  readonly capabilities: {
    readonly simulate: boolean;
    readonly bareEarth: boolean;
    readonly fidelityTier: string;
  };
  readonly solverHints: {
    readonly theta: number;
    readonly alphaCfl: number;
    readonly wetDryM: number;
    readonly dtIntervalSteps: number;
    readonly maxDepthForDtM: number;
  };
  readonly attribution: readonly string[];
  readonly disclaimer: string;
}

export class BundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundleError';
  }
}

const SUPPORTED_MAJOR = 0;

export function decodeManifest(json: string): Csb0Manifest {
  const manifest = JSON.parse(json) as Csb0Manifest;

  const match = /^csb\/(\d+)$/.exec(manifest.csbVersion ?? '');
  if (!match) throw new BundleError(`manifest csbVersion ${manifest.csbVersion!} is not csb/<major>`);
  if (Number(match[1]) !== SUPPORTED_MAJOR) {
    throw new BundleError(
      `bundle is csb/${match[1]!} and this reader knows csb/${SUPPORTED_MAJOR}. Refusing to ` +
        'guess at an unknown major version — regenerate the bundle or update the reader.',
    );
  }
  if (manifest.grid.yAxis !== 'down') {
    throw new BundleError(
      `grid.yAxis is ${JSON.stringify(manifest.grid.yAxis)}, and this reader implements only ` +
        '"down" (row 0 northmost). A flipped bundle simulated as-is would be silently mirrored.',
    );
  }
  if (manifest.grid.dx !== manifest.grid.dy) {
    throw new BundleError(`grid cells must be square, got dx=${manifest.grid.dx} dy=${manifest.grid.dy}`);
  }
  return manifest;
}

/** Decode, verify and invariant-check the elevation layer from its gzipped bytes. */
export async function decodeZ(manifest: Csb0Manifest, gz: Uint8Array): Promise<Float32Array> {
  const layer = manifest.layers.find((l) => l.id === 'z');
  if (!layer) throw new BundleError('bundle has no z layer');

  const raw = await gunzip(gz);
  const { nx, ny, zQuantBits } = manifest.grid;
  if (raw.byteLength !== nx * ny * 4) {
    throw new BundleError(`z layer is ${raw.byteLength} bytes, expected ${nx * ny * 4} for ${nx}x${ny}`);
  }

  const digest = await sha256Hex(raw);
  if (digest !== layer.sha256) {
    throw new BundleError(`z layer hash ${digest} does not match manifest ${layer.sha256}`);
  }

  // The wire format is little-endian; so is every platform WebGPU exists on. The digest above
  // already proves the bytes are intact, so this view is safe rather than lucky.
  const z = new Float32Array(raw);
  const scale = 2 ** zQuantBits;
  for (let i = 0; i < z.length; i++) {
    const v = z[i]!;
    if (!Number.isFinite(v) || v < 0) {
      throw new BundleError(`z[${i}] = ${v} — elevation must be finite, datum-relative, >= 0`);
    }
    if (!Number.isInteger(v * scale)) {
      throw new BundleError(
        `z[${i}] = ${v} is not a multiple of 2^-${zQuantBits} m — fp32 exactness is lost and ` +
          'the well-balancedness property no longer holds (spec: grid.zQuantBits)',
      );
    }
  }
  return z;
}

export interface LoadedBundle {
  readonly manifest: Csb0Manifest;
  readonly z: Float32Array;
}

/** Filesystem loader for Node and Deno (`node:fs` covers both, as everywhere in bench/). */
export async function loadBundle(dir: string): Promise<LoadedBundle> {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');

  const manifest = decodeManifest(await readFile(join(dir, 'manifest.json'), 'utf8'));
  const layer = manifest.layers.find((l) => l.id === 'z');
  if (!layer) throw new BundleError('bundle has no z layer');
  const z = await decodeZ(manifest, new Uint8Array(await readFile(join(dir, layer.path))));
  return { manifest, z };
}

async function gunzip(gz: Uint8Array): Promise<ArrayBuffer> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(gz);
      controller.close();
    },
  });
  const decompressed = source.pipeThrough(new DecompressionStream('gzip'));
  try {
    return await new Response(decompressed).arrayBuffer();
  } catch (err) {
    throw new BundleError(`z layer failed to decompress: ${err instanceof Error ? err.message : err}`);
  }
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
