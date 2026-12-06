# paper-reviewer

arXiv 링크 → 논문의 **원본 figure/table을 그대로 삽입한 리뷰 문서**(+ 알고리즘 동작을 설명하는 인터랙티브 웹앱).

## 현재 상태

| 마일스톤 | 내용 | 상태 |
|---|---|---|
| M0 | arXiv id 파싱, 메타데이터/PDF fetch, 디스크 캐시, CLI | ✅ |
| M1 | caption 기반 figure/table/algorithm 추출 (+ 의심 crop 경고, 회귀 테스트) | ✅ |
| M2 | 리뷰 생성(LLM, placeholder 방식) + HTML 렌더링 | ⏳ |
| M3 | Trace Player (스케줄링/동작 시각화) | ⏳ |
| M4 | arXiv HTML/LaTeX source 우선 전략, PDF export, 일괄 처리 | ⏳ |

## 사용

```bash
pip install -e .            # Python >= 3.11
paper-reviewer fetch https://arxiv.org/abs/2309.06180
paper-reviewer extract 2309.06180      # cache/<id>/figures/*.png, figures.json, out/<id>/figures_preview.html
pytest                                 # 골든 논문 회귀 테스트 (첫 실행은 네트워크 필요)
```

`PAPER_REVIEWER_CACHE`로 캐시 위치를 바꿀 수 있습니다. 개발용으로 `tools/contact_sheet.py`가 crop을 한 장에 모아 눈으로 확인하게 해줍니다.

## Figure 추출 방식 (`parse/figures.py`)

PDF만으로 동작하는 "전략 C"입니다.

1. `Figure N:` / `Table N.` / `Algorithm N` caption을 찾습니다. 본문 문장("Figure 3 shows …")은 bold/구분자로 구별하고, 한 PDF 블록에 융합된 caption은 줄 단위로 분리합니다.
2. caption에서 위/아래로 영역을 키우다가 **본문 문단, 섹션 제목, 다른 caption, 머리글/바닥글**을 만나면 멈춥니다.
3. 영역 안의 그래픽(래스터 + 벡터 path)과 비본문 텍스트(축 라벨, 표 셀)의 합집합이 bbox입니다. 반복되는 페이지 장식선은 제외합니다.
4. **페이지 단위 배정:** 두 caption이 같은 내용을 가져가지 못하도록 방향 조합을 전수 탐색합니다. 문서 전체에서 확실한 caption들의 투표로 방향 prior(표 caption이 위/아래 중 어느 쪽인지)를 정합니다.
5. 250dpi로 렌더링하고, caption은 텍스트로 따로 저장합니다(문서에서 실제 글자로 조판하기 위해).

경고(`figures.json`의 `warnings`): `no-content-found`, `tiny-region`, `huge-region`, `body-text-inside(n)`, `overlaps:<label>`, `numbering-gap:...`.
**경고가 없다고 정답은 아닙니다.** 리뷰 생성 단계 전에 `figures_preview.html`로 한 번 훑는 것을 권합니다.

## 알려진 한계

- 하위 표마다 문장형 sub-caption이 끼어 있는 복합 표(예: Llama 2 Table 9)와 일부 부록 표는 `no-content-found`로 보고됩니다(조용히 틀리지 않고 실패를 드러냅니다).
- 캡션이 figure 옆(side caption)에 있는 레이아웃, 90° 회전된 figure는 미지원.
- 스캔/이미지 PDF는 텍스트 블록이 없어 동작하지 않습니다.
- LLM vision으로 crop을 검증하는 단계는 아직 없습니다(M2에서 API 연결 후 추가). 현재는 기하학적 검사 + 골든 논문 육안 확인입니다.

## Web version (no install)

`web/` is a single-page app published as a Claude artifact: upload a paper PDF → figures/tables are cut out
of the PDF in the browser (`extractor.js`, a pdf.js port of the Python extractor) → Claude (`sample`) writes the
review with `{{fig:Figure N}}` slots that the page fills with the original crops → optional interactive
simulator (`player.js`, model-written `simulate()` run in a Web Worker) → export as one self-contained HTML.

- Tests: `cd web && npm i && node --test test/golden.test.js` (extractor), `node test/e2e.js` (browser flow with a mocked Claude runtime).
- Limits: PDF upload is required (artifact pages cannot fetch arXiv); real review/simulator quality depends on the live model and is not covered by the mocked test.
