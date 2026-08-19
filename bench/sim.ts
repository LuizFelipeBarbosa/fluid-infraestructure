/**
 * Entry point for the bundle runner, both runtimes: `node bench/sim.ts …` or
 * `deno run --allow-read --allow-env bench/sim.ts …` (the justfile's `sim` / `sim-deno`).
 *
 * Mirrors bench/node.ts: under Node the WebGPU globals come from Dawn and must be installed
 * before the harness modules are imported, so everything below the guard is dynamic.
 */

export {}; // top-level await requires module scope; nothing is exported

const deno = (globalThis as { Deno?: { args: string[]; exit(code: number): never } }).Deno;

if (!deno) {
  const { globals } = await import('webgpu');
  Object.assign(globalThis, globals);
}

const { simulateMain } = await import('./harness/simulate.ts');
const argv = deno ? deno.args : process.argv.slice(2);
const code = await simulateMain(argv);
if (deno) deno.exit(code);
process.exit(code);
