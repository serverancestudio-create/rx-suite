# RxSuite

**Standalone prescription writing tool with on-device handwriting recognition**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue.svg)](https://www.python.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey.svg)](#)

RxSuite is a completely self-contained desktop application for doctors.  
It runs in its own native window (no browser required), stores all data locally, and never phones home.

---

## Features

| Area | Capability |
|------|------------|
| **Prescription** | Live writing on a custom template image with overlay |
| **Template Editor** | Upload image · draw / move / resize fields · Auto or Manual font · Field Test |
| **Pharmacy** | Full CRUD for drugs + smart suggestions |
| **Disease Presets** | One-click apply of diagnosis + drug list |
| **History** | Searchable saved prescriptions with high-quality PNG export |
| **Handwriting** | Three parallel offline engines (personal samples + optional CNN + Tesseract.js) |
| **Backup** | Manual + automatic local backups |
| **Privacy** | 100 % local · listens only on `127.0.0.1` · zero network calls for core features |

---

## Requirements

- Python **3.10+**
- Windows / Linux / macOS
- For packaging to `.exe`: Windows + PyInstaller

```bash
pip install -r requirements.txt
```

### Optional (higher handwriting accuracy)

Place these two files in `static/data/` (they are **not** shipped in the repository):

| File | Size | Purpose |
|------|------|---------|
| `hw_cnn_weights.json` | ~1.4 MB | Character CNN |
| `handwriting_archive.json` | ~4 MB | Base sample archive |

Without them the application still works fully: Tesseract + your personal samples remain available.

> **Note about size**: the bundled Tesseract.js engine and English traineddata are about 30 MB.

---

## Quick Start

```bash
git clone https://github.com/YOUR_USERNAME/rx-suite.git
cd rx-suite
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python launcher.py
```

or simply:

```bash
python server.py
```

Both open the same native desktop window.  
All user data is stored in the local `./data` folder next to the executable/script.

---

## Building a Windows executable

1. Install dependencies on a **Windows** machine.
2. (Optional) Place `icon.ico` next to `launcher.py`.
3. Run:

```bat
build_windows.bat
```

**Recommended output**: the folder `dist\RxSuite\`  
Deliver the whole folder to the client (zip it).

A single-file (`--onefile`) alternative is documented inside the batch file.

---

## Project Structure

```
rx-suite/
├── launcher.py              # Desktop window entry point (pywebview)
├── server.py                # Flask routes + orchestration
├── rxsuite/                 # Core package
│   ├── __init__.py
│   ├── models.py            # SQLAlchemy models
│   └── config.py            # Paths, settings, defaults
├── requirements.txt
├── pyproject.toml
├── build_windows.bat        # PyInstaller helper (Windows)
├── scripts/check_ocr.py     # Verify offline OCR assets
├── tests/                   # Unit tests
├── LICENSE / CHANGELOG.md / CONTRIBUTING.md
├── templates/
│   └── index.html
├── static/
│   ├── css/app.css
│   ├── js/{app,recognizer}.js
│   ├── data/                # Optional CNN weights
│   └── vendor/tesseract/    # Offline OCR (bundled)
└── data/                    # Runtime only (gitignored)
```

---


## Running tests

```bash
pip install pytest
pytest
```

## Verify offline OCR assets

```bash
python scripts/check_ocr.py
```

## Data & Privacy

- Everything stays on the local machine.
- SQLite database, settings, samples and rendered prescriptions live under `./data`.
- No telemetry, no cloud, no external API calls for core functionality.
- You can point the prescriptions folder to a shared drive via the UI if desired.

---

## فارسی

**RxSuite** — ابزار کاملاً مستقل نوشتن نسخه با تشخیص دست‌خط روی دستگاه.

- بدون نیاز به مرورگر؛ پنجرهٔ بومی دسکتاپ
- قالب‌ساز حرفه‌ای، داروخانه، پیش‌فرض بیماری، تاریخچه
- سه موتور تشخیص دست‌خط موازی (آفلاین)
- تمام داده‌ها فقط روی رایانهٔ خودتان ذخیره می‌شود

```bash
pip install -r requirements.txt
python launcher.py
```

---

## License

MIT — see [LICENSE](LICENSE)

## Changelog

See [CHANGELOG.md](CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md)
