# Kiosk fonts

The kiosk and staff pages load these fonts from `/kiosk/fonts/`.

| File | Weights | Built by |
|---|---|---|
| `Bricolage-var.woff2` | 400–800 (variable) | `python tool/build_kiosk_fonts.py` |
| `Caveat-600.woff2`, `Caveat-700.woff2` | 600, 700 (static) | Flutter app bundle, byte for byte |
| `material-icons.woff2` | icon subset | Flutter app bundle |

`Bricolage-var.woff2` replaced the five static `Bricolage-400..800.woff2` instances the
Flutter app shipped: one file and one request cover the same five weights in 25 KB instead
of 62 KB. It is cut from the upstream variable font at opsz 20 / wdth 100 (the axes the
statics were instanced at) and subset to `tool/fonts/kiosk-charset-bricolage.txt`, the union
of those instances, so no glyph the pages render falls back to a system font.

Caveat stays on its two static instances. Subsetting the upstream variable Caveat keeps
about twice as many glyphs through its `calt` closure, so the variable file (59 KB) is
larger than both statics together (37 KB).

Caveat and Material Icons were the Flutter app's bundled fonts, kept byte for byte so the
TypeScript pages draw the same glyphs. Bricolage is the rebuilt variable file above.

| Local files | Upstream source | License |
|---|---|---|
| `Bricolage-var.woff2` (opsz 20, wdth 100) | https://github.com/google/fonts/blob/main/ofl/bricolagegrotesque/BricolageGrotesque%5Bopsz%2Cwdth%2Cwght%5D.ttf | `OFL-Bricolage.txt` |
| `Caveat-600.woff2`, `Caveat-700.woff2` | https://github.com/google/fonts/blob/main/ofl/caveat/Caveat%5Bwght%5D.ttf | `OFL-Caveat.txt` |

The CSS family names are `Bricolage` (printed type) and `Caveat` (handwritten marks only).
`material-icons.woff2` is the Material Icons subset the pages use. The storefront serves
WOFF2 subsets of the same fonts from `app/public/fonts/`.
