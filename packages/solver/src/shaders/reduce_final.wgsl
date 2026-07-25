// --- stage two ----------------------------------------------------------------------------------
//
// Collapses the partials to a single depth sum and depth maximum, and turns the maximum into the
// next timestep. Deliberately writes `dt` into a STORAGE buffer that the hydraulics passes read,
// rather than handing it back to the CPU to put in a uniform: a CPU round trip would make the
// timestep depend on when the host happened to look, and with it every result the solver produces.
// docs/adr/0011.

@group(0) @binding(0) var<storage, read>       inSum:  array<f32>;
@group(0) @binding(1) var<storage, read>       inMax:  array<f32>;
@group(0) @binding(2) var<storage, read_write> clock:  Clock;
@group(0) @binding(3) var<uniform>             q:      SimParams;

var<workgroup> fSum: array<f32, RED_WG>;
var<workgroup> fMax: array<f32, RED_WG>;

@compute @workgroup_size(RED_WG)
fn reduceFinal(@builtin(local_invocation_id) lid: vec3u) {
  let count = arrayLength(&inSum);
  let tid = lid.x;

  var total = 0.0;
  var c = 0.0;
  var peak = 0.0;
  for (var index = tid; index < count; index = index + RED_WG) {
    let v = inSum[index];
    let y = v - c;
    let t = total + y;
    c = (t - total) - y;
    total = t;
    peak = max(peak, inMax[index]);
  }

  fSum[tid] = total;
  fMax[tid] = peak;
  workgroupBarrier();

  for (var stride = RED_WG / 2u; stride > 0u; stride = stride / 2u) {
    if (tid < stride) {
      fSum[tid] = fSum[tid] + fSum[tid + stride];
      fMax[tid] = max(fMax[tid], fMax[tid + stride]);
    }
    workgroupBarrier();
  }

  if (tid != 0u) { return; }

  // Advance simulated time BEFORE overwriting dt: the interval that just elapsed ran at the old
  // timestep, and this is the only place that knows both numbers.
  clock.simTime = clock.simTime + clock.dt * f32(q.dtIntervalSteps);
  clock.reductions = clock.reductions + 1.0;

  // CFL for the local-inertial scheme: dt = alpha * dx / sqrt(g * h).
  //
  // The depth used is capped by `maxDepthForDt`. Without it a single deep cell — a canalised river
  // reach crossing the tile, say — sets the timestep for a floodplain three orders of magnitude
  // shallower, and the whole simulation runs 2-3x slower to resolve a channel nobody is asking
  // about. Cells above the cap are stepped beyond their own CFL limit; the limiter keeps them
  // positive and the violation counter records that it happened, rather than the run pretending it
  // did not.
  let depth = clamp(min(fMax[0], q.maxDepthForDt), q.hDry, 1.0e4);
  let cfl = q.alphaCfl * q.dx / sqrt(G * depth);

  clock.hMax = fMax[0];
  // A hard ceiling keeps a nearly dry domain from taking one enormous step and stepping straight
  // over the arrival of the water.
  clock.dt = clamp(cfl, 1.0e-4, q.dtMax);
}
