// One-time precomputation of the per-face bed differences.
//
// This is the only pass that is allowed to touch `z`, and it runs once per bundle load. Everything
// downstream reads dzx/dzy and never sees an absolute elevation again (docs/adr/0003).
//
// The differences are EXACT in fp32. By Sterbenz's lemma, a - b is computed without rounding
// whenever b/2 <= a <= 2b, and adjacent urban cells always satisfy that once the per-tile datum has
// been subtracted. So there is nothing to gain by shipping dzx/dzy in the bundle — a GPU-computed
// value is bit-identical to a transmitted one, and we save ~33 MB of wire at 2048^2.

@group(0) @binding(0) var<storage, read>       z:   array<f32>;
@group(0) @binding(1) var<storage, read_write> dzx: array<f32>;
@group(0) @binding(2) var<storage, read_write> dzy: array<f32>;
@group(0) @binding(3) var<uniform>             p:   SimParams;

@compute @workgroup_size(8, 8)
fn initFaces(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }

  let cell = cellIndex(i, j, p.nx);
  let zSelf = z[cell];

  // Domain-edge faces have no neighbour, so the bed difference is LINEARLY EXTRAPOLATED from the
  // face inside it rather than zeroed. A wall ignores this (momentum forces q = 0 outright), but a
  // transmissive outflow boundary needs it: the outflow is driven by the bed slope continuing past
  // the edge, and a zero there would stand the water up against an invisible step.
  if (i + 1u < p.nx) {
    dzx[cell] = zSelf - z[cellIndex(i + 1u, j, p.nx)];
  } else if (i > 0u) {
    let inner = cellIndex(i - 1u, j, p.nx);
    dzx[cell] = z[inner] - zSelf;
  } else {
    dzx[cell] = 0.0;
  }

  if (j + 1u < p.ny) {
    dzy[cell] = zSelf - z[cellIndex(i, j + 1u, p.nx)];
  } else if (j > 0u) {
    let inner = cellIndex(i, j - 1u, p.nx);
    dzy[cell] = z[inner] - zSelf;
  } else {
    dzy[cell] = 0.0;
  }
}
