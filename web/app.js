/* Paper Reviewer — browser app.
 * PDF (upload) -> PaperExtractor (figures, text) -> Claude via `sample` (review markdown, simulator spec)
 * -> sanitized render with the ORIGINAL figure crops inserted at {{fig:...}} slots -> TracePlayer -> HTML export.
 * Model output is never injected as markup without DOMPurify, and figure images never come from the model:
 * the model only names a label, the page supplies the pixels.
 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const S = { doc: null, fileName: '', result: null, figs: [], sim: null, ctl: null, md: '', simConcept: null, busy: false };

  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // ------------------------------------------------------------------ small helpers
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  function setStatus(node, msg, kind) {
    node.hidden = !msg; node.textContent = msg || ''; node.className = 'status' + (kind ? ' ' + kind : '');
  }
  const ERR = {
    not_granted: 'Claude 사용 권한이 허용되지 않았습니다. 허용해야 리뷰를 생성할 수 있습니다.',
    sampling_disabled: '이 계정에서는 Claude 호출을 쓸 수 없습니다.',
    rate_limited: '호출 한도에 걸렸습니다. 잠시 후 직접 다시 시도하세요.',
    prompt_too_large: '논문 텍스트가 너무 깁니다.',
    session_expired: '다시 로그인해야 합니다.',
    refused: 'Claude가 이 입력을 거절했습니다.',
    empty_completion: 'Claude가 빈 응답을 반환했습니다.',
    invalid_json: '시뮬레이터 명세를 JSON으로 읽지 못했습니다. 다시 생성해 보세요.',
    upstream_error: '일시적인 서비스 오류입니다. 직접 다시 시도하세요.',
  };
  const errText = (e) => ERR[e && e.code] || ('오류: ' + ((e && e.message) || e));

  let _sample;
  async function getSample() {
    if (_sample === undefined) _sample = (window.claude && (await window.claude.use('sample'))) || null;
    return _sample;
  }

  // ------------------------------------------------------------------ arXiv helper
  function arxivId(s) {
    const m = String(s).match(/(\d{4}\.\d{4,5})(v\d+)?|([a-z\-]+(?:\.[A-Z]{2})?\/\d{7})/);
    return m ? m[0] : null;
  }
  $('arxiv-open').onclick = () => {
    const id = arxivId($('arxiv-input').value);
    if (!id) return setStatus($('status-extract'), 'arXiv ID를 인식하지 못했습니다. 예: 2309.06180', 'err');
    window.open('https://arxiv.org/pdf/' + id, '_blank', 'noopener');
  };

  // ------------------------------------------------------------------ upload + extraction
  const drop = $('drop'), fileIn = $('file');
  drop.onclick = () => fileIn.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') fileIn.click(); };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) loadPdf(e.dataTransfer.files[0]); };
  fileIn.onchange = () => { if (fileIn.files[0]) loadPdf(fileIn.files[0]); };

  async function loadPdf(file) {
    if (S.busy) return;
    S.busy = true;
    resetResults();
    S.fileName = file.name;
    const prog = $('prog'), bar = prog.firstElementChild;
    prog.hidden = false; bar.style.width = '2%';
    setStatus($('status-extract'), 'PDF 읽는 중…');
    try {
      const buf = await file.arrayBuffer();
      S.doc = await pdfjsLib.getDocument({ data: buf }).promise;
      const res = await PaperExtractor.analyze(pdfjsLib, S.doc, {
        onProgress: (p) => { bar.style.width = Math.max(2, (p.done / p.total) * 85) + '%'; setStatus($('status-extract'), `분석 중… ${p.stage} ${p.done}/${p.total}`); },
      });
      S.result = res;
      const figs = res.figures.map((f) => ({ ...f, include: !!f.bbox && !f.warnings.some((w) => w === 'tiny-region' || w === 'huge-region' || w === 'no-content-found'), blob: null, url: null, dataUrl: null }));
      for (let i = 0; i < figs.length; i++) {
        bar.style.width = 85 + (i / Math.max(1, figs.length)) * 15 + '%';
        setStatus($('status-extract'), `그림 렌더링 ${i + 1}/${figs.length}`);
        if (figs[i].bbox) await renderCrop(figs[i]);
      }
      S.figs = figs;
      bar.style.width = '100%';
      const nWarn = figs.filter((f) => f.warnings.length).length;
      setStatus($('status-extract'), `${res.pages.length}쪽, 그림/표 ${figs.length}개 추출` + (nWarn ? ` — 확인이 필요한 항목 ${nWarn}개` : ''), 'ok');
      buildGallery();
      $('card-figs').hidden = false; $('card-gen').hidden = false;
    } catch (e) {
      console.error(e);
      setStatus($('status-extract'), 'PDF를 처리하지 못했습니다: ' + (e && e.message || e), 'err');
    } finally { S.busy = false; setTimeout(() => { prog.hidden = true; }, 600); }
  }

  function resetResults() {
    if (S.ctl) S.ctl.abort();
    for (const f of S.figs) if (f.url) URL.revokeObjectURL(f.url);
    if (S.sim && S.sim.player) S.sim.player.destroy();
    Object.assign(S, { figs: [], sim: null, md: '', simConcept: null });
    $('gallery').textContent = ''; $('review').textContent = '';
    for (const id of ['card-figs', 'card-gen', 'doc-wrap']) $(id).hidden = true;
    setStatus($('status-gen'), '');
  }

  async function renderCrop(f) {
    const page = await S.doc.getPage(f.page);
    const [x0, y0, x1, y1] = f.bbox;
    const w = x1 - x0, h = y1 - y0;
    let scale = Math.min(3, Math.max(1.6, 1500 / w));
    scale = Math.min(scale, 4200 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
    const vp = page.getViewport({ scale });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, -x0 * scale, -y0 * scale] }).promise;
    let blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    if (blob && blob.size > 1.6e6) blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    f.blob = blob; f.url = URL.createObjectURL(blob);
    f.px = [canvas.width, canvas.height];
    canvas.width = canvas.height = 0;
    page.cleanup();
  }

  const WARN_TXT = { 'tiny-region': '너무 작음', 'huge-region': '너무 큼', 'no-content-found': '내용 못 찾음' };
  function warnLabel(w) {
    if (WARN_TXT[w]) return WARN_TXT[w];
    if (w.startsWith('body-text-inside')) return '본문 섞임?';
    if (w.startsWith('overlaps:')) return '겹침: ' + w.slice(9);
    if (w.startsWith('numbering-gap')) return '번호 누락';
    return w;
  }

  function buildGallery() {
    const g = $('gallery'); g.textContent = '';
    $('figs-count').textContent = `(${S.figs.length})`;
    S.figs.forEach((f) => {
      const t = el('div', 'thumb' + (f.include ? '' : ' off'));
      const imgBox = el('div', 'img');
      if (f.url) { const im = el('img'); im.src = f.url; im.alt = f.label; im.loading = 'lazy'; imgBox.appendChild(im); }
      else imgBox.appendChild(el('span', 'muted small', '추출 실패'));
      t.appendChild(imgBox);
      const meta = el('div', 'meta');
      const head = el('div', 'row'); head.style.gap = '6px';
      head.appendChild(el('b', null, f.label));
      head.appendChild(el('span', 'muted', 'p.' + f.page));
      for (const w of f.warnings) head.appendChild(el('span', 'badge warn', warnLabel(w)));
      meta.appendChild(head);
      meta.appendChild(el('div', 'cap', f.caption));
      const lab = el('label'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = f.include; cb.disabled = !f.url;
      cb.onchange = () => { f.include = cb.checked; t.classList.toggle('off', !f.include); };
      lab.appendChild(cb); lab.appendChild(document.createTextNode('리뷰에 포함'));
      meta.appendChild(lab);
      t.appendChild(meta); g.appendChild(t);
    });
  }

  // ------------------------------------------------------------------ prompts
  function paperText() {
    const parts = S.result.pages.map((p, i) => `[Page ${i + 1}]\n${p.text}`);
    let t = parts.join('\n\n');
    const m = [...t.matchAll(/\n\s*(References|REFERENCES|Bibliography)\s*\n/g)].pop();
    if (m && m.index > t.length * 0.4) {
      const rest = t.slice(m.index);
      const app = rest.search(/\n\s*(Appendix|APPENDIX|A\s+Appendix|A\s+[A-Z][a-z]+)\b/);
      t = t.slice(0, m.index) + '\n[References omitted]\n' + (app > 0 ? rest.slice(app) : '');
    }
    const enc = new TextEncoder();
    const budget = 200000;
    while (enc.encode(t).length > budget) t = t.slice(0, Math.floor(t.length * 0.92));
    return t;
  }

  function figureList() {
    return S.figs.filter((f) => f.include).map((f) => `- ${f.label} (p.${f.page}): ${f.caption.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n') || '(없음)';
  }

  function reviewPrompt() {
    return `당신은 ML/AI 시스템 분야의 시니어 연구자이고, 동료 전문가를 위한 논문 리뷰를 작성합니다.
독자는 AI SW 연구원이라 기본 개념 설명은 생략하고, 메커니즘·설계 선택의 이유·실험의 타당성·한계에 집중합니다. 칭찬 일색이 아니라 솔직하게 평가하세요.

# 규칙
- 한국어로 쓰되 기술 용어는 영어 원어를 유지합니다.
- 논문에 없는 내용을 지어내지 마세요. 수치·주장은 출처 위치(§, Fig, Table)를 괄호로 표기하고, 논문에서 확인되지 않는 것은 "논문에서 확인되지 않음"이라고 쓰세요.
- 아래 "사용 가능한 그림" 목록의 그림만 배치할 수 있습니다. 그림을 논의하는 문단 바로 뒤에 단독 한 줄로 {{fig:Figure 3}} 또는 {{fig:Table 2}} 형식으로 넣으세요. 같은 그림은 한 번만, 목록에 없는 라벨은 쓰지 마세요. 원문 캡션은 자동으로 붙으니 다시 옮겨 적지 말고, 본문에서 그 그림을 어떻게 읽어야 하는지·무엇이 핵심인지 해석하세요. 그림을 보여주기 전에 "Figure 3은 …"처럼 먼저 문맥을 깔아 글과 그림이 이어지게 하세요.
- 수식은 LaTeX로: 인라인 $...$, 블록 $$...$$. 달러 기호가 돈을 뜻하면 \\$로 쓰세요. PDF 텍스트 추출로 수식이 깨져 있을 수 있으니, 확신이 없으면 수식을 재구성하지 말고 말로 설명하세요.
- 저자의 주장과 리뷰어 판단을 구분하세요. 리뷰어 의견은 다음 블록으로 감쌉니다(블록 안에서 마크다운 사용 가능):
::: opinion
(여기에 리뷰어 의견)
:::
- 구조: 첫 줄 "# 원제" + 한 줄 부제 / ## TL;DR(3~5개 bullet) / ## 문제와 동기 / ## 핵심 아이디어 / ## 방법 / ## 실험 / ## 비판적 분석(가정, 비교의 공정성, ablation 부족, 재현성, 일반화) / ## 관련 연구와의 차이 / ## 읽고 나서 남는 질문
- 분량은 한국어 기준 약 5,000~8,000자.
- 이 논문의 핵심이 시간에 따라 상태가 변하는 동작(스케줄링, 배칭, 메모리 할당, 캐시 교체, 파이프라인 등)으로 설명된다면, '방법' 섹션에서 그 알고리즘을 설명한 직후 단독 줄에 {{sim}}을 넣으세요. 아니면 넣지 마세요.
- 맨 마지막 줄에 정확히 하나: "SIMULATOR: none" 또는 "SIMULATOR: <시뮬레이션할 대상을 한 문장으로>".

# 사용 가능한 그림
${figureList()}

# 논문 본문 (PDF에서 추출한 텍스트, 쪽 표시 포함)
${paperText()}`;
  }

  function simPrompt(concept) {
    return `아래 논문의 알고리즘 동작을 브라우저에서 단계별로 재생할 시뮬레이터의 명세를 만드세요.
시뮬레이션 대상: ${concept}

출력은 JSON 객체 하나만(설명 문장 없이):
{
 "title": string, "description": string(2~3문장, 한국어, 무엇을 보여주고 어떻게 조작하는지),
 "legend": [{"color": 정수0~7, "label": string}],
 "params": [{"key": string, "label": string, "min": number, "max": number, "step": number, "value": number}],  // 2~4개, 슬라이더
 "code": string   // 자바스크립트 소스. function simulate(params) {...} 를 정의
}

code 규칙:
- 순수 JS(ES2019), DOM·네트워크 없음. 난수가 필요하면 전역 함수 rng(seed)가 있습니다(rng(1)()은 0~1 균등난수). Math.random 금지(재현성).
- simulate(params)는 {panels, steps}를 반환합니다. params는 params[].key를 키로 갖는 객체입니다.
- panels: 최대 4개. 각 {id, type, title, ...}. type은 다음 중 하나:
  * "gantt": {lanes:[{id,label}], items:[{lane, start, end, label, color}], horizon} — 전체 일정(정적). 현재 시각 t에 따라 시작 전/진행/완료로 표시됩니다.
  * "grid": {cols}  — 단계별 state[id] = {cells:[{label, color}]}  (예: KV cache 블록, 메모리 페이지, 슬롯)
  * "queue": 단계별 state[id] = {items:[{label, color}]}  (대기 큐 등)
  * "bars": 단계별 state[id] = {items:[{label, value, max, color}]}  (사용률, 길이 등)
- color는 0~7 정수(범주 구분용), 없거나 빈 칸은 생략.
- steps: 최대 300개. 각 {t: 숫자(시각), note: 한국어 한 문장 — 이 단계에서 무슨 일이 왜 일어났는지, state: {panelId: 위 형식}}. state는 매 단계 전체 스냅샷입니다.
- 이 논문의 알고리즘이 baseline 대비 어떻게 다르게 동작하는지가 눈에 보이도록 하세요. 가능하면 params로 "baseline/제안 방식" 선택(0/1)이나 핵심 하이퍼파라미터를 조절하게 하세요. 논문에 없는 세부사항은 단순화하되 description에 단순화한 부분을 명시하세요.
- 반드시 유한 시간에 종료되고 params 범위 전체에서 예외 없이 동작해야 합니다.

# 논문 본문
${paperText().slice(0, 120000)}`;
  }

  // ------------------------------------------------------------------ review generation
  $('gen').onclick = generate;
  $('stop').onclick = () => S.ctl && S.ctl.abort();

  async function generate() {
    if (S.busy) return;
    const sample = await getSample();
    if (!sample) return setStatus($('status-gen'), '이 환경에서는 Claude 호출을 사용할 수 없습니다(Claude 안에서 연 게시 페이지에서만 동작).', 'err');
    S.busy = true;
    if (S.sim && S.sim.player) S.sim.player.destroy();
    S.sim = null; S.md = '';
    $('gen').disabled = true; $('stop').hidden = false; $('export').disabled = true; $('regen-sim').hidden = true;
    $('doc-wrap').hidden = false; $('review').textContent = '';
    setStatus($('status-gen'), '생각하는 중… (첫 글자가 나오기까지 수십 초 걸릴 수 있습니다)');
    S.ctl = new AbortController();
    try {
      const r = await sample(reviewPrompt(), {
        signal: S.ctl.signal, modelTier: $('tier').value, cache: false,
        onText: ({ text }) => { S.md = text; renderReview(text, true); setStatus($('status-gen'), `작성 중… ${text.length.toLocaleString()}자`); },
      });
      S.md = r.text;
      renderReview(S.md, false);
      setStatus($('status-gen'), r.truncated ? '리뷰가 길이 제한으로 잘렸습니다. 일부 섹션이 없을 수 있습니다.' : '리뷰 완료', r.truncated ? 'err' : 'ok');
      $('export').disabled = false;
      const concept = parseSimulator(S.md);
      S.simConcept = concept;
      if (concept && $('opt-sim').checked) await makeSimulator(concept, sample);
      else if (concept) $('regen-sim').hidden = false;
    } catch (e) {
      if (e && e.text) { S.md = e.text; renderReview(S.md, false); }
      if (e && e.code === 'cancelled') setStatus($('status-gen'), '중지됨' + (S.md ? ' — 지금까지의 내용은 남겨 두었습니다.' : ''));
      else setStatus($('status-gen'), errText(e), 'err');
      if (S.md) $('export').disabled = false;
    } finally {
      S.busy = false; $('gen').disabled = false; $('stop').hidden = true; S.ctl = null;
    }
  }

  function parseSimulator(md) {
    const m = md.match(/^\s*SIMULATOR:\s*(.+?)\s*$/m);
    if (!m || /^none\b/i.test(m[1])) return null;
    return m[1];
  }

  // ------------------------------------------------------------------ markdown -> DOM
  function splitCode(src, fn) {
    return src.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((s, i) => (i % 2 ? s : fn(s))).join('');
  }
  function extractMath(src, maths) {
    const put = (tex, display) => { maths.push({ tex, display }); return ` ZZMATH${maths.length - 1}ZZ `; };
    return splitCode(src, (s) => s
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => '\n\n' + put(t, true).trim() + '\n\n')
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => '\n\n' + put(t, true).trim() + '\n\n')
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => put(t, false))
      .replace(/(?<![\\$])\$(?=[^\s$])([^\n$]*?[^\s$\\])\$(?!\d)/g, (_, t) => put(t, false)));
  }
  function processCallouts(src) {
    const out = []; let open = false;
    for (const line of src.split('\n')) {
      const m = line.match(/^:::\s*(opinion|claim)\s*$/);
      if (m && !open) { out.push('', `<div class="callout ${m[1]}">`, ''); open = true; }
      else if (/^:::\s*$/.test(line) && open) { out.push('', '</div>', ''); open = false; }
      else out.push(line);
    }
    if (open) out.push('', '</div>');
    return out.join('\n');
  }

  function figKey(label) {
    const m = String(label).match(/(fig(?:ure)?|tab(?:le)?)\.?\s*(\d+)/i);
    return m ? (/^t/i.test(m[1]) ? 'table' : 'figure') + '|' + m[2] : null;
  }
  function figureEl(f) {
    const fig = el('figure', 'fig'); fig.dataset.key = f.kind + '|' + f.number;
    const img = el('img'); img.src = f.url; img.alt = f.label; img.dataset.fig = f.kind + '|' + f.number;
    fig.appendChild(img);
    const cap = el('figcaption');
    const m = f.caption.match(/^((?:Figure|Fig\.|Table)\s*\d+[.:]?)\s*([\s\S]*)$/i);
    if (m) { cap.appendChild(el('b', null, m[1] + ' ')); cap.appendChild(document.createTextNode(m[2])); }
    else cap.textContent = f.caption;
    fig.appendChild(cap);
    return fig;
  }

  function renderReview(md, streaming) {
    const root = $('review');
    let src = md.replace(/^\s*SIMULATOR:.*$/gm, '').replace(/\{\{[^}\n]*$/, '')
      .replace(/^[ \t]*(\{\{(?:fig:[^}\n]+|sim)\}\})[ \t]*$/gm, '\n$1\n');
    const maths = [];
    src = processCallouts(extractMath(src, maths));
    const html = marked.parse(src, { gfm: true, breaks: false });
    const frag = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'input', 'iframe'], FORBID_ATTR: ['style'] });
    const byKey = new Map(S.figs.filter((f) => f.include && f.url).map((f) => [f.kind + '|' + f.number, f]));
    const used = new Set();
    let simSlotSeen = false;
    for (const p of [...frag.querySelectorAll('p')]) {
      const t = p.textContent.trim();
      let m = t.match(/^\{\{fig:(.+?)\}\}$/);
      if (m) {
        const parts = m[1].split(/[,;]/).map(figKey).filter(Boolean);
        const nodes = [];
        for (const k of parts) { const f = byKey.get(k); if (f && !used.has(k)) { used.add(k); nodes.push(figureEl(f)); } }
        if (nodes.length) p.replaceWith(...nodes); else p.remove();
        continue;
      }
      if (/^\{\{sim\}\}$/.test(t)) {
        if (simSlotSeen) { p.remove(); continue; }
        simSlotSeen = true;
        const slot = el('div', 'simslot'); slot.id = 'sim-slot';
        slot.appendChild(el('div', 'status', streaming ? '여기에 인터랙티브 시뮬레이터가 들어갑니다(리뷰 작성이 끝나면 생성).' : '시뮬레이터 준비 중…'));
        p.replaceWith(slot);
      }
    }
    // title block
    const h1 = frag.querySelector('h1');
    if (h1) {
      h1.className = 'review-title';
      const sub = el('div', 'review-sub', `원문: ${S.fileName} · 그림·표는 원문 PDF에서 그대로 잘라 넣은 이미지입니다 · 텍스트는 Claude가 작성했으며 틀릴 수 있습니다`);
      h1.after(sub);
    }
    // appendix: included figures never placed
    if (!streaming) {
      const rest = [...byKey.entries()].filter(([k]) => !used.has(k)).map(([, f]) => f);
      if (rest.length) {
        frag.appendChild(el('h2', null, '부록: 본문에서 참조되지 않은 그림·표'));
        for (const f of rest) frag.appendChild(figureEl(f));
      }
    }
    // math restore
    const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
    const textNodes = []; while (walker.nextNode()) textNodes.push(walker.currentNode);
    for (const n of textNodes) {
      if (!/ZZMATH\d+ZZ/.test(n.nodeValue)) continue;
      const pieces = n.nodeValue.split(/\s?(ZZMATH\d+ZZ)\s?/);
      const out = document.createDocumentFragment();
      for (const piece of pieces) {
        const mm = piece.match(/^ZZMATH(\d+)ZZ$/);
        if (mm && maths[+mm[1]]) {
          const { tex, display } = maths[+mm[1]];
          const span = el(display ? 'div' : 'span');
          try { katex.render(tex, span, { displayMode: display, throwOnError: false }); } catch (_) { span.textContent = tex; }
          out.appendChild(span);
        } else if (piece) out.appendChild(document.createTextNode(piece));
      }
      n.replaceWith(out);
    }
    // keep a mounted simulator across re-renders
    const keep = S.sim && S.sim.host;
    root.textContent = '';
    root.appendChild(frag);
    if (streaming) { const c = el('span', 'stream-cursor'); (root.lastElementChild || root).appendChild(c); }
    if (keep) { const slot = $('sim-slot'); if (slot) { slot.textContent = ''; slot.appendChild(keep); } }
  }

  // ------------------------------------------------------------------ simulator
  $('regen-sim').onclick = async () => {
    const sample = await getSample();
    if (!sample || S.busy) return;
    const concept = S.simConcept || window.prompt('시뮬레이션할 대상을 한 문장으로 적어 주세요');
    if (!concept) return;
    S.busy = true; $('regen-sim').disabled = true;
    try { await makeSimulator(concept, sample); } finally { S.busy = false; $('regen-sim').disabled = false; }
  };

  function slotFor() {
    let slot = $('sim-slot');
    if (slot) return slot;
    slot = el('div', 'simslot'); slot.id = 'sim-slot';
    const h2s = [...$('review').querySelectorAll('h2')];
    const before = h2s.find((h) => /실험|Experiment/i.test(h.textContent));
    if (before) before.before(slot); else $('review').appendChild(slot);
    return slot;
  }

  async function makeSimulator(concept, sample) {
    const slot = slotFor();
    slot.textContent = '';
    const st = el('div', 'status', '시뮬레이터 설계 중… (논문의 알고리즘을 코드로 옮기는 중이라 1분 정도 걸릴 수 있습니다)');
    slot.appendChild(st);
    S.ctl = new AbortController();
    $('stop').hidden = false;
    try {
      const spec = await sample.json(simPrompt(concept), { signal: S.ctl.signal, modelTier: $('tier').value, cache: false });
      if (!spec || typeof spec.code !== 'string') throw { code: 'invalid_json', message: 'code 필드 없음' };
      spec.params = (Array.isArray(spec.params) ? spec.params : []).filter((p) => p && p.key).slice(0, 5);
      slot.textContent = '';
      const host = el('div');
      slot.appendChild(host);
      const player = TracePlayer.mount(host, spec);
      S.sim = { spec, player, host };
      const note = el('p', 'muted small', '※ 시뮬레이터는 논문 내용을 바탕으로 Claude가 작성한 코드로, 논문의 실제 구현·수치와 다를 수 있습니다. 원리를 이해하기 위한 단순화입니다.');
      slot.appendChild(note);
      $('regen-sim').hidden = false;
    } catch (e) {
      slot.textContent = '';
      slot.appendChild(el('div', 'status err', e && e.code === 'cancelled' ? '시뮬레이터 생성을 중지했습니다.' : '시뮬레이터를 만들지 못했습니다: ' + errText(e)));
      $('regen-sim').hidden = false;
    } finally { $('stop').hidden = true; S.ctl = null; }
  }

  // ------------------------------------------------------------------ export
  $('export').onclick = exportHtml;

  const blobToDataUrl = (b) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });
  async function ownText(path, fallback) {
    try { const r = await fetch(path); if (!r.ok) throw 0; return await r.text(); } catch (_) { return fallback ? fallback() : ''; }
  }
  const cssFromSheets = () => [...document.styleSheets].map((s) => { try { return [...s.cssRules].map((r) => r.cssText).join('\n'); } catch (_) { return ''; } }).join('\n');

  async function exportHtml() {
    const btn = $('export'); btn.disabled = true;
    try {
      const root = $('review').cloneNode(true);
      for (const img of root.querySelectorAll('img[data-fig]')) {
        const f = S.figs.find((x) => x.kind + '|' + x.number === img.dataset.fig);
        if (f) { if (!f.dataUrl) f.dataUrl = await blobToDataUrl(f.blob); img.src = f.dataUrl; }
      }
      for (const c of root.querySelectorAll('.stream-cursor')) c.remove();
      let simBlock = '';
      const slot = root.querySelector('#sim-slot');
      if (slot) {
        if (S.sim) {
          const playerJs = (await ownText('player.js')).replace(/<\/script/gi, '<\\/script');
          if (playerJs) {
            slot.textContent = ''; slot.id = '';
            const m = el('div'); m.id = 'sim-mount'; slot.appendChild(m);
            slot.appendChild(el('p', 'muted small', '※ 시뮬레이터는 논문 내용을 바탕으로 Claude가 작성한 코드로, 논문의 실제 구현·수치와 다를 수 있습니다.'));
            const json = JSON.stringify(S.sim.spec).replace(/</g, '\\u003c');
            simBlock = `<script type="application/json" id="sim-spec">${json}</script>\n<script>${playerJs}</script>\n<script>TracePlayer.mount(document.getElementById('sim-mount'),JSON.parse(document.getElementById('sim-spec').textContent));</script>`;
          } else slot.remove();
        } else slot.remove();
      }
      const css = await ownText('style.css', cssFromSheets);
      const title = (root.querySelector('.review-title') || {}).textContent || S.fileName;
      const safe = (t) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const html = `<!DOCTYPE html>\n<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(title)}</title>\n<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.9/katex.min.css">\n<style>${css}</style></head>\n<body><div class="app"><article class="review">${root.innerHTML}</article></div>\n${simBlock}\n</body></html>`;
      const filename = (S.fileName.replace(/\.pdf$/i, '') || 'review') + '-review.html';
      const dl = window.claude && (await window.claude.use('downloads'));
      if (dl) await dl.save({ filename, data: new Blob([html], { type: 'text/html' }) });
      else { const a = el('a'); a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' })); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
      setStatus($('status-gen'), '저장했습니다. 수식 글꼴은 인터넷 연결 시 CDN에서 불러옵니다.', 'ok');
    } catch (e) {
      if (!(e && e.code === 'declined')) setStatus($('status-gen'), '저장하지 못했습니다: ' + ((e && e.message) || e), 'err');
    } finally { btn.disabled = false; }
  }

  // debug hook for tests
  window.__PR = { S, renderReview, extractMath };
})();
