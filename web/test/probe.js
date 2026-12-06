const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
const fs = require('fs');
(async () => {
  const data = new Uint8Array(fs.readFileSync('../cache/2309.06180/paper.pdf'));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: false, verbosity: 0 }).promise;
  const page = await doc.getPage(1);
  const vp = page.getViewport({ scale: 1 });
  console.log('viewport', vp.width, vp.height, vp.transform);
  const tc = await page.getTextContent();
  const ol = await page.getOperatorList();            // loads fonts into commonObjs
  const fontsSeen = new Set();
  for (const it of tc.items.slice(0, 400)) {
    if (!it.str.trim()) continue;
    if (it.str.startsWith('Figure 1')) {
      const M = pdfjs.Util.transform(vp.transform, it.transform);
      const f = page.commonObjs.has(it.fontName) ? page.commonObjs.get(it.fontName) : null;
      console.log(JSON.stringify(it.str.slice(0, 30)), 'M', M.map(v => +v.toFixed(2)), 'w', +it.width.toFixed(2), 'h', +it.height.toFixed(2),
        'font', it.fontName, f && { name: f.name, bold: f.bold, italic: f.italic, fb: f.fallbackName });
    }
  }
  const OPS = pdfjs.OPS;
  const names = {}; for (const k in OPS) names[OPS[k]] = k;
  const cnt = {}; for (const f of ol.fnArray) cnt[names[f]] = (cnt[names[f]] || 0) + 1;
  console.log(cnt);
  const i = ol.fnArray.indexOf(OPS.constructPath);
  console.log('constructPath args sample', JSON.stringify(ol.argsArray[i]).slice(0, 200));
  const j = ol.fnArray.indexOf(OPS.paintImageXObject);
  console.log('image args', j >= 0 ? JSON.stringify(ol.argsArray[j]).slice(0, 100) : 'none');
})();
