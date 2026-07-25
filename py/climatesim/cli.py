"""The `csim` command line.

Subcommands land as the milestones do:
    probe     M0   — reachability of every source on the critical path
    prepare   M1   — bbox -> a versioned .csb bundle
    validate  M4   — schema + checksums + physical invariants
    inspect   M4   — human-readable summary of an existing bundle
    fetch     M6   — one-time source mirroring (GeoSampa LiDAR work list)
"""

from __future__ import annotations

import sys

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


def main() -> int:
    app()
    return 0


if __name__ == "__main__":
    sys.exit(main())
