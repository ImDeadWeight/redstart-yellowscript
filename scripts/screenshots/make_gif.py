"""The README slideshow: docs/screenshots/NN-*.png → docs/screenshots/tour.gif,
one captioned frame per screen. Run shoot.mjs first. Needs Pillow, and the
Segoe UI fonts (Windows)."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

SLIDES = [
    ("login", "Finds the Nest on your network, and signs in with your Redstart account"),
    ("working", "Reads, searches and plans before it touches anything"),
    ("approval", "Every write is a diff you review, with a checkpoint taken first"),
    ("question", "Asks you when the decision is yours to make"),
    ("done", "Runs the project's tests, then shows what changed, ready to revert"),
    ("settings", "Every setting on one page, for you or for this workspace"),
]

src = Path(__file__).resolve().parents[2] / "docs" / "screenshots"
out = src / "tour.gif"
W, H = 620, 900  # 1x of the 2x screenshots
BAND = 64
BG = (24, 24, 24)
ACCENT = (249, 115, 22)
TEXT = (230, 230, 230)
MUTED = (150, 150, 150)

title_font = ImageFont.truetype("C:/Windows/Fonts/seguisb.ttf", 17)
small_font = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 13)

frames = []
for i, (name, caption) in enumerate(SLIDES):
    shot = Image.open(src / f"{i + 1:02d}-{name}.png").convert("RGB").resize((W, H), Image.LANCZOS)
    frame = Image.new("RGB", (W, H + BAND), BG)
    frame.paste(shot, (0, BAND))
    d = ImageDraw.Draw(frame)
    d.rectangle([0, BAND - 3, W, BAND - 1], fill=ACCENT)
    d.text((18, 12), caption, font=title_font, fill=TEXT)
    # Progress: one dot per slide, this one filled.
    for j in range(len(SLIDES)):
        x = 18 + j * 14
        box = [x, 42, x + 7, 49]
        d.ellipse(box, fill=ACCENT if j == i else (70, 70, 70))
    d.text((18 + len(SLIDES) * 14 + 6, 37), f"{i + 1} / {len(SLIDES)}", font=small_font, fill=MUTED)
    frames.append(frame)

# One shared palette keeps the colours steady from frame to frame.
palette_src = Image.new("RGB", (W, (H + BAND) * len(frames)))
for i, f in enumerate(frames):
    palette_src.paste(f, (0, i * (H + BAND)))
palette = palette_src.quantize(colors=256, method=Image.Quantize.MEDIANCUT)
quantized = [f.quantize(palette=palette, dither=Image.Dither.NONE) for f in frames]
quantized[0].save(out, save_all=True, append_images=quantized[1:], duration=4000, loop=0, optimize=True)
print(out, out.stat().st_size // 1024, "KB")
