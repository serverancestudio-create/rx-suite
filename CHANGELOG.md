# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.0] — 2026-09-16

### Added
- Professional package layout (`rxsuite/` package with `models` + `config`)
- `pyproject.toml` for modern Python packaging
- Basic unit tests (`tests/test_models.py`)
- `.gitattributes` recommending Git LFS for large OCR binaries
- `scripts/check_ocr.py` to verify offline Tesseract assets
- `CHANGELOG.md`, `CONTRIBUTING.md`, MIT `LICENSE`
- Bilingual professional `README` with feature table and badges

### Changed
- Internal recognizer renamed `EvaRecognizer` → `RxRecognizer`
- All branding and console messages cleaned for independent identity
- `server.py` now imports models and configuration from the `rxsuite` package
- `requirements.txt` uses sensible version bounds
- `build_windows.bat` accepts optional `icon.ico` (no longer hard-requires a specific name)
- Version reported by `/api/health` is `2.1.0`

### Removed
- User runtime data (database, personal settings, handwriting samples) from the repository
- All legacy branding references

## [2.0.0] — 2026-08 / 2026-09

### Added
- Standalone prescription tool with native desktop window (`pywebview`)
- Template editor (draw / move / resize fields, Auto/Manual font)
- Pharmacy CRUD + suggestions
- Disease presets
- Searchable history with rendered PNGs
- Three parallel offline handwriting engines (personal samples, optional CNN, Tesseract.js)
- Automatic + manual backup system
- Fully local storage under `./data`
