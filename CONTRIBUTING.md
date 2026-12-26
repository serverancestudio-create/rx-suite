# Contributing to RxSuite

Thank you for your interest in improving RxSuite.

## Development setup

```bash
git clone https://github.com/YOUR_USERNAME/rx-suite.git
cd rx-suite
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python launcher.py
```

## Guidelines

- Keep the application fully offline and local-first.
- Do not add external network calls for core features.
- Prefer clear, readable code and meaningful comments.
- Test handwriting recognition paths carefully (Tesseract + personal samples).
- When changing the data model, consider migration / backup implications.

## Pull requests

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Open a pull request with a clear description

## Reporting issues

Please include:
- OS and Python version
- Steps to reproduce
- Relevant console / server logs (no patient data!)
