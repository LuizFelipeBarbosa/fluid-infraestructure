// Two-stage grid reduction. Serves both the mass ledger (sum of depth) and the adaptive timestep
// (maximum depth), because they want the identical traversal and doing it twice would double the
// most bandwidth-bound pass in the solver.
//
// WHY NOT ATOMICS. An atomicAdd per cell serialises millions of invocations onto one address, and
// WGSL has no atomic<f32> anyway, so it would mean fixed-point conversion at every cell. A tree
// reduction touches each cell once, keeps the arithmetic in f32 where it is exact enough, and hands
// the CPU a few hundred partials to finish in f64.
//
// WHY THE SUMMATION ORDER MATTERS. The ledger has to resolve a residual of ~1e-6 against a total,
// so the measurement itself must be an order better than that or it measures its own noise. Two
// choices get it there:
//
//   - Per-thread accumulation is KAHAN-compensated, so a thread walking 64 strided cells carries
//     ~1 ulp of error rather than 64 of them.
//   - The workgroup combine is a binary tree, which is pairwise summation: error grows as
//     log2(256) rather than 256.
//
// Naive f32 accumulation over 16.8M cells would drift by ~1e-3 relative, which is three orders
// worse than the thing we are trying to detect.

// RED_WG and RED_ITEMS live in common.wgsl so the host can derive the partial count from the same
// numbers. RED_WG * RED_ITEMS = 16384 cells per workgroup, so a 4096^2 grid yields 1024 partials —
// few enough for the second stage to finish inside a single workgroup.

@group(0) @binding(0) var<storage, read>       hField:     array<f32>;
@group(0) @binding(1) var<storage, read_write> partialSum: array<f32>;
@group(0) @binding(2) var<storage, read_write> partialMax: array<f32>;
@group(0) @binding(3) var<uniform>             p:          SimParams;

var<workgroup> shSum: array<f32, RED_WG>;
var<workgroup> shMax: array<f32, RED_WG>;

@compute @workgroup_size(RED_WG)
fn reduceCells(
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wid: vec3u,
) {
  let cells = p.nx * p.ny;
  let base = wid.x * (RED_WG * RED_ITEMS);
  let tid = lid.x;

  // Kahan-compensated running sum. `c` carries the low-order bits the addition dropped.
  var total = 0.0;
  var c = 0.0;
  var peak = 0.0;

  // Strided so consecutive threads read consecutive addresses: one coalesced access per step
  // instead of RED_WG scattered ones.
  for (var k = 0u; k < RED_ITEMS; k = k + 1u) {
    let index = base + k * RED_WG + tid;
    if (index >= cells) { break; }
    let h = hField[index];

    let y = h - c;
    let t = total + y;
    c = (t - total) - y;
    total = t;

    peak = max(peak, h);
  }

  shSum[tid] = total;
  shMax[tid] = peak;
  workgroupBarrier();

  // Binary tree combine. Pairwise, so the error grows logarithmically rather than linearly.
  for (var stride = RED_WG / 2u; stride > 0u; stride = stride / 2u) {
    if (tid < stride) {
      shSum[tid] = shSum[tid] + shSum[tid + stride];
      shMax[tid] = max(shMax[tid], shMax[tid + stride]);
    }
    workgroupBarrier();
  }

  if (tid == 0u) {
    partialSum[wid.x] = shSum[0];
    partialMax[wid.x] = shMax[0];
  }
}
