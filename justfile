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

# ---------------------------------------------------------------- pipeline
#
# bbox -> a versioned csb/0 bundle -> a headless, mass-checked storm over it.
# The M1 slice: `just prepare --preset sao-paulo` then `just sim bundles/sao-paulo-anadem-10m.csb`.

# Build a terrain bundle. Pass `--preset sao-paulo` or `--bbox W,S,E,N`; see `csim prepare --help`.
prepare *ARGS:
    uv run --project py csim prepare {{ARGS}}

# Re-check an existing bundle: schema, checksums, identity, physical invariants.
validate BUNDLE:
    uv run --project py csim validate {{BUNDLE}}

# One-screen summary of a bundle.
inspect BUNDLE:
    uv run --project py csim inspect {{BUNDLE}}

# Rain over a prepared bundle, headlessly, with the mass ledger asserted.
# Flags: --rain mm/h, --minutes N, --drain N, --open east,south. Defaults: 70 mm/h x 60 min.
sim BUNDLE *ARGS:
    node bench/sim.ts {{BUNDLE}} {{ARGS}}

# Same, under Deno/wgpu — the second WGSL implementation.
sim-deno BUNDLE *ARGS:
    deno run --allow-read --allow-env bench/sim.ts {{BUNDLE}} {{ARGS}}

# Run the storm AND open a local 3D replay of it (writes <bundle>.replay.html next to the bundle).
# The replay is self-contained: it works from file://, offline, no server. Sim flags pass through.
view BUNDLE *ARGS:
    node bench/sim.ts {{BUNDLE}} {{ARGS}} --export {{BUNDLE}}.frames.json --pois tools/pois/sao-paulo.json
    node tools/viewer/build.mjs {{BUNDLE}}.frames.json {{BUNDLE}}.replay.html
    open {{BUNDLE}}.replay.html

# ---------------------------------------------------------------- data

# Reachability of every dataset on the critical path. Run this before blaming your own code
# for a missing layer — several of these sources have already changed under us.
probe-sources:
    uv run --project py csim probe
