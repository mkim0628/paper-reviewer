const pdfjs = require('pdfjs-dist/legacy/build/pdf.js'); const fs = require('fs');
(async () => {
  const [id, pg, y0, y1] = process.argv.slice(2);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(`../cache/${id}/paper.pdf`)), verbosity: 0 }).promise;
  const page = await doc.getPage(+pg); const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  let prev = null;
  for (const it of tc.items) {
    const M = pdfjs.Util.transform(vp.transform, it.transform);
    if (M[5] < +y0 || M[5] > +y1) continue;
    const gap = prev && Math.abs(prev.base - M[5]) < 2 ? (M[4] - prev.x1).toFixed(1) : '';
    console.log(JSON.stringify(it.str), 'x', M[4].toFixed(1), '-', (M[4] + it.width).toFixed(1), 'base', M[5].toFixed(1), 'size', Math.hypot(M[2], M[3]).toFixed(1), 'gap', gap);
    prev = { x1: M[4] + it.width, base: M[5] };
  }
})();
