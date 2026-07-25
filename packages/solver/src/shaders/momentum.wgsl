// Momentum, Bates/Horritt/Fewtrell (2010) local inertial with the de Almeida (2012) theta stencil.
//
//   q^(n+1) = [ qBar - g * hf * dt * (d(eta)/dx) ] / [ 1 + g*dt*n^2*|q^n| / hf^(7/3) ]
//
//   qBar    = theta*q_face + ((1-theta)/2) * (q_upstream + q_downstream)      (de Almeida)
//   hf      = max(etaA, etaB) - max(zA, zB)                                   (see common.wgsl)
//
// Friction sits in the DENOMINATOR. Explicitly, n^2|q|/hf^(7/3) is stiff as hf -> 0: it oscillates
// and then reverses the sign of the velocity at thin depths. Semi-implicit, it can only ever damp.
//
// The x and y passes share one module and one bind group LAYOUT — they are dispatched with
// different bind groups (dzx/qx versus dzy/qy). The physics helper is written once because it is
// genuinely the same; the index arithmetic is written twice because it genuinely is not.
//
// THE SIGN. `surfaceDelta` returns etaB - etaA, i.e. the numerator of d(eta)/dx in the +axis
// direction. Water higher at A gives a negative delta, so `-g*hf*dt*delta/dx` is positive and flow
// runs A -> B. Lake-at-rest CANNOT catch an error here, because the slope term is identically zero
// in that test. The SWASHES inclined plane is the gate that catches it, which is why one analytic
// case is scheduled on day 3 rather than deferred to M2.

@group(0) @binding(0) var<storage, read>       h:     array<f32>;
@group(0) @binding(1) var<storage, read>       qIn:   array<f32>;
@group(0) @binding(2) var<storage, read_write> qOut:  array<f32>;
@group(0) @binding(3) var<storage, read>       dz:    array<f32>;
@group(0) @binding(4) var<storage, read>       clock: Clock;
@group(0) @binding(5) var<uniform>             p:     SimParams;

// `qIn` and `qOut` are distinct allocations, always. The theta stencil reads the two neighbouring
// faces while writing its own, and neighbouring faces belong to other invocations with no ordering
// guarantee between them.
//
// WebGPU will not let you write this wrong even if you try: binding one buffer as both
// `read-only-storage` and `storage` inside a single synchronisation scope is a validation error in
// both Dawn and wgpu, so an in-place update simply does not execute. The ping-pong is enforced by
// the platform, not merely by convention. `bench/cases/tier0/determinism.ts` asserts that rejection
// still happens. See docs/adr/0007.
fn momentumUpdate(hA: f32, hB: f32, dzFace: f32, qSelf: f32, qPrev: f32, qNext: f32) -> f32 {
  let hf = faceDepth(hA, hB, dzFace);
  if (hf <= p.hDry) { return 0.0; }

  let qBar = p.theta * qSelf + (1.0 - p.theta) * 0.5 * (qPrev + qNext);

  let n = manningAt(hf, p);
  let dt = clock.dt;
  let numerator = qBar - G * hf * dt * surfaceDelta(hA, hB, dzFace) / p.dx;
  let denominator = 1.0 + G * dt * n * n * abs(qSelf) / pow(hf, 7.0 / 3.0);

  var q = numerator / denominator;

  // Froude clamp: |q| <= h^(3/2) * sqrt(g), i.e. Fr <= 1. The local-inertial scheme is documented
  // as invalid above Fr = 1, and smooth asphalt on a steep street can get there. We clamp so the
  // run stays stable, and the diag pass separately FLAGS the cell so the interface can tell the
  // user which parts of the answer left the validated envelope rather than hiding it.
  if (p.froudeClamp != 0u) {
    let qMax = hf * sqrt(G * hf);
    q = clamp(q, -qMax, qMax);
  }
  return q;
}

@compute @workgroup_size(8, 8)
fn momentumX(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }

  let cell = cellIndex(i, j, p.nx);

  // The east face of the last column has no neighbour.
  //
  // Closed: no flux, full stop. Open: a transmissive (zero depth-gradient) outflow — the ghost cell
  // beyond the edge is given the same depth, so the water-surface slope at the face reduces to the
  // extrapolated bed slope and water leaves at whatever rate that drives. Deliberately NOT a
  // normal-depth condition computed from Manning: on the inclined-plane benchmark that would be
  // prescribing the analytic answer at the very boundary we are trying to validate.
  if (i + 1u >= p.nx) {
    if (edgeIsOpen(p.openEdges, EDGE_EAST)) {
      let hA = h[cell];
      qOut[cell] = momentumUpdate(hA, hA, dz[cell], qIn[cell], qIn[cell], qIn[cell]);
    } else {
      qOut[cell] = 0.0;
    }
    return;
  }

  // At the row ends there is no upstream or downstream face to weight against. Falling back to the
  // face's own value is equivalent to theta = 1 there, which is the stable choice — the alternative
  // is inventing a neighbour.
  let qSelf = qIn[cell];
  let qPrev = select(qSelf, qIn[cellIndex(i - 1u, j, p.nx)], i > 0u);
  let qNext = select(qSelf, qIn[cellIndex(i + 1u, j, p.nx)], i + 2u < p.nx);

  qOut[cell] = momentumUpdate(h[cell], h[cellIndex(i + 1u, j, p.nx)], dz[cell], qSelf, qPrev, qNext);
}

@compute @workgroup_size(8, 8)
fn momentumY(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let j = gid.y;
  if (i >= p.nx || j >= p.ny) { return; }

  let cell = cellIndex(i, j, p.nx);

  if (j + 1u >= p.ny) {
    if (edgeIsOpen(p.openEdges, EDGE_SOUTH)) {
      let hA = h[cell];
      qOut[cell] = momentumUpdate(hA, hA, dz[cell], qIn[cell], qIn[cell], qIn[cell]);
    } else {
      qOut[cell] = 0.0;
    }
    return;
  }

  let qSelf = qIn[cell];
  let qPrev = select(qSelf, qIn[cellIndex(i, j - 1u, p.nx)], j > 0u);
  let qNext = select(qSelf, qIn[cellIndex(i, j + 1u, p.nx)], j + 2u < p.ny);

  qOut[cell] = momentumUpdate(h[cell], h[cellIndex(i, j + 1u, p.nx)], dz[cell], qSelf, qPrev, qNext);
}
