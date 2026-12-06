"""Dev tool: tile extracted crops into numbered contact sheets for eyeballing.
usage: python tools/contact_sheet.py <figures_dir> <out_prefix> [per_sheet=6]"""
import json, sys
from pathlib import Path
from PIL import Image, ImageDraw

d, prefix = Path(sys.argv[1]), sys.argv[2]
per = int(sys.argv[3]) if len(sys.argv) > 3 else 6
items = json.loads((d.parent / "figures.json").read_text())
items = [i for i in items if i["image"]]
W, H = 700, 420
for s in range(0, len(items), per):
    chunk = items[s:s + per]
    cols = 3; rows = (len(chunk) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * W, rows * H), "white")
    dr = ImageDraw.Draw(sheet)
    for k, it in enumerate(chunk):
        im = Image.open(d / it["image"]).convert("RGB")
        im.thumbnail((W - 20, H - 40))
        x, y = (k % cols) * W, (k // cols) * H
        sheet.paste(im, (x + 10, y + 30))
        dr.rectangle([x + 5, y + 25, x + 15 + im.width, y + 35 + im.height], outline=(200, 0, 0))
        dr.text((x + 10, y + 8), f"{it['label']} p{it['page']} {it['direction']} {' '.join(it['warnings'])}", fill=(0, 0, 0))
    sheet.save(f"{prefix}_{s // per}.png")
    print(f"{prefix}_{s // per}.png")
