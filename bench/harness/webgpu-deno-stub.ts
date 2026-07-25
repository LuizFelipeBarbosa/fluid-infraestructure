/**
 * Deno stand-in for the Node-only `webgpu` (Dawn) package.
 *
 * `runtime.ts` imports "webgpu" dynamically and only on Node, so this is never executed. It exists
 * so `deno check` can resolve the specifier without pulling a native Node addon into the Deno
 * graph. If it ever throws, the runtime detection in runtime.ts is wrong.
 */
export function create(_options: string[]): never {
  throw new Error('The Dawn `webgpu` package is Node-only; Deno has WebGPU built in.');
}
export const globals: Record<string, unknown> = {};
