/**
 * Node entrypoint. WebGPU comes from Dawn via the `webgpu` package.
 *
 * The harness is imported DYNAMICALLY and after the globals are installed. ESM hoists every static
 * import above the first statement in the module body, so a static `import { main }` would run the
 * solver's module initialisers before `GPUBufferUsage` and friends exist. The solver is written to
 * be indifferent to that, but relying on it would make this file a trap for the next person.
 */
import { globals } from 'webgpu';

Object.assign(globalThis, globals);

const { main } = await import('./harness/main.ts');
process.exit(await main(process.argv.slice(2)));
