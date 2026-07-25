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
@group(0) @binding(2) var<uniform>             p:      SimParams;

// Rain that has entered the domain, in fixed-point micrometres of depth summed over cells. Enough
// to cross-check the CPU-side volume for a single benchmark; the i64 accumulator that survives a
// full storm lands with the real ledger at M5.
const CH_RAIN_IN: u32 = 1u;

@compute @workgroup_size(8, 8)
fn sources(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }
  if (p.rainRate <= 0.0) { return; }

  let cell = cellIndex(i, j, p.nx);
  let added = p.rainRate * p.dt;

  h[cell] = h[cell] + added;
  atomicAdd(&ledger[CH_RAIN_IN], u32(added * 1.0e6));
}
