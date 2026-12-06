"""Parse arXiv identifiers out of URLs / bare ids."""
from __future__ import annotations

import re
from dataclasses import dataclass

_NEW = r"\d{4}\.\d{4,5}"
_OLD = r"[a-z\-]+(?:\.[A-Za-z]{2})?/\d{7}"
_ID_RE = re.compile(rf"(?P<id>{_NEW}|{_OLD})(?:v(?P<ver>\d+))?", re.IGNORECASE)
_URL_RE = re.compile(
    rf"^(?:https?://)?(?:www\.|export\.|ar5iv\.(?:labs\.)?)?(?:arxiv\.org|ar5iv\.org)"
    rf"/(?:abs|pdf|html|format)/(?P<rest>.+?)(?:\.pdf)?/?(?:[?#].*)?$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ArxivId:
    base: str  # e.g. "2309.06180" or "hep-th/9901001"
    version: int | None = None

    @property
    def full(self) -> str:
        return f"{self.base}v{self.version}" if self.version else self.base

    @property
    def slug(self) -> str:
        """Filesystem-safe name (no version, no slash)."""
        return self.base.replace("/", "_")

    @property
    def abs_url(self) -> str:
        return f"https://arxiv.org/abs/{self.full}"

    @property
    def pdf_url(self) -> str:
        return f"https://arxiv.org/pdf/{self.full}"


def parse_arxiv_id(text: str) -> ArxivId:
    s = text.strip()
    s = re.sub(r"^arxiv:\s*", "", s, flags=re.IGNORECASE)
    m = _URL_RE.match(s)
    if m:
        s = m.group("rest")
    m = _ID_RE.fullmatch(s)
    if not m:
        raise ValueError(f"Cannot parse arXiv id from: {text!r}")
    ver = m.group("ver")
    return ArxivId(base=m.group("id"), version=int(ver) if ver else None)
