// node test/parts.js <id> <page> <captionLabel>: list gfx rects/blocks inside the 'up' region sorted by y1
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js'); const fs = require('fs'); const PE = require('../extractor.js');
(async () => {
  const [id, pg, ylo, yhi, xlo, xhi] = process.argv.slice(2);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(`../cache/${id}/paper.pdf`)), verbosity: 0 }).promise;
  const out = await PE.analyze(pdfjs, doc);
  const P = out._pages[+pg - 1];
  const r = (o) => [o.x0, o.y0, o.x1, o.y1].map((v) => +v.toFixed(0));
  const sel = (o) => o.y1 >= +ylo && o.y0 <= +yhi && o.x1 >= +xlo && o.x0 <= +xhi;
  const g = P.gfx.filter(sel).sort((a, b) => b.y1 - a.y1);
  console.log('gfx count in window', g.length); for (const o of g.slice(0, 25)) console.log(' g', r(o));
  for (const b of P.blocks.filter((b) => sel(b.bbox))) console.log(' b', r(b.bbox), b.nlines, JSON.stringify(b.text.slice(0, 30)));
})();
