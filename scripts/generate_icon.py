#!/usr/bin/env python3
"""Generate transparent light and dark app icons.

The blue hand-drawn M follows Muse's visual language. The light icon uses
the account-list motif; the dark icon uses three overlapping avatars. Both
icons have transparent backgrounds so the Windows Start tile does not show a
dark or light square behind the mark.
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


def make_light_icon():
    image = Image.new("RGBA", (SIZE * SCALE, SIZE * SCALE), (0, 0, 0, 0))
    draw_muse_m(image)

    shadow = Image.new("RGBA", image.size, (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        box((232, 678, 792, 918)), radius=sc(52), fill=(35, 55, 85, 58)
    )
    image.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(sc(14))))

    ImageDraw.Draw(image).rounded_rectangle(
        box((232, 665, 792, 905)),
        radius=sc(52),
        fill=(255, 255, 255, 218),
        outline=(213, 222, 234, 255),
        width=sc(4),
    )
    rows = [
        (725, (10, 132, 255), (255, 255, 255), 330, (39, 52, 73)),
        (785, (100, 181, 255), (255, 255, 255), 285, (59, 74, 97)),
        (845, (199, 216, 234), (107, 122, 144), 225, (122, 135, 153)),
    ]
    for y, fill, silhouette, line_width, line_color in rows:
        draw_avatar(image, 325, y, 28, fill, silhouette)
        ImageDraw.Draw(image).rounded_rectangle(
            box((385, y - 11, 385 + line_width, y + 11)),
            radius=sc(11),
            fill=(*line_color, 255),
        )
    return finish(image)


def make_dark_icon():
    image = Image.new("RGBA", (SIZE * SCALE, SIZE * SCALE), (0, 0, 0, 0))
    draw_muse_m(image)
    outline = (10, 11, 14)
    draw_avatar(image, 418, 825, 70, (10, 132, 255), (255, 255, 255), outline)
    draw_avatar(image, 606, 825, 70, (234, 244, 255), (16, 19, 26), outline)
    draw_avatar(image, 512, 715, 70, (169, 214, 255), (16, 19, 26), outline)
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
    light = make_light_icon()
    dark = make_dark_icon()
    save_icon(light, "icon-light")
    save_icon(dark, "icon-dark")
    # The executable and installer need one static icon; use the light one.
    # At runtime the window and shortcuts switch with the Windows theme.
    save_icon(light, "icon")
    save_tile_assets(light)


if __name__ == "__main__":
    main()
