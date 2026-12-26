#!/usr/bin/env python3
"""Check that the bundled offline OCR (Tesseract.js) files are present."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "static" / "vendor" / "tesseract"

REQUIRED = [
    VENDOR / "tesseract.min.js",
    VENDOR / "worker.min.js",
    VENDOR / "tesseract-core.wasm",
    VENDOR / "tesseract-core.wasm.js",
    VENDOR / "lang" / "eng.traineddata",
]

def main() -> int:
    missing = [p for p in REQUIRED if not p.is_file()]
    if not missing:
        print("OK — all offline OCR files are present.")
        total = sum(p.stat().st_size for p in REQUIRED)
        print(f"Total size: {total / 1_000_000:.1f} MB")
        return 0
    print("Missing OCR files:")
    for p in missing:
        print(f"  - {p.relative_to(ROOT)}")
    print()
    print("These files ship with the repository. If you removed them,")
    print("restore them from a full release archive or enable Git LFS.")
    return 1

if __name__ == "__main__":
    sys.exit(main())
