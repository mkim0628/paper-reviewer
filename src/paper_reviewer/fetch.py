"""Fetch arXiv metadata + PDF with an on-disk cache."""
from __future__ import annotations

import json
import os
import time
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from pathlib import Path

import httpx

from .arxiv_id import ArxivId, parse_arxiv_id

ATOM = {"a": "http://www.w3.org/2005/Atom", "arxiv": "http://arxiv.org/schemas/atom"}
UA = "paper-reviewer/0.1 (personal research tool)"


def cache_root() -> Path:
    return Path(os.environ.get("PAPER_REVIEWER_CACHE", "cache")).resolve()


@dataclass
class PaperMeta:
    arxiv_id: str
    version: int | None
    title: str
    authors: list[str]
    abstract: str
    published: str
    updated: str
    categories: list[str]
    license: str | None
    abs_url: str
    pdf_url: str
    extra: dict = field(default_factory=dict)


@dataclass
class Paper:
    meta: PaperMeta
    dir: Path
    pdf_path: Path


def _get(client: httpx.Client, url: str, retries: int = 4) -> httpx.Response:
    last: Exception | None = None
    for i in range(retries):
        try:
            r = client.get(url, follow_redirects=True)
            if r.status_code == 429 or r.status_code >= 500:
                raise httpx.HTTPStatusError(f"{r.status_code}", request=r.request, response=r)
            r.raise_for_status()
            return r
        except (httpx.HTTPError, httpx.TransportError) as e:
            last = e
            time.sleep(2**i)
    raise RuntimeError(f"GET {url} failed: {last}")


def fetch_metadata(client: httpx.Client, aid: ArxivId) -> PaperMeta:
    r = _get(client, f"https://export.arxiv.org/api/query?id_list={aid.full}")
    root = ET.fromstring(r.text)
    e = root.find("a:entry", ATOM)
    if e is None or e.find("a:title", ATOM) is None or "Error" in (e.findtext("a:title", "", ATOM) or ""):
        raise ValueError(f"arXiv has no entry for {aid.full}")
    clean = lambda t: " ".join((t or "").split())
    lic = None
    for link in e.findall("a:link", ATOM):
        if link.get("rel") == "license":
            lic = link.get("href")
    return PaperMeta(
        arxiv_id=aid.base,
        version=aid.version,
        title=clean(e.findtext("a:title", "", ATOM)),
        authors=[clean(a.findtext("a:name", "", ATOM)) for a in e.findall("a:author", ATOM)],
        abstract=clean(e.findtext("a:summary", "", ATOM)),
        published=e.findtext("a:published", "", ATOM),
        updated=e.findtext("a:updated", "", ATOM),
        categories=[c.get("term", "") for c in e.findall("a:category", ATOM)],
        license=lic,
        abs_url=aid.abs_url,
        pdf_url=aid.pdf_url,
    )


def fetch_paper(url_or_id: str, *, refresh: bool = False) -> Paper:
    aid = parse_arxiv_id(url_or_id)
    d = cache_root() / (aid.slug + (f"v{aid.version}" if aid.version else ""))
    d.mkdir(parents=True, exist_ok=True)
    meta_p, pdf_p = d / "meta.json", d / "paper.pdf"

    if not refresh and meta_p.exists() and pdf_p.exists() and pdf_p.stat().st_size > 0:
        meta = PaperMeta(**json.loads(meta_p.read_text()))
        return Paper(meta, d, pdf_p)

    with httpx.Client(headers={"User-Agent": UA}, timeout=60) as client:
        meta = fetch_metadata(client, aid)
        r = _get(client, aid.pdf_url)
        if not r.content.startswith(b"%PDF"):
            raise RuntimeError("Downloaded file is not a PDF")
        pdf_p.write_bytes(r.content)
    meta_p.write_text(json.dumps(asdict(meta), ensure_ascii=False, indent=2))
    return Paper(meta, d, pdf_p)
