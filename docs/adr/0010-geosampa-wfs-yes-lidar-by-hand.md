# ADR 0010 — GeoSampa: the vector API is a first-class source; the LiDAR download is not

**Status:** accepted, 2026-07-25

## Context

Planning assumed GeoSampa was uniformly awkward: no REST API, an ASPX download endpoint needing a
backslash percent-encoded as `%5C`, no bulk archive, and roughly 1,390 separate HTTP downloads for a
400 km² area of interest. Probing it directly on 2026-07-25 split that assessment cleanly in two.

## What was measured

**The raster/LAZ download path is worse than assumed — it is blocked, not merely tedious.**

```
GET download.geosampa.prefeitura.sp.gov.br/PaginasPublicas/downloadArquivo.aspx
    ?orig=DownloadMDTLAZ&arq=MDT_2017%5C2342-363.laz&arqTipo=LAZ
→ 385 B: "Requisicao Bloqueada … Codigo de Bloqueio" (PRODAM WAF)
```

With a browser User-Agent and a Referer it returns 301 and then an HTML page — never a LAZ. This is
a WAF decision, not a URL-construction mistake. Automated bulk ingest is not available.

**The vector API is fully scriptable, unauthenticated, and much richer than expected.**
`http://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs` answers WFS 2.0 GetCapabilities
and GetFeature with `outputFormat=application/json`, in EPSG:31983, with `bbox` filtering:

| Layer | `numberMatched` | Why it matters |
|---|---|---|
| `mancha_inundacao_5` / `_25` / `_100` | 198,488 / 304,724 / **424,765** | **Official FCTH-modelled flood depth surfaces at 5/25/100-year return periods.** Polygons of ~20–130 m² carrying `qt_elevacao`, `qt_cota_inundacao`, **`qt_profundidade_maxima`** (observed range 0.01–7.29 m), `qt_tempo_retorno`, `nm_bacia_hidrografica`. `sg_fonte_original: FCTH`, `dt_atualizacao: 2024-08-23` |
| `reservatorio_amortecimento` | 72 | Piscinões with **`qt_volume_maximo_capacidade`**, `tx_tipo_esvaziamento`, `tx_monitoramento_tempo_real` |
| `drenagem` | 28,117 | Drainage centrelines with `nm_tipo_curso_hidrografia`. **No diameters, no invert levels** |
| `quadricula_folha_mdt_mds_2020` | 5,401 | The LiDAR tile index — `cd_quadricula` (e.g. `3212-341`), `an_levantamento`, `tx_levantamento` |
| `risco_ocorrencia_alagamento` | 192 | Historical street-ponding points |

## Decisions

**1. `sources/geosampa_wfs.py` is a first-class, automated source.** Tile enumeration, drainage
lines, piscinão geometry and capacity, and the flood-hazard reference all come from WFS with bbox
filters. No scraping, no session handling, no articulação shapefile download.

**2. LiDAR acquisition is an explicit manual-mirror step, quarantined behind `csim fetch`.**
`lidar/tiles.py` enumerates the tile ids we need from WFS and emits a work list; a human fetches
them through a browser once; `lidar/mirror.py` validates and indexes what landed. **The `prepare`
path never touches GeoSampa.** M1b hand-fetches ~10 tiles for one Aricanduva sub-area in week 3 —
enough to answer "is 2 m categorically better than 30 m" without building the mirror machinery.

**3. `drenagem` carrying no diameters or inverts settles the drainage question.** A 1D–2D SWMM
coupling would require inventing a pipe network, which is fabricated precision — the worst failure
mode available to this project. The road-restricted capacity-limited sink is not a shortcut; given
the published data it is the only defensible option. Recorded here so the question is answered once.

**4. `mancha_inundacao` becomes the primary model-to-model validation target (M11), replacing
"run SFINCS yourself" as the first cross-check.** It is free, authoritative, matched to return
periods our IDF curve already produces, and it ships depths rather than just extents.

**The caveat is not optional and must appear wherever a comparison is shown.** These are *inundação*
manchas — watercourse overflow, modelled by FCTH for the Plano Diretor de Drenagem — whereas this
simulator models *alagamento*, pluvial street ponding from drainage failure. They are different
mechanisms. Agreement is expected only where they overlap; disagreement in purely pluvial locations
is information, not a defect. Comparing them without saying this would be validation theatre of a
more sophisticated kind than the usual sort.

## Open, and asked of GeoSampa on day 1

- The reuse licence. Metadata says access is `semRestricoes` but that use is "governed by formal
  licensing terms" without naming them. **Blocks redistributing derived tiles, not local use** — so
  no GeoSampa-derived fixture is committed until this is answered.
- Whether the WAF block on `downloadArquivo.aspx` can be lifted for research use, or whether
  browser-assisted download is the intended path.
- Whether a 0.5 m raster product exists, or only LAZ. We plan for LAZ.

Note the vertical datum question, which planning treated as a blocker, is **not** one for pluvial
routing: only relative elevation within a tile matters, and ADR 0003 keeps absolute elevation out of
solver arithmetic entirely. It gates multi-source mosaics and the coastal milestone. M6 does not
wait on it.
