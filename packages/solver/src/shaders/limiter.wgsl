// Mei positivity limiter (Mei, Decaudin & Hu 2007), the one idea worth taking from the graphics
// literature wholesale.
//
// Momentum is solved per face with no knowledge of how much water the cell actually holds, so a
// cell can be asked to export more volume than it has. Left alone that drives h negative, and a
// negative depth in hf^(7/3) produces a NaN that propagates across the whole domain within a few
// steps. Rather than clamping h afterwards — which silently manufactures water — we scale a cell's
// outflows down so the export is exactly affordable:
//
//   K = min(1, V_cell / (sum of outflow volumes * dt))
//
// Continuity then scales each face by the K of its DONOR cell, so the pair of cells either side of
// a face always agree on how much crossed it. That is what keeps the scheme conservative to machine
// precision instead of merely approximately.

@group(0) @binding(0) var<storage, read>       h:  array<f32>;
@group(0) @binding(1) var<storage, read>       qx: array<f32>;
@group(0) @binding(2) var<storage, read>       qy: array<f32>;
@group(0) @binding(3) var<storage, read_write> k:  array<f32>;
@group(0) @binding(4) var<storage, read>       clock: Clock;
@group(0) @binding(5) var<uniform>             p:  SimParams;

@compute @workgroup_size(8, 8)
fn limiterK(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }

  let cell = cellIndex(i, j, p.nx);

  // Only faces carrying water AWAY from this cell count. The east face exports when qx > 0; the
  // west face — which belongs to cell (i-1,j) — exports from us when its flux is negative.
  let east = qx[cell];
  let south = qy[cell];
  let west = select(0.0, qx[cellIndex(i - 1u, j, p.nx)], i > 0u);
  let north = select(0.0, qy[cellIndex(i, j - 1u, p.nx)], j > 0u);

  let outflow = max(east, 0.0) + max(south, 0.0) + max(-west, 0.0) + max(-north, 0.0);

  // q is unit-width discharge (m^2/s), so the volume crossing a face of width dy in dt is q*dy*dt,
  // and the cell holds h*dx*dy. The dy cancels, leaving depth against q*dt/dx.
  if (outflow <= 0.0) {
    k[cell] = 1.0;
    return;
  }
  k[cell] = min(1.0, h[cell] * p.dx / (outflow * clock.dt));
}
