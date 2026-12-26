"""Paths, defaults and settings helpers for RxSuite."""
from __future__ import annotations

import json
import os
import sys
import threading
from pathlib import Path
from typing import Any, Optional

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
if getattr(sys, "frozen", False):
    APP_DIR = Path(sys.executable).resolve().parent
else:
    # Project root when running from source
    APP_DIR = Path(__file__).resolve().parent.parent

DATA_DIR = APP_DIR / "data"
DATA_DIR.mkdir(exist_ok=True)
DB_PATH = DATA_DIR / "rxsuite.db"
SETTINGS_PATH = DATA_DIR / "settings.json"
TEMPLATE_DIR = DATA_DIR / "templates"
TEMPLATE_DIR.mkdir(exist_ok=True)
PRESCRIPTIONS_DIR = DATA_DIR / "prescriptions"
PRESCRIPTIONS_DIR.mkdir(exist_ok=True)
HW_SAMPLES_DIR = DATA_DIR / "handwriting_samples"
HW_SAMPLES_DIR.mkdir(exist_ok=True)
HANDWRITING_PATH = DATA_DIR / "handwriting.json"
BACKUP_DIR = DATA_DIR / "backups"
BACKUP_DIR.mkdir(exist_ok=True)

print(f"[RxSuite] DATA_DIR = {DATA_DIR}")

SETTINGS_WRITE_LOCK = threading.RLock()

DEFAULT_SETTINGS: dict[str, Any] = {
    "template_path": "",
    "field_rects": [],
    "print_settings": {
        "paper_width_mm": 0,   # 0 = not calibrated yet; print falls back to A4-fit
        "paper_height_mm": 0,
        "margin_mm": 0,
    },
    "handwriting": {
        "enabled": False,
        "stroke_width": 2.2,
        "ink_color": "#1a1a1a",
        "char_spacing": 0.12,
        "line_height": 1.15,
    },
    # "" = use the built-in default folder (DATA_DIR/prescriptions). If set,
    # newly saved prescription photos are written here instead.
    "prescriptions_dir": "",
}

STANDARD_FIELD_NAMES = [
    "patient_name", "age", "gender", "date", "diagnosis",
    "bp", "heart_rate", "temperature", "spo2",
] + [f"drug_{i}" for i in range(1, 16)] + ["custom"]


def load_settings() -> dict:
    settings = json.loads(json.dumps(DEFAULT_SETTINGS))  # deep copy
    if SETTINGS_PATH.exists():
        try:
            with open(SETTINGS_PATH, encoding="utf-8") as f:
                loaded = json.load(f)
            for k, v in loaded.items():
                if isinstance(v, dict) and isinstance(settings.get(k), dict):
                    settings[k].update(v)
                else:
                    settings[k] = v
        except Exception as e:
            print(f"[RxSuite] settings load error: {e}")
    return settings


def save_settings(settings: dict) -> None:
    with SETTINGS_WRITE_LOCK:
        tmp = SETTINGS_PATH.with_suffix(".json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(settings, f, ensure_ascii=False, indent=2)
        os.replace(tmp, SETTINGS_PATH)


def get_prescriptions_folder(settings: Optional[dict] = None) -> Path:
    """Resolve the folder where rendered prescription PNGs live.
    If the doctor picked a custom folder and it still exists, use it;
    otherwise fall back to the built-in default.
    """
    settings = settings if settings is not None else load_settings()
    folder = (settings.get("prescriptions_dir") or "").strip()
    if folder and Path(folder).exists():
        return Path(folder)
    PRESCRIPTIONS_DIR.mkdir(exist_ok=True)
    return PRESCRIPTIONS_DIR
