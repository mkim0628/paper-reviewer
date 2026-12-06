import pytest

from paper_reviewer.arxiv_id import parse_arxiv_id


@pytest.mark.parametrize(
    "inp,base,ver",
    [
        ("2309.06180", "2309.06180", None),
        ("arXiv:2309.06180v2", "2309.06180", 2),
        ("https://arxiv.org/abs/2309.06180", "2309.06180", None),
        ("https://arxiv.org/abs/2309.06180v3", "2309.06180", 3),
        ("https://arxiv.org/pdf/2309.06180.pdf", "2309.06180", None),
        ("http://www.arxiv.org/pdf/2309.06180v1", "2309.06180", 1),
        ("https://arxiv.org/html/2312.00752v2", "2312.00752", 2),
        ("https://arxiv.org/abs/2309.06180?context=cs", "2309.06180", None),
        ("hep-th/9901001", "hep-th/9901001", None),
        ("https://arxiv.org/abs/hep-th/9901001v2", "hep-th/9901001", 2),
        ("1512.03385", "1512.03385", None),
    ],
)
def test_parse(inp, base, ver):
    a = parse_arxiv_id(inp)
    assert (a.base, a.version) == (base, ver)


def test_slug_and_urls():
    a = parse_arxiv_id("hep-th/9901001v2")
    assert a.slug == "hep-th_9901001"
    assert a.pdf_url == "https://arxiv.org/pdf/hep-th/9901001v2"


@pytest.mark.parametrize("bad", ["", "hello", "https://example.com/abs/2309.06180x", "23.1"])
def test_bad(bad):
    with pytest.raises(ValueError):
        parse_arxiv_id(bad)
