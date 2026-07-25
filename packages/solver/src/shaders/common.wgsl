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

// Manning's n for a film too thin for a land-cover value to be meaningful. The friction term
// n^2|q|/hf^(7/3) is stiff as hf -> 0; raising n there is the standard damping, and it is applied
// through the denominator (semi-implicit) so it can never reverse the sign of q.
const N_SHALLOW: f32 = 0.10;
const H_SHALLOW: f32 = 0.03;

struct SimParams {
  nx: u32,
  ny: u32,
  dx: f32,          // metres. dy == dx by construction; the bundle spec forbids anisotropy.
  dt: f32,
  theta: f32,       // de Almeida flux weighting. 1.0 recovers plain Bates.
  nManning: f32,    // uniform for now; becomes a per-cell LUT lookup at M5.
  hDry: f32,        // wet/dry threshold, metres. 2e-4 for rain-on-grid.
  froudeClamp: u32, // 0 disables, for isolating the clamp's effect in benchmarks.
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

// Depth-varying roughness. Below H_SHALLOW a film behaves nothing like open-channel flow, and the
// land-cover n makes the friction term explode rather than damp.
fn manningAt(hf: f32, nBase: f32) -> f32 {
  return select(nBase, N_SHALLOW, hf < H_SHALLOW);
}
