/* Trace Player: generic step-through visualiser for algorithm behaviour (scheduling, batching, memory, pipelines ...).
 *
 * A "spec" is produced by the LLM (see prompts in app.js):
 *   { title, description, legend:[{color,label}], params:[{key,label,min,max,step,value}], code:"function simulate(params){...}" }
 *
 * `simulate(params)` must return  { panels:[...], steps:[...] }
 *   panels: { id, type:'gantt'|'grid'|'queue'|'bars', title, ... }
 *     gantt : lanes:[{id,label}], items:[{lane,start,end,label,color}], horizon:number          (static, whole schedule)
 *     grid  : cols:number, rowLabels?:[string]                                                  (state per step: {cells:[{label?,color?}]})
 *     queue : (state per step: {items:[{label,color?}]})
 *     bars  : (state per step: {items:[{label,value,max,color?}]})
 *   steps: { t:number, note:string, state:{[panelId]: data} }
 *
 * The LLM code runs in a Web Worker (no DOM, no network) with a timeout. Everything drawn uses textContent, never
 * innerHTML, so model-written strings cannot become markup.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TracePlayer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PALETTE = ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f', '#edc948', '#b07aa1', '#9c755f'];
  const FREE = '#e8eaee';
  const TYPES = ['gantt', 'grid', 'queue', 'bars'];
  const MAX_STEPS = 600;

  const colorOf = (c) => (Number.isInteger(c) && c >= 0 ? PALETTE[c % PALETTE.length] : FREE);
  const readable = (hex) => {
    if (hex === FREE) return '#3b4252';
    const n = parseInt(hex.slice(1), 16);
    const y = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255));
    return y > 165 ? '#1c1c1e' : '#ffffff';
  };

  // ---------------------------------------------------------------- worker execution
  const PRELUDE = `
function rng(seed){var a=(seed>>>0)||1;return function(){a|=0;a=a+0x6D2B79F5|0;var t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};}
`;
  function runSimulation(code, params, timeoutMs) {
    timeoutMs = timeoutMs || 4000;
    return new Promise((resolve, reject) => {
      let worker, url, timer;
      const done = (fn, v) => { clearTimeout(timer); if (worker) worker.terminate(); if (url) URL.revokeObjectURL(url); fn(v); };
      try {
        const src = PRELUDE + code + `
;self.onmessage=function(e){try{var r=simulate(e.data);postMessage({ok:true,r:JSON.parse(JSON.stringify(r))});}catch(err){postMessage({ok:false,e:String(err&&err.message||err)});}};`;
        url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        worker = new Worker(url);
      } catch (e) { return done(reject, new Error('시뮬레이터를 실행할 수 없습니다: ' + e.message)); }
      timer = setTimeout(() => done(reject, new Error('시뮬레이션이 ' + timeoutMs / 1000 + '초 안에 끝나지 않았습니다')), timeoutMs);
      worker.onmessage = (ev) => (ev.data.ok ? done(resolve, ev.data.r) : done(reject, new Error(ev.data.e)));
      worker.onerror = (ev) => done(reject, new Error(ev.message || '시뮬레이터 코드 오류'));
      worker.postMessage(params);
    });
  }

  // ---------------------------------------------------------------- validation
  const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
  const str = (v, d) => (typeof v === 'string' ? v : v == null ? d : String(v));

  function validate(r) {
    if (!r || typeof r !== 'object') throw new Error('simulate()가 객체를 반환하지 않았습니다');
    if (!Array.isArray(r.panels) || !r.panels.length) throw new Error('panels 배열이 필요합니다');
    if (!Array.isArray(r.steps) || !r.steps.length) throw new Error('steps 배열이 비어 있습니다');
    const ids = new Set();
    const panels = r.panels.slice(0, 6).map((p, i) => {
      const type = TYPES.includes(p && p.type) ? p.type : null;
      if (!type) throw new Error(`panels[${i}].type 은 ${TYPES.join('|')} 중 하나여야 합니다`);
      const id = str(p.id, 'p' + i);
      if (ids.has(id)) throw new Error('panel id 중복: ' + id);
      ids.add(id);
      const out = { id, type, title: str(p.title, '') };
      if (type === 'gantt') {
        out.lanes = (Array.isArray(p.lanes) ? p.lanes : []).slice(0, 24).map((l, k) => ({ id: str(l && l.id, 'l' + k), label: str(l && l.label, 'lane ' + k) }));
        out.items = (Array.isArray(p.items) ? p.items : []).slice(0, 800).map((it) => ({
          lane: str(it.lane, ''), start: num(it.start, 0), end: num(it.end, num(it.start, 0) + 1), label: str(it.label, ''), color: Number.isInteger(it.color) ? it.color : 0,
        }));
        out.horizon = Math.max(1e-9, num(p.horizon, Math.max(1, ...out.items.map((x) => x.end))));
      }
      if (type === 'grid') { out.cols = Math.min(64, Math.max(1, Math.floor(num(p.cols, 8)))); out.rowLabels = Array.isArray(p.rowLabels) ? p.rowLabels.slice(0, 64).map((x) => str(x, '')) : null; }
      return out;
    });
    const steps = r.steps.slice(0, MAX_STEPS).map((s, i) => {
      if (!s || typeof s !== 'object') throw new Error(`steps[${i}] 형식 오류`);
      return { t: num(s.t, i), note: str(s.note, ''), state: s.state && typeof s.state === 'object' ? s.state : {} };
    });
    return { panels, steps, truncated: r.steps.length > MAX_STEPS };
  }

  // ---------------------------------------------------------------- tiny DOM helper
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  // ---------------------------------------------------------------- panels
  function drawGantt(host, panel, step) {
    const t = step.t;
    const axis = el('div', 'tp-axis');
    axis.appendChild(el('div', 'tp-lane-label', ''));
    const ticks = el('div', 'tp-track tp-ticks');
    const nt = 5;
    for (let i = 0; i <= nt; i++) {
      const tk = el('span', 'tp-tick', String(+(panel.horizon * i / nt).toFixed(2)));
      tk.style.left = (i / nt * 100) + '%';
      ticks.appendChild(tk);
    }
    axis.appendChild(ticks);
    host.appendChild(axis);
    for (const lane of panel.lanes) {
      const row = el('div', 'tp-row');
      row.appendChild(el('div', 'tp-lane-label', lane.label));
      const track = el('div', 'tp-track');
      for (const it of panel.items) {
        if (it.lane !== lane.id) continue;
        const state = it.start > t ? 'future' : it.end > t ? 'running' : 'done';
        const c = colorOf(it.color);
        const b = el('div', 'tp-item tp-' + state, it.label);
        b.style.left = (it.start / panel.horizon * 100) + '%';
        b.style.width = Math.max(0.4, (it.end - it.start) / panel.horizon * 100) + '%';
        b.style.background = c; b.style.color = readable(c);
        b.title = `${it.label} [${it.start}–${it.end}]`;
        track.appendChild(b);
      }
      const cur = el('div', 'tp-cursor');
      cur.style.left = Math.min(100, Math.max(0, t / panel.horizon * 100)) + '%';
      track.appendChild(cur);
      row.appendChild(track);
      host.appendChild(row);
    }
  }

  function drawGrid(host, panel, data) {
    const cells = Array.isArray(data && data.cells) ? data.cells.slice(0, 1024) : [];
    const cols = Math.min(64, Math.max(1, Math.floor(num(data && data.cols, panel.cols))));
    const wrap = el('div', 'tp-grid-wrap');
    const rows = Math.ceil(cells.length / cols);
    if (panel.rowLabels) {
      const rl = el('div', 'tp-rowlabels');
      for (let r = 0; r < rows; r++) rl.appendChild(el('div', 'tp-rowlabel', panel.rowLabels[r] || ''));
      wrap.appendChild(rl);
    }
    const g = el('div', 'tp-grid');
    g.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    for (const c of cells) {
      const col = colorOf(c && c.color);
      const d = el('div', 'tp-cell', str(c && c.label, ''));
      d.style.background = col; d.style.color = readable(col);
      g.appendChild(d);
    }
    wrap.appendChild(g);
    host.appendChild(wrap);
  }

  function drawQueue(host, panel, data) {
    const items = Array.isArray(data && data.items) ? data.items.slice(0, 200) : [];
    const q = el('div', 'tp-queue');
    if (!items.length) q.appendChild(el('span', 'tp-empty', '(비어 있음)'));
    for (const it of items) {
      const col = colorOf(it && it.color);
      const c = el('span', 'tp-chip', str(it && it.label, ''));
      c.style.background = col; c.style.color = readable(col);
      q.appendChild(c);
    }
    host.appendChild(q);
  }

  function drawBars(host, panel, data) {
    const items = Array.isArray(data && data.items) ? data.items.slice(0, 24) : [];
    for (const it of items) {
      const row = el('div', 'tp-barrow');
      row.appendChild(el('div', 'tp-barlabel', str(it && it.label, '')));
      const bar = el('div', 'tp-bar');
      const fill = el('div', 'tp-barfill');
      const max = num(it && it.max, 1) || 1, val = num(it && it.value, 0);
      fill.style.width = Math.min(100, Math.max(0, val / max * 100)) + '%';
      fill.style.background = colorOf(it && it.color);
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(el('div', 'tp-barval', String(+val.toFixed(2))));
      host.appendChild(row);
    }
  }

  // ---------------------------------------------------------------- the widget
  function mount(container, spec) {
    container.textContent = '';
    container.classList.add('tp');
    const params = {};
    const specParams = Array.isArray(spec.params) ? spec.params.slice(0, 6) : [];
    for (const p of specParams) params[p.key] = num(p.value, num(p.min, 0));

    container.appendChild(el('div', 'tp-title', str(spec.title, '시뮬레이터')));
    if (spec.description) container.appendChild(el('p', 'tp-desc', str(spec.description, '')));

    const paramBox = el('div', 'tp-params');
    container.appendChild(paramBox);
    const err = el('div', 'tp-error'); err.hidden = true;
    container.appendChild(err);
    const stage = el('div', 'tp-stage');
    container.appendChild(stage);
    const note = el('div', 'tp-note');
    container.appendChild(note);
    const ctl = el('div', 'tp-controls');
    const mk = (label, aria) => { const b = el('button', 'tp-btn', label); b.type = 'button'; b.setAttribute('aria-label', aria); return b; };
    const bReset = mk('⏮', '처음으로'), bPrev = mk('◀', '이전 단계'), bPlay = mk('▶', '재생'), bNext = mk('▶|', '다음 단계');
    const slider = el('input', 'tp-slider'); slider.type = 'range'; slider.min = 0; slider.max = 0; slider.value = 0; slider.setAttribute('aria-label', '단계');
    const pos = el('span', 'tp-pos', '');
    const speed = el('select', 'tp-speed');
    for (const [v, l] of [[1200, '0.5×'], [600, '1×'], [250, '2×'], [100, '5×']]) { const o = el('option', null, l); o.value = v; if (v === 600) o.selected = true; speed.appendChild(o); }
    ctl.append(bReset, bPrev, bPlay, bNext, slider, pos, speed);
    container.appendChild(ctl);
    if (Array.isArray(spec.legend) && spec.legend.length) {
      const lg = el('div', 'tp-legend');
      for (const l of spec.legend.slice(0, 12)) {
        const it = el('span', 'tp-legend-item');
        const sw = el('i', 'tp-swatch'); sw.style.background = colorOf(l.color);
        it.append(sw, document.createTextNode(str(l.label, '')));
        lg.appendChild(it);
      }
      container.appendChild(lg);
    }

    let sim = null, idx = 0, timer = null, runId = 0;

    function draw() {
      if (!sim) return;
      const step = sim.steps[idx];
      stage.textContent = '';
      for (const panel of sim.panels) {
        const box = el('section', 'tp-panel tp-panel-' + panel.type);
        if (panel.title) box.appendChild(el('h5', 'tp-panel-title', panel.title));
        const body = el('div', 'tp-panel-body');
        if (panel.type === 'gantt') drawGantt(body, panel, step);
        else if (panel.type === 'grid') drawGrid(body, panel, step.state[panel.id]);
        else if (panel.type === 'queue') drawQueue(body, panel, step.state[panel.id]);
        else if (panel.type === 'bars') drawBars(body, panel, step.state[panel.id]);
        box.appendChild(body);
        stage.appendChild(box);
      }
      note.textContent = step.note;
      slider.value = idx;
      pos.textContent = `${idx + 1} / ${sim.steps.length}   t=${+step.t.toFixed(2)}`;
      bPrev.disabled = idx === 0;
      bNext.disabled = idx >= sim.steps.length - 1;
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } bPlay.textContent = '▶'; bPlay.setAttribute('aria-label', '재생'); }
    function play() {
      if (!sim) return;
      if (idx >= sim.steps.length - 1) idx = 0;
      bPlay.textContent = '⏸'; bPlay.setAttribute('aria-label', '일시정지');
      timer = setInterval(() => { if (idx >= sim.steps.length - 1) { stop(); return; } idx++; draw(); }, +speed.value);
      draw();
    }
    bPlay.onclick = () => (timer ? stop() : play());
    bPrev.onclick = () => { stop(); if (idx > 0) { idx--; draw(); } };
    bNext.onclick = () => { stop(); if (sim && idx < sim.steps.length - 1) { idx++; draw(); } };
    bReset.onclick = () => { stop(); idx = 0; draw(); };
    slider.oninput = () => { stop(); idx = +slider.value; draw(); };
    speed.onchange = () => { if (timer) { stop(); play(); } };

    async function run() {
      const id = ++runId;
      stop();
      try {
        const raw = await runSimulation(spec.code, Object.assign({}, params));
        if (id !== runId) return;
        const v = validate(raw);
        const keep = sim ? Math.min(idx, v.steps.length - 1) : 0;
        sim = v; idx = keep;
        slider.max = v.steps.length - 1;
        err.hidden = true;
        draw();
      } catch (e) {
        if (id !== runId) return;
        err.hidden = false;
        err.textContent = '시뮬레이터 오류: ' + (e && e.message ? e.message : e);
        if (!sim) { stage.textContent = ''; note.textContent = ''; }
      }
    }

    let debounce = null;
    for (const p of specParams) {
      const row = el('label', 'tp-param');
      row.appendChild(el('span', 'tp-param-label', str(p.label, p.key)));
      const inp = el('input'); inp.type = 'range';
      inp.min = num(p.min, 0); inp.max = num(p.max, 10); inp.step = num(p.step, 1); inp.value = params[p.key];
      const val = el('span', 'tp-param-val', String(params[p.key]));
      inp.oninput = () => { params[p.key] = +inp.value; val.textContent = inp.value; clearTimeout(debounce); debounce = setTimeout(run, 150); };
      row.append(inp, val);
      paramBox.appendChild(row);
    }
    if (!specParams.length) paramBox.hidden = true;
    run();
    return { destroy() { stop(); runId++; }, get state() { return { idx, steps: sim ? sim.steps.length : 0, error: !err.hidden }; } };
  }

  return { mount, runSimulation, validate, PALETTE };
});
