/** Deno entrypoint. WebGPU is built in (wgpu-rs backend). */
import { main } from './harness/main.ts';

// deno-lint-ignore no-explicit-any
const D = (globalThis as any).Deno;
D.exit(await main(D.args));
