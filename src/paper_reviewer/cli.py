from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, select_autoescape

from .fetch import fetch_paper
from .parse import extract_figures

TEMPLATES = Path(__file__).parent / "render" / "templates"


def cmd_fetch(args) -> int:
    p = fetch_paper(args.url, refresh=args.refresh)
    print(f"{p.meta.arxiv_id}: {p.meta.title}\n  authors : {', '.join(p.meta.authors[:6])}"
          f"{' …' if len(p.meta.authors) > 6 else ''}\n  license : {p.meta.license}\n  pdf     : {p.pdf_path}")
    return 0


def cmd_extract(args) -> int:
    p = fetch_paper(args.url, refresh=args.refresh)
    fig_dir = p.dir / "figures"
    if fig_dir.exists():
        shutil.rmtree(fig_dir)
    figs = extract_figures(p.pdf_path, fig_dir, dpi=args.dpi)
    (p.dir / "figures.json").write_text(
        json.dumps([f.to_json() for f in figs], ensure_ascii=False, indent=2)
    )
    out = Path(args.out) / p.meta.arxiv_id.replace("/", "_")
    out.mkdir(parents=True, exist_ok=True)
    if (out / "figures").exists():
        shutil.rmtree(out / "figures")
    shutil.copytree(fig_dir, out / "figures")
    env = Environment(loader=FileSystemLoader(TEMPLATES), autoescape=select_autoescape(["j2", "html"]))
    html = env.get_template("figures_preview.html.j2").render(meta=p.meta, figures=figs)
    (out / "figures_preview.html").write_text(html)
    n_warn = sum(1 for f in figs if f.warnings)
    print(f"{len(figs)} items ({n_warn} with warnings) -> {out / 'figures_preview.html'}")
    for f in figs:
        flag = f"  ⚠ {'; '.join(f.warnings)}" if f.warnings else ""
        print(f"  p{f.page:<3} {f.label:<14}{flag}")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="paper-reviewer")
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch", help="download metadata + PDF into the cache")
    f.add_argument("url")
    f.add_argument("--refresh", action="store_true")
    f.set_defaults(fn=cmd_fetch)
    e = sub.add_parser("extract", help="extract figures/tables and write a preview page")
    e.add_argument("url")
    e.add_argument("--refresh", action="store_true")
    e.add_argument("--dpi", type=int, default=250)
    e.add_argument("--out", default="out")
    e.set_defaults(fn=cmd_extract)
    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
