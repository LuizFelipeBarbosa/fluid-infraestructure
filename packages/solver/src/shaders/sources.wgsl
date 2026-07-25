// Source and sink terms — the hazard extension point.
//
// Everything that adds or removes water without moving it across a face lives here: rainfall today;
// infiltration, the drainage sink, river inflow, a sea-stage boundary, detention-basin storage and
// snowmelt as they arrive. The hydraulics passes never learn about any of them, which is what makes
// a new hazard a new `case` in this switch rather than a change to the solver.
//
// Every invocation touches only its own cell, so this pass can safely update `h` in place — unlike
// momentum, which reads its neighbours (docs/adr/0007).
//
// At M5 this becomes a dispatch over an array of Forcing structs. Today there is one forcing and it
// is uniform rainfall, so it is inlined; the pass exists now so that the pass ORDER is settled
// before anything depends on it.

@group(0) @binding(0) var<storage, read_write> h:      array<f32>;
@group(0) @binding(1) var<storage, read_write> ledger: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read>       clock:  Clock;
@group(0) @binding(3) var<uniform>             p:      SimParams;

// NO rain counter here, deliberately.
//
// The obvious move is `atomicAdd(&ledger[CH_RAIN_IN], u32(added * 1e6))`, and it is worthless: at
// 100 mm/h with dt = 0.05 s a cell receives 1.39 micrometres, which truncates to 1 — a 28% error,
// every cell, every step. Fixed point cannot represent a per-step increment that small without a
// scale factor that then overflows u32 across a storm.
//
// It is also the wrong shape for a ledger. The CPU knows EXACTLY how much rain was requested
// (rate x area x time, in f64); the GPU reduction measures how much water is actually on the ground.
// The residual between them is the thing worth knowing, and it only means something if the two
// sides are measured independently. Having the GPU report back its own input would make the ledger
// agree with itself no matter what the solver did.
//
// `ledger` stays bound because infiltration and the drainage sink land here at M5, and those DO need
// per-cell accumulation — they are state-dependent, so the host cannot predict them.

// COHERENT ROUNDING BIAS, and the fix that actually works on a GPU.
//
// A source term adds the same tiny increment to the same cell tens of thousands of times. At
// 100 mm/h with dt = 0.05 s that increment is 1.39e-6 m landing on a depth of order 0.1-1 m, where
// the fp32 ulp is 7e-9 to 1.2e-7. Part of every increment falls off the bottom of the mantissa, and
// because rain is always POSITIVE the losses accumulate coherently as n*eps rather than cancelling
// as sqrt(n)*eps the way the zero-mean flux terms do.
//
// Measured, one-hour storm at dt = 0.05: 5.0e-4 of the rainfall vanished, growing linearly with
// step count. Confirmed as the source term by re-running over a FLAT bed, where there is
// essentially no flux and the drift is unchanged.
//
// COMPENSATED SUMMATION DOES NOT WORK HERE. Kahan and Dekker two-sum both rely on evaluating an
// expression that is algebraically zero but numerically is the lost low-order bits. Both WGSL
// implementations reassociate it away: `(t - h) - y` where `t = h + y` returns EXACTLY 0.0 under
// Dawn/Metal and under wgpu/Metal, with runtime (non-constant-foldable) operands, and a
// bitcast<u32> round-trip does not defeat it either. A compensation buffer here is dead code that
// looks like protection. See docs/adr/0012.
//
// BATCHING THE SOURCE WAS TRIED AND REMOVED. Applying the accumulated increment once every N
// substeps does cut the number of roundings, and on a flat bed it measured a clean 45x improvement
// at N=64 — but it is not a fix and it introduced a worse bug than the one it addressed. Any run
// whose step count is not a multiple of N silently drops the remainder: at dt=0.4, 9000 substeps,
// 9000 mod 16 = 8 substeps of rainfall were never applied at all, a first-order 8.9e-4 mass error
// masquerading as fp32 drift. Under an adaptive timestep it is worse still, since the flush applies
// N x dt_at_flush rather than the sum of the N actual timesteps. Measured across N it is a lottery,
// not a bound: 16 -> 3.0e-5, 64 -> -1.4e-5, 256 -> +2.7e-3.
//
// The drift that remains is documented in docs/adr/0012 with the measured numbers and the gate is
// set from measurement rather than aspiration. Do not reintroduce a batching knob.
@compute @workgroup_size(8, 8)
fn sources(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }
  if (p.rainRate <= 0.0) { return; }

  let cell = cellIndex(i, j, p.nx);
  h[cell] = h[cell] + p.rainRate * clock.dt;
}
