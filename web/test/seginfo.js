const pdfjs = require('pdfjs-dist/legacy/build/pdf.js'); const fs = require('fs'); const PE = require('../extractor.js');
(async () => {
  const [id, pg, txt] = process.argv.slice(2);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(`../cache/${id}/paper.pdf`)), verbosity: 0 }).promise;
  const out = await PE.analyze(pdfjs, doc);
  for (const b of out._pages[+pg - 1].blocks) if (b.text.startsWith(txt)) {
    console.log('block', [b.bbox.x0, b.bbox.y0, b.bbox.x1, b.bbox.y1].map(Math.round));
    for (const s of b.segs) console.log('  seg', [s.x0, s.y0, s.x1, s.y1].map((v) => +v.toFixed(1)), 'base', s.base.toFixed(1), JSON.stringify(s.text.slice(0, 50)));
  }
})();
