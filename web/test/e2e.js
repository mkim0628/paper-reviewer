// End-to-end browser test with a mocked `window.claude` runtime. Run: node test/e2e.js [pdf] [outdir]
const { chromium } = require('/opt/node-tools/node_modules/playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const WEB = path.resolve(__dirname, '..');
const NM = path.join(WEB, 'node_modules');
const PDF = process.argv[2] || path.join(WEB, '../cache/2309.06180/paper.pdf');
const OUT = process.argv[3] || '/tmp/claude-0/s/877538160078/scratchpad/e2e';
fs.mkdirSync(OUT, { recursive: true });

const CDN = [
  [/pdf\.js\/3\.11\.174\/pdf\.min\.js/, 'pdfjs-dist/build/pdf.min.js'],
  [/pdf\.js\/3\.11\.174\/pdf\.worker\.min\.js/, 'pdfjs-dist/build/pdf.worker.min.js'],
  [/marked\/12\.0\.2\/marked\.min\.js/, 'marked/marked.min.js'],
  [/dompurify\/3\.1\.6\/purify\.min\.js/, 'dompurify/dist/purify.min.js'],
  [/KaTeX\/0\.16\.9\/katex\.min\.js/, 'katex/dist/katex.min.js'],
  [/KaTeX\/0\.16\.9\/katex\.min\.css/, 'katex/dist/katex.min.css'],
];
const REVIEW = `# Efficient Memory Management for LLM Serving with PagedAttention
vLLM 리뷰

## TL;DR
- KV cache 를 고정 크기 블록으로 쪼개 **비연속** 배치한다 (§4.1).
- 메모리 낭비를 $<4\\%$ 로 줄여 처리량이 최대 $2$–$4\\times$ 오른다.

## 문제와 동기
기존 시스템은 요청마다 최대 길이만큼 KV cache 를 연속 예약해 단편화가 심하다. Figure 3 은 그 낭비를 보여준다.

{{fig:Figure 3}}

::: opinion
단편화 비율의 측정 조건이 논문에 충분히 적혀 있지 않다. <script>alert(1)</script>
:::

## 방법
어텐션은 블록 단위로 계산된다:

$$ A_{ij} = \\frac{\\exp(q_i k_j^\\top/\\sqrt{d})}{\\sum_t \\exp(q_i k_t^\\top/\\sqrt{d})} $$

{{fig:Figure 6}}

{{sim}}

## 실험
{{fig:Table 1}}
{{fig:Figure 99}}
처리량은 Figure 12 에서 확인한다.

## 읽고 나서 남는 질문
- 블록 크기 16 은 왜 최적인가?

SIMULATOR: continuous batching with paged KV-cache block allocation
`;
const SIM_CODE = `function simulate(p){
  var r=rng(7), blocks=p.blocks|0, N=p.reqs|0, steps=[], free=[], i;
  for(i=0;i<blocks;i++) free.push(i);
  var cells=[]; for(i=0;i<blocks;i++) cells.push({label:'',color:null});
  var reqs=[]; for(i=0;i<N;i++) reqs.push({id:i,len:3+Math.floor(r()*6),done:0,blk:[],start:i*2,end:null});
  var items=[], t=0, queue=[], running=[];
  for(t=0;t<60;t++){
    for(i=0;i<N;i++) if(reqs[i].start===t) queue.push(reqs[i]);
    while(queue.length && free.length>0){ var q=queue.shift(); q.blk.push(free.shift()); running.push(q); q.run0=t; }
    var fin=[];
    running.forEach(function(q){ q.done++; if(q.done%2===0 && free.length){ q.blk.push(free.shift()); } if(q.done>=q.len){ fin.push(q);} });
    fin.forEach(function(q){ running.splice(running.indexOf(q),1); q.blk.forEach(function(b){free.push(b);}); items.push({lane:'r'+q.id,start:q.run0,end:t+1,label:'R'+q.id,color:q.id%8}); q.blk=[]; q.end=t; });
    cells.forEach(function(c){c.label='';c.color=null;});
    running.forEach(function(q){ q.blk.forEach(function(b){cells[b]={label:'R'+q.id,color:q.id%8};}); });
    steps.push({t:t,note:'t='+t+': '+running.length+'개 요청 실행, 빈 블록 '+free.length+'개',state:{kv:{cells:JSON.parse(JSON.stringify(cells))},q:{items:queue.map(function(x){return{label:'R'+x.id,color:x.id%8};})},u:{items:[{label:'사용 블록',value:blocks-free.length,max:blocks,color:0}]}}});
    if(t>N*2 && !running.length && !queue.length) break;
  }
  var lanes=[]; for(i=0;i<N;i++) lanes.push({id:'r'+i,label:'R'+i});
  return {panels:[{id:'g',type:'gantt',title:'요청 타임라인',lanes:lanes,items:items,horizon:t+1},{id:'kv',type:'grid',title:'KV cache 블록',cols:8},{id:'q',type:'queue',title:'대기 큐'},{id:'u',type:'bars',title:'메모리 사용'}],steps:steps};
}`;
const SPEC = { title: 'Paged KV-cache 시뮬레이터', description: '블록 단위 할당으로 요청이 들어오고 끝날 때 KV 블록이 어떻게 쓰이고 반환되는지 본다.', legend: [{ color: 0, label: 'R0' }, { color: 1, label: 'R1' }], params: [{ key: 'blocks', label: 'KV 블록 수', min: 8, max: 32, step: 4, value: 16 }, { key: 'reqs', label: '요청 수', min: 3, max: 8, step: 1, value: 5 }], code: SIM_CODE };

const MOCK = `(() => {
  window.__saved = []; window.__prompts = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const sample = async (input, o = {}) => {
    window.__prompts.push(input);
    const text = ${JSON.stringify(REVIEW)};
    let acc = '';
    for (let i = 0; i < text.length; i += 400) { acc = text.slice(0, i + 400); o.onText && o.onText({ text: acc, delta: text.slice(i, i + 400) }); await sleep(20); }
    return { text, truncated: false, modelTierApplied: 'default' };
  };
  sample.json = async (input, o) => { window.__prompts.push(input); await sleep(100); return ${JSON.stringify(SPEC)}; };
  sample.limits = async () => ({ maxPromptBytes: 262144 });
  window.claude = { use: async (n) => n === 'sample' ? sample : n === 'downloads' ? { save: async (r) => { window.__saved.push({ filename: r.filename, text: await r.data.text() }); return { status: 'saved' }; } } : null };
})();`;

(async () => {
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]); const f = path.join(WEB, u === '/' ? 'index.html' : u);
    if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    const ext = path.extname(f); res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream' }); res.end(fs.readFileSync(f));
  }).listen(0);
  const port = srv.address().port;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(MOCK);
  await ctx.route(/cdnjs\.cloudflare\.com/, (route) => {
    const url = route.request().url();
    for (const [re, rel] of CDN) if (re.test(url)) return route.fulfill({ path: path.join(NM, rel), contentType: rel.endsWith('css') ? 'text/css' : 'text/javascript' });
    if (/KaTeX.*fonts/.test(url)) return route.abort();
    route.abort();
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await page.goto(`http://localhost:${port}/`);
  await page.setInputFiles('#file', PDF);
  await page.waitForSelector('#card-gen:not([hidden])', { timeout: 120000 });
  console.log('extract status:', await page.textContent('#status-extract'));
  console.log('thumbs:', await page.locator('.thumb').count(), 'imgs loaded:', await page.locator('.thumb img').evaluateAll((a) => a.filter((i) => i.complete && i.naturalWidth > 0).length));
  await page.screenshot({ path: OUT + '/1-gallery.png', fullPage: true });
  await page.click('#gen');
  await page.waitForFunction(() => !document.querySelector('#regen-sim').hidden && document.querySelector('#sim-slot .tp'), null, { timeout: 60000 });
  console.log('gen status:', await page.textContent('#status-gen'));
  console.log('figures in review:', await page.locator('#review figure.fig').count(), await page.locator('#review figure.fig').evaluateAll((a) => a.map((f) => f.dataset.key)));
  console.log('katex nodes:', await page.locator('#review .katex').count(), 'script tags in review:', await page.locator('#review script').count(), 'opinion:', await page.locator('.callout.opinion').count());
  // player
  const step0 = await page.textContent('#sim-slot .tp-note');
  await page.click('#sim-slot .tp-btn:nth-child(4)'); await page.click('#sim-slot .tp-btn:nth-child(4)');
  console.log('note0:', step0, '\nnote after 2 clicks:', await page.textContent('#sim-slot .tp-note'));
  await page.locator('#sim-slot').scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + '/2-review.png', fullPage: true });
  await page.locator('#sim-slot').screenshot({ path: OUT + '/3-sim.png' });
  await page.click('#export');
  await page.waitForFunction(() => window.__saved.length, null, { timeout: 30000 });
  const saved = await page.evaluate(() => window.__saved[0]);
  fs.writeFileSync(OUT + '/export.html', saved.text);
  console.log('export:', saved.filename, saved.text.length, 'bytes; data-URL imgs:', (saved.text.match(/src="data:image/g) || []).length);
  // open exported file offline-ish (CDN routed) and check sim mounts
  const p2 = await ctx.newPage();
  p2.on('console', (m) => console.log('p2 console:', m.type(), m.text())); p2.on('pageerror', (e) => console.log('p2 pageerror', e.message));
  await p2.goto('file://' + OUT + '/export.html');
  await p2.waitForSelector('#sim-mount.tp', { timeout: 10000 });
  console.log('export sim mounted; steps note:', await p2.textContent('#sim-mount .tp-note'));
  await p2.screenshot({ path: OUT + '/4-export.png', fullPage: true });
  console.log('prompt chars:', await page.evaluate(() => window.__prompts.map((p) => p.length)));
  console.log('console errors:', errors);
  await browser.close(); srv.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
