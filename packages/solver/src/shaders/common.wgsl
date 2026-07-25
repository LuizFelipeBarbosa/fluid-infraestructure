// Shared declarations. WGSL has no #include, so the loader concatenates this ahead of every pass;
// keep it free of entry points and of anything a single pass owns.
//
// GRID CONVENTIONS — stated once, relied on everywhere.
//
//   Cell (i, j) is at linear index j*nx + i. Origin is top-left, j increases southward
//   ("yAxis": "down" in the bundle manifest). This matches raster row order, so nothing in the
//   Python pipeline has to flip anything, and the flip bug that eats a day of every geospatial
//   project cannot happen.
//
//   Faces are stored per cell, not per edge, so every buffer is nx*ny:
//     qx[i,j]  discharge across the EAST face of cell (i,j), positive flowing +x (eastward).
//              i = nx-1 is the domain edge; it has no east neighbour and is held at 0.
//     qy[i,j]  discharge across the SOUTH face of cell (i,j), positive flowing +y (southward).
//              j = ny-1 is the domain edge.
//   So cell (i,j) receives across its west face from qx[i-1,j] and loses across its east face
//   through qx[i,j].
//
//   dzx[i,j] = z[i,j] - z[i+1,j] and dzy[i,j] = z[i,j] - z[i,j+1], both precomputed once.
//   ABSOLUTE ELEVATION NEVER APPEARS BELOW. See docs/adr/0003. The `z` buffer is deliberately
//   absent from the momentum, limiter and continuity bind groups, and a unit test asserts that.

const G: f32 = 9.80665;

// Open-boundary bitmask for SimParams.openEdges. An edge not named here is a wall.
const EDGE_WEST: u32  = 1u;
const EDGE_EAST: u32  = 2u;
const EDGE_NORTH: u32 = 4u;
const EDGE_SOUTH: u32 = 8u;

// Reduction geometry, shared by both stages so the partial count is derivable in one place.
const RED_WG: u32 = 256u;
const RED_ITEMS: u32 = 64u;

/// The timestep, and where simulated time lives.
///
/// Storage rather than uniform, and never round-tripped through the host. A CPU-computed timestep
/// would depend on when the host chose to read the state back, which makes two runs of the same
/// scenario disagree — and with that, replay, compare mode and every shareable result stop meaning
/// anything. See docs/adr/0011.
struct Clock {
  dt: f32,
  hMax: f32,
  simTime: f32,
  reductions: f32,
}

struct SimParams {
  nx: u32,
  ny: u32,
  dx: f32,          // metres. dy == dx by construction; the bundle spec forbids anisotropy.
  // INITIAL timestep only. The authority is Clock.dt, which the hydraulics passes read; this seeds
  // it, and remains the value in force when dtIntervalSteps is 0 (fixed-step mode, used by the
  // analytic benchmarks where a varying dt would muddy the comparison).
  dt: f32,
  theta: f32,       // de Almeida flux weighting. 1.0 recovers plain Bates.
  nManning: f32,    // uniform for now; becomes a per-cell LUT lookup at M5.
  hDry: f32,        // wet/dry threshold, metres. 2e-4 for rain-on-grid.
  froudeClamp: u32, // 0 disables, for isolating the clamp's effect in benchmarks.
  rainRate: f32,    // m/s applied uniformly. The first Forcing; sources.wgsl generalises it at M5.
  openEdges: u32,   // EDGE_* bitmask. 0 = fully closed.
  // Roughness for a film too thin for a land-cover value to mean anything. The friction term
  // n^2|q|/hf^(7/3) is stiff as hf -> 0, and raising n there is the standard damping. It is a
  // NUMERICAL choice, not a physical one, which is why it is a parameter: the analytic benchmarks
  // disable it (nShallow == nManning) so they measure the scheme rather than the damping.
  nShallow: f32,
  shallowDepth: f32, // depth below which nShallow applies. 0 disables the override entirely.

  alphaCfl: f32,      // Courant number. 0.7 is LISFLOOD-FP's default; 0.4-0.5 is the safer band.
  maxDepthForDt: f32, // cap the depth that drives the CFL — see reduce_final.wgsl.
  dtMax: f32,         // ceiling, so a nearly dry domain cannot step over the water's arrival.
  dtIntervalSteps: u32, // substeps between reductions. 0 = fixed timestep, never recomputed.
}

fn edgeIsOpen(mask: u32, edge: u32) -> bool {
  return (mask & edge) != 0u;
}

fn cellIndex(i: u32, j: u32, nx: u32) -> u32 {
  return j * nx + i;
}

// Effective flow depth at a face, from Bates et al. (2010).
//
//   hf = max(etaA, etaB) - max(zA, zB)
//
// rewritten to use only depths and the precomputed bed difference. Factoring zA out of both maxima:
//
//   max(zA + hA, zB + hB) - max(zA, zB)
//     = zA + max(hA, hB - dz) - (zA + max(0, -dz))
//     = max(hA, hB - dz) - max(0, -dz)          where dz = zA - zB
//
// It must be this and not the average of the two depths, and not max(hA, hB). Get it wrong and the
// scheme stops being well balanced: still water over sloping terrain spontaneously starts moving,
// which is precisely what the lake-at-rest gate exists to catch.
fn faceDepth(hA: f32, hB: f32, dz: f32) -> f32 {
  return max(hA, hB - dz) - max(0.0, -dz);
}

// Water-surface difference across a face, etaB - etaA, in depth-and-dz terms:
//   (zB + hB) - (zA + hA) = (hB - hA) - dz
//
// For a flat water surface this is exactly zero in fp32, not approximately zero. hA and hB are each
// exact (Sterbenz: the operands of W - z are within a factor of two once the datum is removed), so
// their real difference equals dz, which is itself representable — the rounding has nowhere to go.
// That is what lets the gate assert equality rather than a tolerance.
fn surfaceDelta(hA: f32, hB: f32, dz: f32) -> f32 {
  return (hB - hA) - dz;
}

// Depth-varying roughness. Below `shallowDepth` a film behaves nothing like open-channel flow, and
// the land-cover n makes the friction term explode rather than damp. Setting shallowDepth to 0
// turns the override off, which is what the analytic cases do.
fn manningAt(hf: f32, p: SimParams) -> f32 {
  return select(p.nManning, p.nShallow, hf < p.shallowDepth);
}
