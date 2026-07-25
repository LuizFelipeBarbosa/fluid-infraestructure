// Continuity. Fluxes only — rainfall, infiltration and drainage are Forcings and live in
// sources.wgsl, so this pass stays the same shape however many hazards get added later.
//
// The update is written on VOLUME rather than depth, through the identity helpers in subgrid.wgsl.
// At v1 those helpers are h*dx*dx and V/(dx*dx), so this costs nothing and reads slightly oddly.
// It is here because the Casulli/Volp subgrid technique — the thing that takes this from a
// neighbourhood to a city — replaces exactly those two functions with volume-depth tables, and
// retrofitting it into a depth-based continuity is a rewrite rather than a substitution.

@group(0) @binding(0) var<storage, read>       hIn:  array<f32>;
@group(0) @binding(1) var<storage, read_write> hOut: array<f32>;
@group(0) @binding(2) var<storage, read>       qx:   array<f32>;
@group(0) @binding(3) var<storage, read>       qy:   array<f32>;
@group(0) @binding(4) var<storage, read>       k:    array<f32>;
@group(0) @binding(5) var<storage, read_write> ledger: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read>       clock: Clock;
@group(0) @binding(7) var<uniform>             p:    SimParams;

// Ledger channels. Fixed-point millilitres per square metre, accumulated as u32 pairs elsewhere;
// at day 2 only the clamp channel is live, because it is the one that reveals a broken limiter.
const CH_CLAMP_GAIN: u32 = 0u;

// A face's flux is scaled by the limiter of whichever cell is DONATING across it. Both neighbours
// therefore apply the identical scale factor to the identical face, which is what makes the flux
// form conservative: what one cell loses is exactly what the other gains, bit for bit.
fn scaledFlux(q: f32, kDonor: f32, kReceiver: f32) -> f32 {
  return q * select(kReceiver, kDonor, q > 0.0);
}

@compute @workgroup_size(8, 8)
fn continuity(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }

  let cell = cellIndex(i, j, p.nx);
  let kSelf = k[cell];

  // East and south faces are ours; west and north belong to the neighbour that owns them.
  let east = scaledFlux(qx[cell], kSelf, select(1.0, k[cellIndex(i + 1u, j, p.nx)], i + 1u < p.nx));
  let south = scaledFlux(qy[cell], kSelf, select(1.0, k[cellIndex(i, j + 1u, p.nx)], j + 1u < p.ny));

  var west = 0.0;
  if (i > 0u) {
    let w = cellIndex(i - 1u, j, p.nx);
    west = scaledFlux(qx[w], k[w], kSelf);
  }
  var north = 0.0;
  if (j > 0u) {
    let n = cellIndex(i, j - 1u, p.nx);
    north = scaledFlux(qy[n], k[n], kSelf);
  }

  // Volume in minus volume out. dy cancels throughout, as in the limiter.
  let netDepth = (west - east + north - south) * clock.dt / p.dx;
  let updated = hIn[cell] + netDepth;

  // The limiter should make this unreachable. When it is not, the shortfall is REPORTED rather than
  // absorbed: a clamp to zero is water created from nothing, and a solver that quietly manufactures
  // water while printing a clean mass balance is worse than one that visibly fails.
  if (updated < 0.0) {
    // Nanometres, and +0.5 before the cast: WGSL's f32->u32 conversion TRUNCATES toward zero, so
    // a micrometre-scaled counter silently recorded 0 for every deficit under 1 um while the
    // limiter's own rounding produces deficits around 1.5e-7 m. A ledger that reads zero because it
    // cannot represent what it is counting is worse than no ledger.
    let deficitNanometres = u32(min(-updated * 1.0e9 + 0.5, 4.0e9));
    atomicAdd(&ledger[CH_CLAMP_GAIN], deficitNanometres);
    hOut[cell] = 0.0;
    return;
  }
  hOut[cell] = updated;
}
