#!/usr/bin/env python3
"""Generate the app icon. Original silver/violet desktop-link artwork."""

from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
SIZE = 1024


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size, size), radius=radius, fill=255)
    return mask


def main() -> None:
    BUILD.mkdir(exist_ok=True)
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    gradient = Image.new("RGBA", (SIZE, SIZE))
    pixels = gradient.load()
    top = (226, 222, 255)
    middle = (124, 92, 255)
    bottom = (38, 28, 82)
    for y in range(SIZE):
        ratio = y / (SIZE - 1)
        if ratio < 0.55:
            local = ratio / 0.55
            color = tuple(round(top[i] + (middle[i] - top[i]) * local) for i in range(3))
        else:
            local = (ratio - 0.55) / 0.45
            color = tuple(round(middle[i] + (bottom[i] - middle[i]) * local) for i in range(3))
        for x in range(SIZE):
            pixels[x, y] = (*color, 255)
    image.paste(gradient, (0, 0), rounded_mask(SIZE, 210))

    draw = ImageDraw.Draw(image)
    # Monitor
    draw.rounded_rectangle((190, 230, 834, 700), radius=54, fill=(24, 20, 42, 255), outline=(255, 255, 255, 235), width=28)
    draw.rounded_rectangle((238, 278, 786, 652), radius=34, fill=(244, 241, 255, 255))
    # Account rail dots inside the monitor
    for index, y in enumerate((350, 465, 580)):
        fill = (124, 92, 255, 255) if index == 1 else (190, 180, 230, 255)
        draw.ellipse((282, y - 34, 350, y + 34), fill=fill)
    # Chat lines
    for y, width in ((350, 300), (430, 340), (510, 250)):
        draw.rounded_rectangle((405, y - 18, 405 + width, y + 18), radius=18, fill=(72, 58, 122, 255))
    # Stand
    draw.rounded_rectangle((462, 700, 562, 790), radius=18, fill=(255, 255, 255, 235))
    draw.rounded_rectangle((330, 790, 694, 838), radius=24, fill=(255, 255, 255, 235))
    # Link node
    draw.ellipse((735, 610, 875, 750), fill=(67, 209, 124, 255), outline=(255, 255, 255, 255), width=22)
    draw.line((770, 680, 840, 680), fill=(255, 255, 255, 255), width=24)
    draw.line((805, 645, 805, 715), fill=(255, 255, 255, 255), width=24)

    png = BUILD / "icon.png"
    ico = BUILD / "icon.ico"
    image.save(png)
    image.save(
        ico,
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print(f"Wrote {png} and {ico}")


if __name__ == "__main__":
    main()
