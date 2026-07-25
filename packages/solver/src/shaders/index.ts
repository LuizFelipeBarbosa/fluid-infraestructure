/**
 * Shader loading.
 *
 * The `.wgsl` files are the single source of truth: `bench/` imports them through here rather than
 * keeping its own copies, so a benchmark always exercises the shipping shader. `just
 * check-boundaries` fails the build if a `.wgsl` file ever appears under `bench/`, because a copied
 * shader turns the whole tier structure into theatre.
 *
 * WGSL has no preprocessor, so `common.wgsl` is concatenated ahead of each pass. That keeps the
 * grid conventions and the face-depth algebra in one place instead of drifting between four files.
 *
 * Reading from disk via `node:fs` covers Node and Deno, which is everything `bench/` needs. The
 * browser gets the same text through Vite's `?raw` imports at M1 — different transport, byte-
 * identical shader, which is the property that matters.
 */

const PASSES = [
  'init_faces',
  'momentum',
  'limiter',
  'continuity',
  'sources',
  'reduce_cells',
  'reduce_final',
] as const;

export type PassName = (typeof PASSES)[number];

export type ShaderSources = Readonly<Record<PassName, string>>;

let cached: ShaderSources | undefined;

export async function loadShaders(): Promise<ShaderSources> {
  if (cached) return cached;

  const { readFile } = await import('node:fs/promises');
  const dir = new URL('.', import.meta.url);
  const read = async (name: string) => readFile(new URL(`${name}.wgsl`, dir), 'utf8');

  const common = await read('common');
  const entries = await Promise.all(
    PASSES.map(async (pass) => [pass, `${common}\n\n${await read(pass)}`] as const),
  );

  cached = Object.fromEntries(entries) as ShaderSources;
  return cached;
}

/**
 * A stable digest of the shader text, recorded alongside every benchmark result.
 *
 * When a golden value moves, the first question is always "did the physics change or did the
 * toolchain?". Storing the hash of what actually ran turns that from an argument into a lookup —
 * and it is what lets CI fail a build whose committed benchmark results predate the current
 * shaders.
 */
export function shaderDigest(sources: ShaderSources): string {
  // FNV-1a. Not cryptographic — this detects "these bytes changed", nothing more, and it avoids a
  // dependency in a package whose whole point is having none.
  let hash = 0x811c9dc5;
  for (const pass of PASSES) {
    const text = sources[pass];
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return hash.toString(16).padStart(8, '0');
}
