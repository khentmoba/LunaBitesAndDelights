"""Build the variable WOFF2 fonts the kiosk and staff pages serve.

The kiosk used to ship one static instance per weight cut from the upstream
variable font (`Bricolage-400..800.woff2`): 62 KB across five files for the
weights the pages paint. One variable file covers the same weights in 25 KB and
one request instead of five.

The character set comes from `tool/fonts/kiosk-charset-bricolage.txt` — the
union of the retired static instances, so no glyph the pages render can
silently fall back to a system font. Bricolage is pinned to opsz 20 / wdth 100,
matching the instances the Flutter app shipped.

Caveat stays on its two static instances: subsetting the upstream variable
Caveat keeps ~2x the glyphs through its `calt` closure, so the variable file
(59 KB) is larger than both statics together (37 KB).

    python tool/build_kiosk_fonts.py

Sources are downloaded from Google Fonts on first run and cached in
`tool/fonts/.cache/` (git-ignored), verified against the pinned SHA-256 in
`SOURCES`. The built files are committed.
"""
import hashlib
import sys
import urllib.request
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "tool" / "fonts" / ".cache"
OUT_DIR = ROOT / "app" / "public" / "kiosk" / "fonts"

SOURCES = {
    "bricolage": {
        "url": (
            "https://raw.githubusercontent.com/google/fonts/main/ofl/"
            "bricolagegrotesque/BricolageGrotesque%5Bopsz%2Cwdth%2Cwght%5D.ttf"
        ),
        "file": "BricolageGrotesque.ttf",
        # Pinned so a rebuild reproduces the committed file instead of silently
        # tracking upstream drift (the statics were cut from an older revision).
        "sha256": "413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682",
        # The retired statics were cut at opsz 20 / wdth 100; pin both so the
        # outlines match and only the weight axis stays variable.
        "pins": {"opsz": 20, "wdth": 100},
        "out": "Bricolage-var.woff2",
    },
}

# Layout features the retired instances kept (kerning, common ligatures).
LAYOUT_FEATURES = ["kern", "liga", "clig", "calt", "ccmp", "locl", "mark", "mkmk", "tnum"]


def charset(name):
    path = ROOT / "tool" / "fonts" / f"kiosk-charset-{name}.txt"
    if not path.exists():
        raise SystemExit(f"missing {path}")
    codepoints = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        codepoints.add(int(line, 16))
    return codepoints


def source_for(spec):
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / spec["file"]
    if not path.exists():
        print(f"downloading {spec['url']}")
        urllib.request.urlretrieve(spec["url"], path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != spec["sha256"]:
        raise SystemExit(
            f"{path.name}: sha256 {digest} != pinned {spec['sha256']}; "
            "upstream changed — verify the new outlines, then update the pin"
        )
    return path


def build(name):
    spec = SOURCES[name]
    font = TTFont(source_for(spec))
    # Instancing stamps head.modified with the current time; restore the source
    # timestamps so a rebuild is byte-identical to the committed file.
    created, modified = font["head"].created, font["head"].modified
    if spec["pins"]:
        font = instancer.instantiateVariableFont(font, spec["pins"], inplace=False)
    options = subset.Options()
    options.layout_features = LAYOUT_FEATURES
    options.name_IDs = ["*"]
    options.name_legacy = True
    options.notdef_outline = True
    options.recalc_bounds = False
    options.recalc_timestamp = False
    options.drop_tables += ["DSIG"]
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=charset(name))
    subsetter.subset(font)
    font["head"].created = created
    font["head"].modified = modified
    font.recalcTimestamp = False
    font.flavor = "woff2"
    out = OUT_DIR / spec["out"]
    font.save(out)
    covered = set(font.getBestCmap())
    missing = charset(name) - covered
    if missing:
        raise SystemExit(f"{spec['out']}: missing {len(missing)} codepoints: {sorted(missing)}")
    print(f"{spec['out']}: {out.stat().st_size:,} B, {len(covered)} codepoints")


def main():
    for name in SOURCES:
        build(name)


if __name__ == "__main__":
    sys.exit(main())
