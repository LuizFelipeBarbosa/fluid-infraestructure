/**
 * The one place that knows which JS runtime we are on.
 *
 * Everything else in bench/ is runtime-agnostic, which is the point: Deno ships WebGPU on wgpu-rs
 * and Node gets it from Dawn via the `webgpu` package. Two independent implementations of the same
 * spec, running byte-identical WGSL, gives us differential testing for free — if a result differs
 * between them it is our bug or a driver bug, and either way we want to know.
 */

export type RuntimeName = 'deno' | 'node' | 'browser';

export function detectRuntime(): RuntimeName {
  const g = globalThis as Record<string, unknown>;
  if (typeof g['Deno'] !== 'undefined') return 'deno';
  if (typeof g['process'] !== 'undefined' && (g['process'] as { versions?: { node?: string } })?.versions?.node) {
    return 'node';
  }
  return 'browser';
}

export interface RuntimeGPU {
  readonly gpu: GPU;
  readonly runtime: RuntimeName;
  /** Human-readable implementation label, e.g. "Deno 2.9.3 (wgpu)". */
  readonly label: string;
}

export async function acquireGPU(): Promise<RuntimeGPU> {
  const runtime = detectRuntime();

  if (runtime === 'node') {
    // Dynamic so Deno never resolves the node-only native package.
    const { create } = await import('webgpu');
    const gpu = create([]);
    const version = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions
      ?.node;
    return { gpu, runtime, label: `Node ${version ?? '?'} (Dawn)` };
  }

  const gpu = (globalThis.navigator as Navigator | undefined)?.gpu;
  if (!gpu) {
    throw new Error(
      `navigator.gpu is undefined under runtime "${runtime}". ` +
        (runtime === 'deno'
          ? 'Deno ships WebGPU built in; check that you are on Deno 2.x.'
          : 'This browser does not expose WebGPU.'),
    );
  }

  if (runtime === 'deno') {
    const v = (globalThis as { Deno?: { version?: { deno?: string } } }).Deno?.version?.deno;
    return { gpu, runtime, label: `Deno ${v ?? '?'} (wgpu)` };
  }
  return { gpu, runtime, label: 'Browser' };
}
