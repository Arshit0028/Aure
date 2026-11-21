# Play Store listing assets

Built from `frontend/public/nemr.jpg`, the NEMR mark. The Capacitor project shipped the stock
Capacitor logo until now; Google rejects placeholder art in a listing, and an ERP a customer pays
for should not carry someone else's mark on the home screen.

| File | Where it goes | Spec Play enforces |
|---|---|---|
| `play-icon-512.png` | Store listing → App icon | 512×512, 32-bit PNG, **no alpha** |
| `play-feature-graphic-1024x500.png` | Store listing → Feature graphic | 1024×500, required to publish |
| `screenshots/*.png` | Store listing → Phone screenshots | ≥2 of them, 320–3840px a side, longest ≤ 2.3× shortest |

The screenshots are 1080×2400 (2.22:1), taken from the running app at a 360×800 CSS viewport so
they show the real phone layout rather than a shrunken desktop one.

The launcher icons themselves are not here — they are generated straight into
`app/src/main/res/mipmap-*/` (`ic_launcher`, `ic_launcher_round`, `ic_launcher_foreground` at five
densities) along with the splash images.

## Rebuilding them

The generator lives at `tools/make-store-assets.py`:

```bash
python3 tools/make-store-assets.py
```

It needs Pillow and the Inter font (`/usr/share/fonts/opentype/inter`). Everything it writes is
checked in, so you only need to run it if the logo or the wording changes.

## Retaking the screenshots

The three here came from a nearly empty demo database — one sales order, four customers. They are
real, but a listing reads better with a busy screen. To retake against a plant with real data,
point a headless browser at the running app:

```js
// 360x800 CSS at dpr 3 = 1080x2400 px
const ctx = await browser.newContext({
  viewport: { width: 360, height: 800 }, deviceScaleFactor: 3, isMobile: true,
});
```

and capture `/sales/orders`, `/o2c`, `/sales/customers`, `/sales/payment-follow-ups` and
`/sales/quotations`. Four to eight screenshots is the useful range.
