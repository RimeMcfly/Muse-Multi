#!/usr/bin/env python3
"""Generate the transparent app icon.

One artwork is used everywhere — taskbar, window, desktop, Start menu,
Start tile, executable and installer — so the tile never shows a different
icon from the taskbar. The blue hand-drawn M follows Muse's visual
language, above a white account-list card with three avatar rows and three
lines, on a transparent background so the Start tile shows no dark or light
square behind the mark. The card keeps a border and soft shadow so it stays
readable on both light and dark backgrounds.
"""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
SIZE = 1024
SCALE = 4
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def sc(value):
    return int(round(value * SCALE))


def box(values):
    return tuple(sc(value) for value in values)


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_muse_m(image):
    """Draw one continuous rounded blue M stroke, peaks descending L-to-R."""
    points = [
        (190, 420),
        (350, 185),
        (310, 590),
        (505, 240),
        (478, 590),
        (665, 325),
        (648, 590),
        (832, 455),
    ]
    mask = Image.new("L", image.size, 0)
    draw = ImageDraw.Draw(mask)
    draw.line(
        [(sc(x), sc(y)) for x, y in points],
        fill=255,
        width=sc(112),
        joint="curve",
    )
    for x, y in (points[0], points[-1]):
        draw.ellipse(box((x - 56, y - 56, x + 56, y + 56)), fill=255)

    strip = Image.new("RGBA", (image.size[0], 1))
    pixels = strip.load()
    left = (4, 82, 255)
    right = (0, 150, 255)
    for x in range(image.size[0]):
        ratio = max(0.0, min(1.0, (x / SCALE - 110) / 800))
        pixels[x, 0] = (*lerp(left, right, ratio), 255)
    image.paste(strip.resize(image.size), (0, 0), mask)


def draw_avatar(image, cx, cy, radius, fill, silhouette, outline=None):
    size = image.size[0]
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(layer).ellipse(
        box((cx - radius, cy - radius, cx + radius, cy + radius)),
        fill=(*fill, 255),
    )

    person = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(person)
    head_radius = radius * 0.34
    head_y = cy - radius * 0.20
    draw.ellipse(
        box((cx - head_radius, head_y - head_radius, cx + head_radius, head_y + head_radius)),
        fill=(*silhouette, 255),
    )
    draw.ellipse(
        box((cx - radius * 0.58, cy + radius * 0.18, cx + radius * 0.58, cy + radius * 1.05)),
        fill=(*silhouette, 255),
    )
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse(
        box((cx - radius, cy - radius, cx + radius, cy + radius)), fill=255
    )
    person.putalpha(ImageChops.multiply(person.getchannel("A"), mask))
    layer.alpha_composite(person)

    if outline:
        ImageDraw.Draw(layer).ellipse(
            box((cx - radius, cy - radius, cx + radius, cy + radius)),
            outline=(*outline, 255),
            width=sc(10),
        )
    image.alpha_composite(layer)


def finish(image):
    return image.resize((SIZE, SIZE), Image.Resampling.LANCZOS)


def draw_account_card(image):
    """White rounded card: three small avatars, each with one line beside it."""
    size = image.size[0]
    card = (235, 665, 790, 905)
    shadow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        box((card[0], card[1] + 12, card[2], card[3] + 12)),
        radius=sc(55),
        fill=(30, 41, 59, 70),
    )
    image.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(sc(14))))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(
        box(card), radius=sc(55), fill=(255, 255, 255, 255),
        outline=(203, 213, 225, 255), width=sc(4),
    )
    rows = [
        (722, (4, 110, 255), (255, 255, 255), (30, 41, 59), 725),
        (785, (125, 190, 250), (255, 255, 255), (55, 70, 90), 682),
        (848, (203, 216, 230), (90, 105, 125), (125, 140, 160), 612),
    ]
    for cy, fill, silhouette, line_color, line_end in rows:
        draw_avatar(image, 322, cy, 29, fill, silhouette)
        ImageDraw.Draw(image).rounded_rectangle(
            box((388, cy - 13, line_end, cy + 13)),
            radius=sc(13),
            fill=(*line_color, 255),
        )


def make_icon():
    image = Image.new("RGBA", (SIZE * SCALE, SIZE * SCALE), (0, 0, 0, 0))
    draw_muse_m(image)
    draw_account_card(image)
    return finish(image)


def save_icon(image, stem):
    png = BUILD / f"{stem}.png"
    ico = BUILD / f"{stem}.ico"
    image.save(png)
    image.save(ico, format="ICO", sizes=ICO_SIZES)
    print(f"Wrote {png} and {ico}")


def save_tile_assets(image):
    """Write transparent Start-tile logos and their VisualElements manifest."""
    for size in (150, 70):
        logo = image.resize((size, size), Image.Resampling.LANCZOS)
        path = BUILD / f"MuseMultiAccountDesktop-{size}.png"
        logo.save(path)
        print(f"Wrote {path}")
    manifest = BUILD / "MuseMultiAccountDesktop.VisualElementsManifest.xml"
    manifest.write_text(
        '<Application xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n'
        '  <VisualElements BackgroundColor="transparent" '
        'ShowNameOnSquare150x150Logo="on" ForegroundText="dark" '
        'Square150x150Logo="Assets\\MuseMultiAccountDesktop-150.png" '
        'Square70x70Logo="Assets\\MuseMultiAccountDesktop-70.png"/>\n'
        '</Application>\n',
        encoding="utf-8",
    )
    print(f"Wrote {manifest}")


def main():
    BUILD.mkdir(exist_ok=True)
    icon = make_icon()
    # Same artwork under every name the app and installer reference, so the
    # taskbar, tile, shortcuts and executable always match.
    save_icon(icon, "icon-light")
    save_icon(icon, "icon-dark")
    save_icon(icon, "icon")
    save_tile_assets(icon)


if __name__ == "__main__":
    main()
