"""Build the Android launcher icons and the Play listing assets from the NEMR logo.

The Capacitor project still carried the stock Capacitor mark. Google rejects
placeholder art in a store listing, and an ERP a customer pays for should not
ship someone else's logo on the home screen.

Run:  python3 make_icons.py
"""
import os
from PIL import Image, ImageDraw, ImageFont

SRC   = "/home/user/Aure/frontend/public/nemr.jpg"
RES   = "/home/user/Aure/frontend/android/app/src/main/res"
STORE = "/home/user/Aure/frontend/android/store-assets"
INTER = "/usr/share/fonts/opentype/inter"

WHITE = (255, 255, 255, 255)
NAVY  = (14, 38, 84)       # the logo's dark ring
IRIS  = (99, 80, 230)      # --color-iris-500, the app's accent


def logo():
    """The mark, cropped tight to its ink, on a transparent canvas."""
    im = Image.open(SRC).convert("RGBA")
    # the source sits on white: find the bounding box of anything that is not
    px = im.convert("RGB").load()
    w, h = im.size
    x0, y0, x1, y1 = w, h, 0, 0
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            r, g, b = px[x, y]
            if r < 243 or g < 243 or b < 243:
                if x < x0: x0 = x
                if y < y0: y0 = y
                if x > x1: x1 = x
                if y > y1: y1 = y
    side = max(x1 - x0, y1 - y0)
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    half = side // 2 + 4
    box = im.crop((cx - half, cy - half, cx + half, cy + half)).convert("RGBA")
    # drop the white field so the mark can sit on any background
    d = box.load()
    for y in range(box.size[1]):
        for x in range(box.size[0]):
            r, g, b, a = d[x, y]
            if r > 246 and g > 246 and b > 246:
                d[x, y] = (r, g, b, 0)
    return box


def on_white(mark, size, cover):
    """The mark centred on an opaque white square, filling `cover` of it."""
    out = Image.new("RGBA", (size, size), WHITE)
    s = int(size * cover)
    m = mark.resize((s, s), Image.LANCZOS)
    out.alpha_composite(m, ((size - s) // 2, (size - s) // 2))
    return out


def circular(img):
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).ellipse((0, 0, img.size[0] - 1, img.size[1] - 1), fill=255)
    out = img.copy()
    out.putalpha(mask)
    return out


def main():
    mark = logo()
    os.makedirs(STORE, exist_ok=True)

    # --- launcher icons -----------------------------------------------------
    # legacy square + round: 48dp at each density
    for folder, px in [("mdpi", 48), ("hdpi", 72), ("xhdpi", 96),
                       ("xxhdpi", 144), ("xxxhdpi", 192)]:
        d = f"{RES}/mipmap-{folder}"
        os.makedirs(d, exist_ok=True)
        square = on_white(mark, px, 0.84)
        square.convert("RGB").save(f"{d}/ic_launcher.png")
        circular(square).save(f"{d}/ic_launcher_round.png")

        # adaptive foreground: a 108dp canvas whose middle 66dp is the only part
        # guaranteed to survive the launcher's mask, so the mark fills 0.60 of it
        fg_px = round(px * 108 / 48)
        fg = Image.new("RGBA", (fg_px, fg_px), (0, 0, 0, 0))
        s = int(fg_px * 0.60)
        fg.alpha_composite(mark.resize((s, s), Image.LANCZOS),
                           ((fg_px - s) // 2, (fg_px - s) // 2))
        fg.save(f"{d}/ic_launcher_foreground.png")

    # --- splash -------------------------------------------------------------
    for folder, px in [("drawable", 480), ("drawable-port-mdpi", 320),
                       ("drawable-port-hdpi", 480), ("drawable-port-xhdpi", 720),
                       ("drawable-port-xxhdpi", 960), ("drawable-port-xxxhdpi", 1280),
                       ("drawable-land-mdpi", 480), ("drawable-land-hdpi", 800),
                       ("drawable-land-xhdpi", 1280), ("drawable-land-xxhdpi", 1600),
                       ("drawable-land-xxxhdpi", 1920)]:
        d = f"{RES}/{folder}"
        if not os.path.isdir(d):
            continue
        land = "land" in folder
        w, h = (px, round(px * 0.62)) if land else (px, round(px * 1.6))
        sp = Image.new("RGBA", (w, h), WHITE)
        s = int(min(w, h) * 0.38)
        sp.alpha_composite(mark.resize((s, s), Image.LANCZOS),
                           ((w - s) // 2, (h - s) // 2))
        sp.convert("RGB").save(f"{d}/splash.png")

    # --- Play listing icon: 512x512, 32-bit PNG, no transparency ------------
    on_white(mark, 512, 0.80).convert("RGB").save(f"{STORE}/play-icon-512.png")

    # --- Play feature graphic: 1024x500 -------------------------------------
    W, H = 1024, 500
    fx = Image.new("RGB", (W, H), NAVY)
    dr = ImageDraw.Draw(fx)
    for x in range(W):                       # navy -> iris, left to right
        t = x / (W - 1)
        dr.line([(x, 0), (x, H)], fill=tuple(
            round(NAVY[i] + (IRIS[i] - NAVY[i]) * t) for i in range(3)))
    disc = Image.new("RGBA", (260, 260), (0, 0, 0, 0))
    ImageDraw.Draw(disc).ellipse((0, 0, 259, 259), fill=WHITE)
    disc.alpha_composite(mark.resize((200, 200), Image.LANCZOS), (30, 30))
    fx.paste(disc, (74, 120), disc)
    # Play crops the outer edges of a feature graphic on some surfaces, so the
    # text is fitted inside a margin rather than set at a fixed size.
    left, right = 392, W - 64
    title = ImageFont.truetype(f"{INTER}/InterDisplay-Bold.otf", 76)
    dr.text((left, 170), "NEMR Sales", font=title, fill=(255, 255, 255))
    line = "Orders, dispatch and payments"
    for pt in range(34, 17, -1):
        sub = ImageFont.truetype(f"{INTER}/Inter-Medium.otf", pt)
        if dr.textlength(line, font=sub) <= right - left:
            break
    dr.text((left + 4, 268), line, font=sub, fill=(222, 218, 255))
    fx.save(f"{STORE}/play-feature-graphic-1024x500.png")

    print("launcher icons + splash written under", RES)
    print("store assets written under", STORE)


main()


def notification_icon():
    """Android masks a status-bar icon to its alpha and tints it, so anything
    with colour arrives as a grey blob. This writes a white silhouette of the
    mark at the five densities Android looks for."""
    im = Image.open(SRC).convert("L")           # luminance: the mark is dark on white
    w, h = im.size
    mask = Image.new("L", (w, h), 0)
    src = im.load()
    dst = mask.load()
    for y in range(h):
        for x in range(w):
            v = src[x, y]
            dst[x, y] = 0 if v > 238 else 255   # ink becomes opaque, paper transparent
    box = mask.getbbox()
    mask = mask.crop(box)
    side = max(mask.size)
    square = Image.new("L", (side, side), 0)
    square.paste(mask, ((side - mask.size[0]) // 2, (side - mask.size[1]) // 2))

    for folder, px in [("mdpi", 24), ("hdpi", 36), ("xhdpi", 48),
                       ("xxhdpi", 72), ("xxxhdpi", 96)]:
        d = f"{RES}/drawable-{folder}"
        os.makedirs(d, exist_ok=True)
        # Android's own guidance: the glyph fills the middle ~70% of the canvas
        glyph = square.resize((round(px * 0.72), round(px * 0.72)), Image.LANCZOS)
        out = Image.new("RGBA", (px, px), (255, 255, 255, 0))
        white = Image.new("RGBA", glyph.size, (255, 255, 255, 255))
        out.paste(white, ((px - glyph.size[0]) // 2, (px - glyph.size[1]) // 2), glyph)
        out.save(f"{d}/ic_stat_nemr.png")
    print("notification icons written under", RES)


notification_icon()
