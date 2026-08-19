"""The `csim` command line.

Subcommands land as the milestones do:
    probe     M0      — reachability of every source on the critical path
    prepare   M1b     — bbox -> a versioned csb/0 bundle
    compare   M7-lite — characterise simulated peak depth against GeoSampa flood references
    validate  M1b     — schema + checksums + identity + physical invariants (csb/0 scope)
    inspect   M1b     — human-readable summary of an existing bundle
    fetch     M9      — one-time source mirroring (GeoSampa LiDAR work list)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import typer

from climatesim.sources import probe as probe_mod

app = typer.Typer(
    name="csim",
    help="Prepare terrain bundles for the climate simulator.",
    no_args_is_help=True,
    add_completion=False,
)


@app.callback()
def _root() -> None:
    """Keeps typer in multi-command mode.

    Without a callback, typer collapses a single-command app into a bare command and `csim probe`
    becomes an unexpected argument. Every subcommand below would break the CLI surface as it lands.
    """


@app.command()
def probe(
    timeout: float = typer.Option(45.0, help="Per-request timeout in seconds."),
) -> None:
    """Check every data source on the critical path and print a table.

    Exits non-zero if a source that is *expected* to work does not. Sources with a known outage
    (recorded in an ADR) are reported but do not fail the command — that way this stays useful as a
    daily check rather than something everyone learns to ignore.
    """
    results = probe_mod.run_all(timeout=timeout)
    width = max(len(r.probe.key) for r in results)
    unexpected = 0

    for result in results:
        expected_broken = result.probe.known_broken is not None
        if result.ok:
            mark, colour = "OK  ", typer.colors.GREEN
        elif expected_broken:
            mark, colour = "DOWN", typer.colors.YELLOW
        else:
            mark, colour = "FAIL", typer.colors.RED
            unexpected += 1

        status = result.status if result.status is not None else "---"
        typer.secho(f"{mark} ", fg=colour, nl=False)
        typer.echo(f"{result.probe.key.ljust(width)}  {str(status).ljust(3)}  {result.detail}")
        typer.secho(f"     {result.probe.what}", fg=typer.colors.BRIGHT_BLACK)
        if expected_broken and not result.ok:
            typer.secho(f"     known: {result.probe.known_broken}", fg=typer.colors.BRIGHT_BLACK)
        elif expected_broken and result.ok:
            typer.secho(
                "     NOTE: this source was recorded as broken and is now working — "
                "check the ADR revisit trigger.",
                fg=typer.colors.CYAN,
            )

    if unexpected:
        typer.secho(f"\n{unexpected} source(s) unexpectedly unavailable.", fg=typer.colors.RED)
        raise typer.Exit(1)
    typer.secho("\nAll expected sources reachable.", fg=typer.colors.GREEN)


@app.command()
def prepare(
    preset: str | None = typer.Option(
        None, help="Named study area. Known: sao-paulo, sao-paulo-aricanduva."
    ),
    bbox: str | None = typer.Option(
        None, help="west,south,east,north in lon/lat degrees (EPSG:4326)."
    ),
    dx: float = typer.Option(10.0, help="Cell size in metres. 10 is the honest floor for 30 m sources."),
    source: str = typer.Option(
        "auto", help="anadem | gedtm30 | synthetic | auto (ANADEM in South America, else GEDTM30)."
    ),
    out: Path = typer.Option(Path("bundles"), help="Directory the bundle is written into."),
    name: str | None = typer.Option(None, help="Bundle name; default derived from preset/source/dx."),
    force: bool = typer.Option(False, help="Overwrite an existing bundle of the same name."),
) -> None:
    """Build a terrain bundle: fetch -> reproject -> condition -> quantise -> package -> validate."""
    from climatesim.prepare import PRESETS, PrepareRequest
    from climatesim.prepare import prepare as run_prepare
    from climatesim.sources.resolver import Refusal

    if (preset is None) == (bbox is None):
        typer.secho("exactly one of --preset or --bbox is required", fg=typer.colors.RED)
        raise typer.Exit(2)
    if preset is not None:
        if preset not in PRESETS:
            typer.secho(f"unknown preset {preset!r}; known: {', '.join(sorted(PRESETS))}",
                        fg=typer.colors.RED)
            raise typer.Exit(2)
        area = PRESETS[preset]
    else:
        area = _parse_bbox(bbox)  # type: ignore[arg-type]

    request = PrepareRequest(
        bbox=area,
        dx=dx,
        source=source,
        out_dir=out,
        name=name or f"{preset or 'bbox'}-{source}-{dx:g}m",
        force=force,
    )
    try:
        bundle_dir = run_prepare(request, log=typer.echo)
    except Refusal as exc:
        typer.secho(f"REFUSED: {exc}", fg=typer.colors.RED)
        raise typer.Exit(1) from None

    _run_validation(bundle_dir)
    typer.secho(f"\nnext: just sim {bundle_dir}", fg=typer.colors.CYAN)


@app.command()
def compare(
    frames: Path = typer.Argument(help="Path to a frames-export JSON."),
    cache: Path = typer.Option(Path("data/geosampa"), help="Directory for cached GeoSampa layers."),
    refresh: bool = typer.Option(False, help="Re-fetch WFS layers even when cached."),
) -> None:
    """Characterise a peak-depth export against official GeoSampa flood references."""
    from climatesim.validate import geosampa

    try:
        sim = geosampa.load_sim(frames)
        ny, nx = sim.hmax.shape
        bbox = (sim.west, sim.north - ny * sim.dx, sim.west + nx * sim.dx, sim.north)

        typer.secho("fetching GeoSampa mancha TR-25 polygons...", fg=typer.colors.BRIGHT_BLACK)
        mancha_gdf = geosampa.fetch_wfs_layer(
            "mancha_inundacao_25",
            bbox,
            cache,
            refresh=refresh,
            # ge_poligono is the geometry attribute: GeoServer OMITS geometry from the payload
            # unless the propertyName list names it explicitly.
            properties=["ge_poligono", "cd_identificador", "qt_profundidade_maxima"],
        )
        typer.secho("fetching GeoSampa alagamento points...", fg=typer.colors.BRIGHT_BLACK)
        points = geosampa.fetch_wfs_layer(
            "risco_ocorrencia_alagamento", bbox, cache, refresh=refresh
        )
        mancha = geosampa.rasterize_mancha(mancha_gdf, sim)
        metrics = geosampa.compare(sim, mancha, points)
        typer.echo(geosampa.render_report(metrics))

        metrics_path = Path(str(frames) + ".compare.json")
        metrics_path.write_text(json.dumps(metrics, indent=2) + "\n")
    except (OSError, ValueError, KeyError, geosampa.httpx.HTTPError) as exc:
        typer.secho(f"compare failed: {exc}", fg=typer.colors.RED)
        raise typer.Exit(1) from None

    typer.secho(f"\nwrote metrics JSON: {metrics_path}", fg=typer.colors.CYAN)


@app.command()
def validate(bundle: Path = typer.Argument(help="Path to a .csb bundle directory.")) -> None:
    """Check a bundle against the spec: schema, checksums, identity, physical invariants."""
    _run_validation(bundle)


@app.command()
def inspect(bundle: Path = typer.Argument(help="Path to a .csb bundle directory.")) -> None:
    """Print a one-screen human-readable summary of a bundle."""
    from climatesim.bundle.validate import summarise

    typer.echo(summarise(bundle))


def _run_validation(bundle: Path) -> None:
    from climatesim.bundle.validate import validate_bundle

    report = validate_bundle(bundle)
    for c in report.checks:
        mark, colour = ("PASS", typer.colors.GREEN) if c.ok else ("FAIL", typer.colors.RED)
        typer.secho(f"{mark} ", fg=colour, nl=False)
        typer.echo(c.name + (f"  — {c.detail}" if c.detail and not c.ok else ""))
    if not report.ok:
        typer.secho("\nbundle INVALID", fg=typer.colors.RED)
        raise typer.Exit(1)
    typer.secho("\nbundle valid", fg=typer.colors.GREEN)


def _parse_bbox(text: str):
    from climatesim.crs import Bbox

    try:
        west, south, east, north = (float(part) for part in text.split(","))
        return Bbox(west=west, south=south, east=east, north=north)
    except ValueError as exc:
        typer.secho(f"bad --bbox {text!r}: {exc}", fg=typer.colors.RED)
        raise typer.Exit(2) from None


def main() -> int:
    app()
    return 0


if __name__ == "__main__":
    sys.exit(main())
