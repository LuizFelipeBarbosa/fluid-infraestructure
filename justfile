# climate-simulator — the only entrypoint anyone needs to memorise.
# `just` with no arguments lists everything.

_default:
    @just --list

# ---------------------------------------------------------------- setup

# Install both toolchains from scratch.
setup: setup-js setup-py
    @echo "OK. Now run: just bench hello"

setup-js:
    pnpm install
    @# npm 11 blocks postinstall scripts by default and the Dawn binary is placed by one.
    @# Without this, `webgpu` imports but has no native backend.
    -npm approve-scripts webgpu

setup-py:
    uv python pin 3.13
    uv sync --project py

# ---------------------------------------------------------------- bench
#
# Every physics claim this project makes is a bench case. They run headlessly
# under two independent WGSL implementations (Deno/wgpu and Node/Dawn) so they
# can run in CI with no browser and no GPU vendor lock-in.

# Run a bench case under BOTH runtimes. This is the gate.
bench CASE:
    @echo "=== {{CASE}} :: Deno (wgpu) ==="
    deno run --allow-read --allow-env --allow-net bench/run.ts {{CASE}}
    @echo "=== {{CASE}} :: Node (Dawn) ==="
    node bench/node.ts {{CASE}}

# Run a bench case under one runtime only (faster inner loop).
bench-deno CASE:
    deno run --allow-read --allow-env --allow-net bench/run.ts {{CASE}}
bench-node CASE:
    node bench/node.ts {{CASE}}

# Tier 0: machine-precision invariants. If these fail, nothing downstream is valid.
tier0: (bench "tier0")

# ---------------------------------------------------------------- checks

check: typecheck test check-boundaries

typecheck:
    pnpm exec tsc -b

test:
    pnpm exec vitest run

# B1: the solver must not import three.js or touch the DOM.
# bench/ must not contain .wgsl — a copied shader means the benchmarks validate a fork.
check-boundaries:
    @! grep -rlE "\bfrom ['\"]three|document\.|window\." packages/solver/src 2>/dev/null \
      || (echo "FAIL: packages/solver leaked a DOM or three.js dependency" && exit 1)
    @! find bench -name '*.wgsl' -print -quit | grep -q . \
      || (echo "FAIL: bench/ contains a .wgsl file — it must import the shipping shaders" && exit 1)
    @echo "PASS: architectural boundaries intact"

# ---------------------------------------------------------------- data

# Reachability of every dataset on the critical path. Run this before blaming your own code
# for a missing layer — several of these sources have already changed under us.
probe-sources:
    uv run --project py csim probe
