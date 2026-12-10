"""Draw the app icon: court-blue tile, white baseline with hour ticks, optic-yellow ball and its window.
python3 scripts/make-icons.py  (needs Pillow)"""
from pathlib import Path
from PIL import Image, ImageDraw

COURT = (42, 92, 147)
PAINT = (255, 255, 255)
BALL = (228, 242, 76)
OUT = Path(__file__).resolve().parent.parent / "icons"


def draw(size: int, scale: float = 1.0) -> Image.Image:
    ss = 4  # supersample for smooth edges
    S = size * ss
    img = Image.new("RGB", (S, S), COURT)
    d = ImageDraw.Draw(img)

    def p(v):  # position inside the (optionally shrunk) safe area
        return S * (0.5 + (v - 0.5) * scale)

    def w(v):
        return S * v * scale

    # faint court frame
    inset = 0.09
    d.rectangle([p(inset), p(inset), p(1 - inset), p(1 - inset)], outline=PAINT, width=int(w(0.010)))
    frame = Image.new("RGB", (S, S), COURT)
    img = Image.blend(frame, img, 0.22)
    d = ImageDraw.Draw(img)

    # baseline + ticks
    y = p(0.72)
    x0, x1 = p(0.13), p(0.87)
    d.rounded_rectangle([x0, y - w(0.016), x1, y + w(0.016)], radius=w(0.016), fill=PAINT)
    for i in range(7):
        x = x0 + (x1 - x0) * i / 6
        d.rounded_rectangle([x - w(0.011), y - w(0.075), x + w(0.011), y], radius=w(0.011), fill=PAINT)

    # selected window on the baseline
    d.rounded_rectangle([p(0.43), y - w(0.034), p(0.69), y + w(0.034)], radius=w(0.02), fill=BALL)

    # the ball
    cx, cy, r = p(0.56), p(0.40), w(0.215)
    seam = int(w(0.024))
    # two seams (arcs of large circles), clipped to the ball
    R = r * 1.05
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    ball_layer = Image.new("RGB", (S, S), BALL)
    bd = ImageDraw.Draw(ball_layer)
    bd.arc([cx - r - R * 1.55, cy - R, cx - r + R * 0.45, cy + R], start=-62, end=62, fill=PAINT, width=seam)
    bd.arc([cx + r - R * 0.45, cy - R, cx + r + R * 1.55, cy + R], start=118, end=242, fill=PAINT, width=seam)
    base = img.copy()
    d2 = ImageDraw.Draw(base)
    d2.ellipse([cx - r, cy - r, cx + r, cy + r], fill=BALL)
    base.paste(ball_layer, (0, 0), mask)
    return base.resize((size, size), Image.LANCZOS)


OUT.mkdir(exist_ok=True)
draw(512).save(OUT / "icon-512.png")
draw(192).save(OUT / "icon-192.png")
draw(180).save(OUT / "apple-touch-icon.png")
draw(512, scale=0.8).save(OUT / "icon-maskable-512.png")
print("icons written to", OUT)
