# ADR 0009 — DEM source priority, and why the global path is not GLO-30 alone

**Status:** accepted, 2026-07-25. Supersedes the planning assumption that Copernicus GLO-30 is the
default elevation source.

## Context

The single most damaging thing this project can do is route water over a **surface** model. On a DSM,
roofs become closed depressions that pond forever, tree canopy over a road becomes a linear dam, and
flow accumulation fragments into thousands of spurious sinks. In São Paulo's Tietê/Tamanduateí
floodplain the relief that drives flooding is a few metres, while GLO-30's built-up bias is around
1.6 m — **the error is the same order as the signal.**

**Copernicus GLO-30 is a DSM** (TanDEM-X). It is the best-specified, easiest-to-access free global
DEM, it needs no API key, and it is the wrong product for hydraulics unless that is stated out loud.

## Reachability, measured 2026-07-25

| Source | Type | Result |
|---|---|---|
| **ANADEM v1** `https://metadados.snirh.gov.br/files/anadem_v1_tiles/anadem_v1_{MGRS}.tif` | **bare earth**, 30 m, South America | ✅ HTTP 206, `accept-ranges: bytes`, valid TIFF, **no key**. Tile `23K` (São Paulo) is 2.05 GB |
| **Copernicus GLO-30** `s3://copernicus-dem-30m` | **DSM**, 30 m, global | ✅ HTTP 206 on the São Paulo tile, no key |
| **GEDTM30 30 m** `s3.opengeohub.org/global/dtm/v1.2/…` | bare earth, 30 m, global, CC-BY-4.0 | ❌ **HTTP 500 on all five keys probed** — the whole bucket, not one object. Unavailable |
| **GEDTM30 120 m** Zenodo 15689805 | bare earth, 120 m, global, CC-BY-4.0 | ✅ HTTP 206 range reads on a 19.3 GB **BigTIFF** — usable via `/vsicurl/` windowed reads |
| **ESA WorldCover v200** `s3://esa-worldcover` | land cover, 10 m | ✅ HTTP 206, no key |
| **GeoSampa LiDAR** `downloadArquivo.aspx` | bare earth, 0.5 m, São Paulo | ❌ **WAF-blocked** (PRODAM "Requisicao Bloqueada"); with a browser UA it 301s to an HTML page. Vector WFS is fine — see ADR 0010 |

## Decision

The resolver is a **priority chain, expressed as data not code**, in `py/climatesim/sources/resolver.py`:

1. **Local high-resolution LiDAR** where a city publishes it (São Paulo: GeoSampa MDT, mirrored once).
2. **ANADEM** for South America — bare earth, 30 m, verified reachable. Cuts mean bias against
   reference from 9.6 m (GLO-30) to 1.5 m; FABDEM scores 2.16 m in the same comparison.
3. **GEDTM30 30 m** for the rest of the world, *once the bucket returns*. `sources/gedtm30.py`
   ships with a reachability probe and is wired into `just probe-sources`.
4. **GEDTM30 120 m** via Zenodo as a global bare-earth fallback — screening tier only, and labelled
   as such. 120 m cannot resolve a street, but it is bare earth, which matters more than resolution
   for the question "does this basin fill".
5. **Copernicus GLO-30** last, and only with `quality.demType: "dsm"`.

**Two normative manifest fields make this visible rather than tribal knowledge:**

```jsonc
"quality":      { "demType": "dtm" | "dsm" | "dsm-corrected", … }
"capabilities": { "bareEarth": true | false, … }
```

**`bareEarth: false` forces the amber banner and degrades the depth legend from metres to the
qualitative ankle/knee/waist scale**, through the same escalation mechanism used for the Froude
validity envelope. `fidelityTier` does not cover this: screening-vs-full is a *resolution* claim,
DSM-vs-DTM is a *correctness* claim, and roofs-as-lakes is not a resolution artefact.

## Consequences

- M1's São Paulo slice uses **ANADEM**, not GLO-30. One extra source implementation, and it removes
  eleven weeks of running on a surface model.
- ANADEM is **EPSG:4674 (SIRGAS 2000)**, not WGS 84. SIRGAS 2000 agrees with WGS 84 to well under a
  metre, so this is a metadata correctness issue rather than a positional one — but
  `raster/vertical_datum.py` raises on unknown datums, so it must be registered explicitly.
- ANADEM tiles are ~2 GB. Windowed `/vsicurl/` reads only; never download a whole tile.
- **FABDEM is refused outright.** CC BY-NC-SA is both non-commercial *and* share-alike, and
  share-alike infects derivatives — including every bundle we would publish.
- `just probe-sources` re-runs every reachability check above and prints a table. Run it before
  blaming your own code for a missing layer.

## Revisit trigger

If `s3.opengeohub.org` comes back, GEDTM30 30 m becomes the global default at priority 3 and this
ADR gets a superseding entry. Until then the honest global story is "bare earth at 120 m, or 30 m
surface model clearly labelled as such" — and the UI says so.
