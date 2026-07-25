/**
 * M0 gate 1 — the "can we verify anything at all without a browser" case.
 *
 * It proves four things, in order of how expensive they are to discover late:
 *   1. A WebGPU adapter and device exist under this runtime.
 *   2. Our own limit policy (packages/solver/src/gpu/device.ts) succeeds against a real adapter —
 *      the same code path the browser takes, so a limits mistake surfaces here, not in month four.
 *   3. A compute shader compiles, dispatches, and produces arithmetically correct results.
 *   4. Buffer readback works, which every later gate depends on.
 *
 * It also records the adapter's limits, because the buffer-size cliff at 4096x4096 is a hardware
 * question and the answer belongs in the validation report rather than in someone's memory.
 */

import { REPORTED_LIMITS } from '../../packages/solver/src/gpu/device.ts';
import type { BenchCase, CaseContext, CaseResult, Assertion } from '../harness/case.ts';

const N = 4096;
const WORKGROUP = 64;

const fmt = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${bytes.toLocaleString('en-US')} (${(bytes / 1024 / 1024).toFixed(0)} MiB)`
    : bytes.toLocaleString('en-US');

/** v[i] = v[i]^2 + 1, so a wrong dispatch count or a wrong index shows up as a wrong value. */
const SHADER = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> v: array<f32>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= ${N}u) { return; }
  v[i] = v[i] * v[i] + 1.0;
}
`;

export const hello: BenchCase = {
  name: 'hello',
  tier: 'meta',
  description: 'WebGPU adapter, our limit policy, and a correct compute dispatch.',

  async run(ctx: CaseContext): Promise<CaseResult> {
    const { device, diagnostics } = await ctx.device({ nx: 2048, ny: 2048 });
    const assertions: Assertion[] = [];

    const module = device.createShaderModule({ label: 'hello', code: SHADER });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    assertions.push({
      name: 'shader compiles',
      pass: errors.length === 0,
      detail: errors.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`).join('; ') || undefined,
    });

    const bytes = N * 4;
    const data = device.createBuffer({
      label: 'hello.data',
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const readback = device.createBuffer({
      label: 'hello.readback',
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    // Distinct value per element: a shader that ignores its index would still pass a constant fill.
    const input = new Float32Array(N);
    for (let i = 0; i < N; i++) input[i] = i % 97;
    device.queue.writeBuffer(data, 0, input);

    const pipeline = device.createComputePipeline({
      label: 'hello',
      layout: 'auto', // 'auto' is fine here and ONLY here; solver passes use explicit layouts.
      compute: { module, entryPoint: 'main' },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: data } }],
    });

    const encoder = device.createCommandEncoder({ label: 'hello' });
    const pass = encoder.beginComputePass({ label: 'hello' });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(N / WORKGROUP));
    pass.end();
    encoder.copyBufferToBuffer(data, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);

    await readback.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();

    let wrong = -1;
    for (let i = 0; i < N; i++) {
      const want = input[i]! * input[i]! + 1;
      if (out[i] !== want) {
        wrong = i;
        break;
      }
    }
    assertions.push({
      name: 'compute result exact for all elements',
      pass: wrong === -1,
      value: wrong === -1 ? `${N}/${N} correct` : `index ${wrong}: got ${out[wrong]}`,
      expected: wrong === -1 ? undefined : `${input[wrong]! ** 2 + 1}`,
      tolerance: null,
    });

    assertions.push({
      name: 'timestamp-query available',
      // Not a hard gate — it is unavailable on some software runners — but its absence changes how
      // we profile, so it is recorded rather than assumed.
      pass: true,
      value: String(device.features.has('timestamp-query' as GPUFeatureName)),
    });

    const measurements: Record<string, number | string> = {
      runtime: ctx.gpu.label,
      backend: diagnostics.backend,
      vendor: diagnostics.adapterInfo.vendor || '(unreported)',
      architecture: diagnostics.adapterInfo.architecture || '(unreported)',
      device: diagnostics.adapterInfo.device || '(unreported)',
      description: diagnostics.adapterInfo.description || '(unreported)',
      features: diagnostics.features.join(' '),
      coreFeaturesAndLimits: String(diagnostics.core),
    };
    // Report granted and adapter-max side by side. They differ whenever we ask for less than the
    // WebGPU default, which is most of the time — and conflating the two is how you conclude the
    // hardware is the constraint when actually the request was.
    for (const key of REPORTED_LIMITS) {
      const granted = diagnostics.granted[key] ?? 0;
      const max = diagnostics.adapterMax[key] ?? 0;
      measurements[key] = max > granted ? `${fmt(granted)}  (adapter max ${fmt(max)})` : fmt(granted);
    }

    // The numbers that decide the default resolution tier.
    measurements['bytesPerField@2048^2'] = diagnostics.bytesPerField;
    measurements['bytesPerField@4096^2'] = 4096 * 4096 * 4;

    const maxBinding = diagnostics.adapterMax['maxStorageBufferBindingSize'] ?? 0;
    assertions.push({
      name: 'adapter can host a 4096^2 f32 field (64 MiB)',
      pass: maxBinding >= 4096 * 4096 * 4,
      value: fmt(maxBinding),
      expected: fmt(4096 * 4096 * 4),
    });

    device.destroy();
    return {
      assertions,
      measurements,
      notes: [
        'A packed vec4<f32> state layout at 4096^2 would need exactly 268,435,456 B = 256 MiB, ' +
          'which is simultaneously the default maxBufferSize and 2x the default ' +
          'maxStorageBufferBindingSize. Separate r32float buffers keep each field at 64 MiB.',
      ],
    };
  },
};

export default hello;
