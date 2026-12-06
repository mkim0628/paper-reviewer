// node test/debug.js <id> <page(1-based)> [label]   : dump JS blocks/captions/candidates for one page
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js'); const fs = require('fs'); const PE = require('../extractor.js');
(async () => {
  const [id, pg, label] = process.argv.slice(2);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(`../cache/${id}/paper.pdf`)), verbosity: 0 }).promise;
  const out = await PE.analyze(pdfjs, doc);
  const P = out._pages[+pg - 1]; P.debug = [];
  const caps = PE._internal.findCaptions(P.blocks);
  console.log('captions:', caps.map((c) => c.block.text.slice(0, 30).replace(/\n/g, ' ') + ' ' + [c.block.bbox.x0, c.block.bbox.y0, c.block.bbox.x1, c.block.bbox.y1].map(Math.round)));
  PE._internal.extractPage(+pg - 1, P, caps, out.layout, null, new Set());
  const r = (o) => o ? [o.x0, o.y0, o.x1, o.y1].map((v) => Math.round(v)) : null;
  for (const d of P.debug) if (!label || d.label === label) console.log(d.label, 'cap', r(d.crect), 'chosen', d.chosen, JSON.stringify(Object.fromEntries(Object.entries(d.cand).map(([k, c]) => [k, { s: c.score, x: c.xname, u: r(c.u), reg: r(c.reg) }]))));
  if (label === 'blocks') for (const b of P.blocks) console.log(r(b.bbox), 'n', b.nlines, 'wpl', b.wpl.toFixed(1), 'al', b.alpha.toFixed(2), 'sz', b.size, b.isHf ? 'HF' : '', PE._internal.bodyLike(b) ? 'BODY' : '', b.isHeading ? 'HEAD' : '', JSON.stringify(b.text.slice(0, 40)));
})();
