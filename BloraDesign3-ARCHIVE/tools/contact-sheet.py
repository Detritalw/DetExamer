"""Assemble screenshots into a labelled grid: contact-sheet.py out.png cols crop(x,y,w,h) scale img1 [img2 ...]"""
import sys
from PIL import Image, ImageDraw
out, cols, crop, scale, *imgs = sys.argv[1:]
cols, scale = int(cols), float(scale)
x, y, w, h = map(int, crop.split(','))
tw, th = int(w * scale), int(h * scale) + 18
rows = (len(imgs) + cols - 1) // cols
sheet = Image.new('RGB', (cols * tw, rows * th), 'white')
draw = ImageDraw.Draw(sheet)
for i, p in enumerate(imgs):
    im = Image.open(p).crop((x, y, x + w, y + h)).resize((tw, th - 18))
    cx, cy = (i % cols) * tw, (i // cols) * th
    sheet.paste(im, (cx, cy + 18))
    draw.text((cx + 6, cy + 3), p.rsplit('/', 1)[-1].replace('.png', ''), fill='black')
sheet.save(out)
print(out)
