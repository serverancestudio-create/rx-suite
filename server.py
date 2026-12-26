#!/usr/bin/env python3
"""
RxSuite — Standalone Prescription Tool (v2.1)
===========================================
Self-contained Flask app: own SQLite DB, settings, templates.
Fully independent standalone application.

Features:
  • Template editor (upload image, draw fields, save)
  • Live prescription writing on template overlay
  • Pharmacy (drugs CRUD) with suggestions
  • Disease presets (default drug lists per diagnosis)
  • History (searchable saved prescriptions)
  • Print / save rendered PNG
"""

from __future__ import annotations

import json
import os
import sys
import threading
from datetime import datetime
from pathlib import Path
import base64
import io
import re
import uuid
from typing import Any, Dict, List, Optional

from flask import Flask, jsonify, request, send_file, abort, render_template
from PIL import Image, ImageDraw, ImageFont
from sqlalchemy import create_engine, event, distinct
from sqlalchemy.orm import sessionmaker

from rxsuite import __version__
from rxsuite.models import (
    Base, Drug, DiseasePreset, HandwritingSample, PrescriptionRecord,
    format_drug_line,
)
from rxsuite.config import (
    APP_DIR, DATA_DIR, DB_PATH, SETTINGS_PATH, TEMPLATE_DIR,
    PRESCRIPTIONS_DIR, HW_SAMPLES_DIR, HANDWRITING_PATH, BACKUP_DIR,
    DEFAULT_SETTINGS, STANDARD_FIELD_NAMES, SETTINGS_WRITE_LOCK,
    load_settings, save_settings, get_prescriptions_folder,
)

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
engine = create_engine(
    f"sqlite:///{DB_PATH}",
    echo=False,
    connect_args={"check_same_thread": False, "timeout": 30},
)


@event.listens_for(engine, "connect")
def _set_sqlite_pragmas(dbapi_conn, connection_record):
    cur = dbapi_conn.cursor()
    try:
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA busy_timeout=30000")
        cur.execute("PRAGMA foreign_keys=ON")
    finally:
        cur.close()


Base.metadata.create_all(engine)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

def sanitize_filename_part(s: str) -> str:
    s = (s or "").strip()
    for ch in '\\/:*?"<>|-':
        s = s.replace(ch, "_")
    s = " ".join(s.split()).replace(" ", "_")
    return s or "Unknown"


def generate_prescription_filename(folder: Path, patient_name: str, diagnosis: str, ext: str = "png") -> Path:
    """Generate a unique prescription filename:
    <patient>-<diagnosis>.png, with _2/_3/... appended on collision."""
    name_part = sanitize_filename_part(patient_name)
    disease_part = sanitize_filename_part(diagnosis)
    base = f"{name_part}-{disease_part}"
    candidate = folder / f"{base}.{ext}"
    counter = 2
    while candidate.exists():
        candidate = folder / f"{base}_{counter}.{ext}"
        counter += 1
    return candidate


def _parse_legacy_name_disease(filepath: Path):
    """Best-effort (patient, diagnosis) split
    for a PNG found on disk that predates its PrescriptionRecord row."""
    stem = filepath.stem
    if "-" in stem:
        name_part, disease_part = stem.split("-", 1)
    else:
        name_part, disease_part = stem, ""
    if "_" in disease_part:
        base, suffix = disease_part.rsplit("_", 1)
        if suffix.isdigit():
            disease_part = base
    return name_part.replace("_", " "), disease_part.replace("_", " ")


def sync_history_index_from_folder(settings: Optional[dict] = None) -> int:
    """Backfill history index from the prescriptions folder:
    a PrescriptionRecord for any *.png sitting in the prescriptions folder that
    isn't indexed yet (older files, or files copied in from another machine),
    so History always reflects what's actually on disk. Returns rows added."""
    settings = settings if settings is not None else load_settings()
    folder = get_prescriptions_folder(settings)
    files = list(folder.glob("*.png"))
    if not files:
        return 0
    session = SessionLocal()
    added = 0
    try:
        known_paths = {p for (p,) in session.query(PrescriptionRecord.file_path).all() if p}
        for fp in files:
            fp_str = str(fp)
            if fp_str in known_paths:
                continue
            name_part, disease_part = _parse_legacy_name_disease(fp)
            try:
                mtime = datetime.fromtimestamp(fp.stat().st_mtime)
            except Exception:
                mtime = datetime.now()
            session.add(PrescriptionRecord(
                patient_name=name_part,
                diagnosis=disease_part,
                date=mtime.strftime("%Y-%m-%d"),
                fields_json="{}",
                created_at=mtime.isoformat(),
                file_path=fp_str,
            ))
            added += 1
        if added:
            session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
    return added


# ---------------------------------------------------------------------------
# Flask
# ---------------------------------------------------------------------------
_RESOURCE_DIR = Path(getattr(sys, "_MEIPASS", str(Path(__file__).resolve().parent)))
app = Flask(
    __name__,
    static_folder=str(_RESOURCE_DIR / "static"),
    template_folder=str(_RESOURCE_DIR / "templates"),
)
app.config["MAX_CONTENT_LENGTH"] = 24 * 1024 * 1024


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/health")
def health():
    return jsonify({"ok": True, "version": __version__})


# ---------------------------------------------------------------------------
# Config / Template
# ---------------------------------------------------------------------------
@app.route("/api/config")
def api_config():
    settings = load_settings()
    tpl = settings.get("template_path", "") or ""
    # Support both bare filename and accidental absolute path
    tpl_path = None
    if tpl:
        candidate = Path(tpl)
        if candidate.is_file():
            tpl_path = candidate
        else:
            candidate = TEMPLATE_DIR / Path(tpl).name
            if candidate.is_file():
                tpl_path = candidate
    tpl_exists = bool(tpl_path and tpl_path.is_file())
    field_rects = settings.get("field_rects", []) or []
    normalized = []
    for item in field_rects:
        if not isinstance(item, dict):
            continue
        rect = item.get("rect")
        if not rect or len(rect) < 4:
            continue
        normalized.append({
            "field": item.get("field", "custom"),
            "rect": [float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3])],
            "font_size": int(item.get("font_size", 16)),
            "font_mode": item.get("font_mode", "manual"),
            "font_family": item.get("font_family") or "Segoe UI",
        })
    return jsonify({
        "template_available": tpl_exists,
        "template_url": "/api/template_image" if tpl_exists else None,
        "field_rects": normalized,
        "print_settings": settings.get("print_settings") or DEFAULT_SETTINGS["print_settings"],
        "prescriptions_dir": str(get_prescriptions_folder(settings)),
    })


@app.route("/api/template_image")
def api_template_image():
    settings = load_settings()
    tpl = settings.get("template_path", "") or ""
    path = None
    if tpl:
        c = Path(tpl)
        if c.is_file():
            path = c
        else:
            c = TEMPLATE_DIR / Path(tpl).name
            if c.is_file():
                path = c
    if not path:
        abort(404)
    return send_file(path, mimetype="image/png", max_age=0)


@app.route("/api/template/upload", methods=["POST"])
def api_template_upload():
    if "file" not in request.files:
        return jsonify({"ok": False, "error": "No file uploaded"}), 400
    f = request.files["file"]
    try:
        img = Image.open(f.stream).convert("RGB")
    except Exception as e:
        return jsonify({"ok": False, "error": f"Invalid image: {e}"}), 400
    fname = "template.png"
    dest = TEMPLATE_DIR / fname
    img.save(dest, "PNG")
    with SETTINGS_WRITE_LOCK:
        settings = load_settings()
        settings["template_path"] = fname
        save_settings(settings)
    return jsonify({
        "ok": True,
        "template_url": "/api/template_image",
        "width": img.width,
        "height": img.height,
    })


@app.route("/api/template/fields", methods=["POST"])
def api_template_fields():
    data = request.get_json(force=True, silent=True) or {}
    rects = data.get("field_rects")
    if not isinstance(rects, list):
        return jsonify({"ok": False, "error": "Invalid field_rects"}), 400
    cleaned = []
    seen = set()
    for item in rects:
        if not isinstance(item, dict):
            continue
        field = (item.get("field") or "").strip()
        rect = item.get("rect")
        if not field or not rect or len(rect) < 4:
            continue
        if field in seen:
            return jsonify({"ok": False, "error": f"Duplicate field name «{field}»"}), 400
        seen.add(field)
        cleaned.append({
            "field": field,
            "rect": [float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3])],
            "font_size": int(item.get("font_size", 16)),
            "font_mode": item.get("font_mode", "manual"),
            "font_family": item.get("font_family") or "Segoe UI",
        })
    with SETTINGS_WRITE_LOCK:
        settings = load_settings()
        settings["field_rects"] = cleaned
        save_settings(settings)
    return jsonify({"ok": True, "field_rects": cleaned})


@app.route("/api/print_settings", methods=["POST"])
def api_print_settings():
    """Save the prescription pad's real physical size (mm) so print output
    matches it exactly instead of being scaled to fit A4."""
    data = request.get_json(force=True, silent=True) or {}
    try:
        w_mm = float(data.get("paper_width_mm", 0) or 0)
        h_mm = float(data.get("paper_height_mm", 0) or 0)
        margin_mm = float(data.get("margin_mm", 0) or 0)
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "Invalid paper size"}), 400
    if w_mm < 0 or h_mm < 0 or margin_mm < 0:
        return jsonify({"ok": False, "error": "Paper size cannot be negative"}), 400
    if (w_mm > 0) != (h_mm > 0):
        return jsonify({"ok": False, "error": "Set both width and height, or leave both empty"}), 400
    with SETTINGS_WRITE_LOCK:
        settings = load_settings()
        settings["print_settings"] = {
            "paper_width_mm": w_mm,
            "paper_height_mm": h_mm,
            "margin_mm": margin_mm,
        }
        save_settings(settings)
    return jsonify({"ok": True, "print_settings": settings["print_settings"]})


# ---------------------------------------------------------------------------
# Drugs (Pharmacy)
# ---------------------------------------------------------------------------
@app.route("/api/drugs", methods=["GET", "POST"])
def api_drugs():
    session = SessionLocal()
    try:
        if request.method == "POST":
            data = request.get_json(force=True, silent=True) or {}
            name = (data.get("name") or "").strip()
            if not name:
                return jsonify({"ok": False, "error": "Drug name required"}), 400
            existing = session.query(Drug).filter(Drug.name == name).first()
            if existing:
                return jsonify({"ok": False, "error": "Drug already exists"}), 400
            row = Drug(
                name=name,
                drug_type=(data.get("type") or data.get("drug_type") or "Tab").strip(),
                dosage=(data.get("dosage") or "").strip(),
                times_left=int(data.get("times_left", 1) or 1),
                times_right=int(data.get("times_right", 3) or 3),
                time_of_day=(data.get("time_of_day") or "Morning").strip(),
                before_after_meal=(data.get("meal") or data.get("before_after_meal") or "").strip(),
                N=int(data.get("N", 1) or 1),
                details=(data.get("details") or "").strip(),
            )
            session.add(row)
            session.commit()
            return jsonify({"ok": True, "id": row.id, "full_text": format_drug_line(row)})
        rows = session.query(Drug).order_by(Drug.name).all()
        return jsonify({"drugs": [
            {
                "id": d.id,
                "name": d.name,
                "type": d.drug_type,
                "dosage": d.dosage,
                "times_left": d.times_left,
                "times_right": d.times_right,
                "time_of_day": d.time_of_day,
                "meal": d.before_after_meal,
                "N": d.N,
                "details": d.details or "",
                "full_text": format_drug_line(d),
            }
            for d in rows
        ]})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


@app.route("/api/drugs/<int:drug_id>", methods=["PUT", "DELETE"])
def api_drug_one(drug_id: int):
    session = SessionLocal()
    try:
        row = session.query(Drug).get(drug_id)
        if not row:
            return jsonify({"ok": False, "error": "Drug not found"}), 404
        if request.method == "DELETE":
            session.delete(row)
            session.commit()
            return jsonify({"ok": True})
        data = request.get_json(force=True, silent=True) or {}
        if "name" in data and (data["name"] or "").strip():
            new_name = data["name"].strip()
            clash = session.query(Drug).filter(Drug.name == new_name, Drug.id != drug_id).first()
            if clash:
                return jsonify({"ok": False, "error": "Duplicate name"}), 400
            row.name = new_name
        if "type" in data or "drug_type" in data:
            row.drug_type = (data.get("type") or data.get("drug_type") or row.drug_type or "").strip()
        if "dosage" in data:
            row.dosage = (data.get("dosage") or "").strip()
        if "times_left" in data:
            row.times_left = int(data["times_left"] or 1)
        if "times_right" in data:
            row.times_right = int(data["times_right"] or 3)
        if "time_of_day" in data:
            row.time_of_day = (data.get("time_of_day") or "").strip()
        if "meal" in data or "before_after_meal" in data:
            row.before_after_meal = (data.get("meal") or data.get("before_after_meal") or "").strip()
        if "N" in data:
            row.N = int(data["N"] or 1)
        if "details" in data:
            row.details = (data.get("details") or "").strip()
        session.commit()
        return jsonify({"ok": True, "full_text": format_drug_line(row)})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


# ---------------------------------------------------------------------------
# Disease presets
# ---------------------------------------------------------------------------
@app.route("/api/diseases", methods=["GET", "POST"])
def api_diseases():
    session = SessionLocal()
    try:
        if request.method == "POST":
            data = request.get_json(force=True, silent=True) or {}
            name = (data.get("name") or data.get("disease_name") or "").strip()
            if not name:
                return jsonify({"ok": False, "error": "Disease name required"}), 400
            existing = session.query(DiseasePreset).filter(DiseasePreset.disease_name == name).first()
            if existing:
                return jsonify({"ok": False, "error": "Disease already exists"}), 400
            drugs = data.get("drugs", [])
            if not isinstance(drugs, list):
                drugs = []
            row = DiseasePreset(
                disease_name=name,
                drugs_json=json.dumps(drugs, ensure_ascii=False),
            )
            session.add(row)
            session.commit()
            return jsonify({"ok": True, "id": row.id})
        rows = session.query(DiseasePreset).order_by(DiseasePreset.disease_name).all()
        out = []
        for r in rows:
            try:
                drugs = json.loads(r.drugs_json or "[]")
            except Exception:
                drugs = []
            out.append({"id": r.id, "name": r.disease_name, "drugs": drugs})
        return jsonify({"diseases": out})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


@app.route("/api/diseases/<int:disease_id>", methods=["PUT", "DELETE"])
def api_disease_one(disease_id: int):
    session = SessionLocal()
    try:
        row = session.query(DiseasePreset).get(disease_id)
        if not row:
            return jsonify({"ok": False, "error": "Not found"}), 404
        if request.method == "DELETE":
            session.delete(row)
            session.commit()
            return jsonify({"ok": True})
        data = request.get_json(force=True, silent=True) or {}
        if "name" in data and (data["name"] or "").strip():
            new_name = data["name"].strip()
            clash = session.query(DiseasePreset).filter(
                DiseasePreset.disease_name == new_name,
                DiseasePreset.id != disease_id,
            ).first()
            if clash:
                return jsonify({"ok": False, "error": "Duplicate name"}), 400
            row.disease_name = new_name
        if "drugs" in data and isinstance(data["drugs"], list):
            row.drugs_json = json.dumps(data["drugs"], ensure_ascii=False)
        session.commit()
        return jsonify({"ok": True})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


@app.route("/api/diseases/<int:disease_id>/apply")
def api_disease_apply(disease_id: int):
    """Return diagnosis name + drug lines for applying a preset onto the Rx form."""
    session = SessionLocal()
    try:
        row = session.query(DiseasePreset).get(disease_id)
        if not row:
            return jsonify({"ok": False, "error": "Not found"}), 404
        try:
            drugs = json.loads(row.drugs_json or "[]")
        except Exception:
            drugs = []
        return jsonify({"ok": True, "name": row.disease_name, "drugs": drugs})
    finally:
        session.close()


# ---------------------------------------------------------------------------
# Suggestions
# ---------------------------------------------------------------------------
@app.route("/api/suggestions")
def api_suggestions():
    q = (request.args.get("q") or "").strip()
    kind = (request.args.get("kind") or "all").lower()
    limit = min(int(request.args.get("limit", 30)), 80)
    session = SessionLocal()
    results: List[Dict[str, Any]] = []
    try:
        if kind in ("drug", "all"):
            query = session.query(Drug)
            if q:
                query = query.filter(Drug.name.ilike(f"%{q}%"))
            for d in query.order_by(Drug.name).limit(limit).all():
                results.append({
                    "kind": "drug",
                    "label": d.name or "",
                    "meta": f"{d.drug_type or ''} {d.dosage or ''}".strip(),
                    "value": d.name or "",
                    "full_text": format_drug_line(d),
                })
        if kind in ("diagnosis", "all"):
            query = session.query(DiseasePreset)
            if q:
                query = query.filter(DiseasePreset.disease_name.ilike(f"%{q}%"))
            for r in query.order_by(DiseasePreset.disease_name).limit(limit).all():
                try:
                    drugs = json.loads(r.drugs_json or "[]")
                except Exception:
                    drugs = []
                results.append({
                    "kind": "diagnosis",
                    "label": r.disease_name or "",
                    "meta": f"Preset · {len(drugs)} drugs",
                    "value": r.disease_name or "",
                    "id": r.id,
                    "drugs": drugs,
                })
        if kind in ("patient", "all"):
            query = session.query(distinct(PrescriptionRecord.patient_name))
            if q:
                query = query.filter(PrescriptionRecord.patient_name.ilike(f"%{q}%"))
            for (name,) in query.limit(limit).all():
                if name:
                    results.append({
                        "kind": "patient",
                        "label": name,
                        "meta": "Previous patient",
                        "value": name,
                    })
    finally:
        session.close()
    seen, unique = set(), []
    for r in results:
        key = (r["kind"], (r.get("value") or "").lower())
        if key in seen:
            continue
        seen.add(key)
        unique.append(r)
    return jsonify({"suggestions": unique[:limit]})


# ---------------------------------------------------------------------------
# Render + save + history
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# Handwriting samples (personal stroke library)
# ---------------------------------------------------------------------------
# Stored in data/handwriting.json:
# {
#   "glyphs": {
#     "A": { "strokes": [ [ {"x":0.1,"y":0.2}, ... ], ... ] },
#     ...
#   },
#   "phrases": {
#     "Amoxicillin": { "strokes": [...] }   # optional full-phrase samples
#   }
# }
# Coordinates are normalized to the unit square [0,1]×[0,1] (y grows downward).
# When rendering, each glyph is scaled to the target character cell size.

def load_handwriting() -> dict:
    if HANDWRITING_PATH.exists():
        try:
            with open(HANDWRITING_PATH, encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return {"glyphs": {}, "phrases": {}}
            data.setdefault("glyphs", {})
            data.setdefault("phrases", {})
            return data
        except Exception as e:
            print(f"[RxSuite] handwriting load error: {e}")
    return {"glyphs": {}, "phrases": {}}


def save_handwriting(data: dict) -> None:
    with SETTINGS_WRITE_LOCK:
        tmp = HANDWRITING_PATH.with_suffix(".json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, HANDWRITING_PATH)


@app.route("/api/handwriting", methods=["GET", "POST"])
def api_handwriting():
    if request.method == "GET":
        hw = load_handwriting()
        settings = load_settings()
        return jsonify({
            "glyphs": hw.get("glyphs") or {},
            "phrases": hw.get("phrases") or {},
            "settings": settings.get("handwriting") or DEFAULT_SETTINGS["handwriting"],
            "glyph_count": len(hw.get("glyphs") or {}),
        })
    data = request.get_json(force=True, silent=True) or {}
    # Full replace of glyph library and/or settings
    hw = load_handwriting()
    if "glyphs" in data and isinstance(data["glyphs"], dict):
        # Validate structure lightly
        cleaned = {}
        for ch, payload in data["glyphs"].items():
            if not ch or not isinstance(payload, dict):
                continue
            strokes = payload.get("strokes")
            if not isinstance(strokes, list):
                continue
            good_strokes = []
            for stroke in strokes:
                if not isinstance(stroke, list) or len(stroke) < 2:
                    continue
                pts = []
                for pt in stroke:
                    if not isinstance(pt, dict):
                        continue
                    try:
                        pts.append({"x": float(pt["x"]), "y": float(pt["y"])})
                    except (KeyError, TypeError, ValueError):
                        continue
                if len(pts) >= 2:
                    good_strokes.append(pts)
            if good_strokes:
                cleaned[str(ch)[:8]] = {"strokes": good_strokes}
        hw["glyphs"] = cleaned
    if "phrases" in data and isinstance(data["phrases"], dict):
        cleaned_p = {}
        for key, payload in data["phrases"].items():
            if not key or not isinstance(payload, dict):
                continue
            strokes = payload.get("strokes")
            if not isinstance(strokes, list):
                continue
            good_strokes = []
            for stroke in strokes:
                if not isinstance(stroke, list) or len(stroke) < 2:
                    continue
                pts = []
                for pt in stroke:
                    if not isinstance(pt, dict):
                        continue
                    try:
                        pts.append({"x": float(pt["x"]), "y": float(pt["y"])})
                    except (KeyError, TypeError, ValueError):
                        continue
                if len(pts) >= 2:
                    good_strokes.append(pts)
            if good_strokes:
                cleaned_p[str(key)[:120]] = {"strokes": good_strokes}
        hw["phrases"] = cleaned_p
    save_handwriting(hw)
    if "settings" in data and isinstance(data["settings"], dict):
        with SETTINGS_WRITE_LOCK:
            settings = load_settings()
            hw_set = settings.get("handwriting") or dict(DEFAULT_SETTINGS["handwriting"])
            for k in ("enabled", "stroke_width", "ink_color", "char_spacing", "line_height"):
                if k in data["settings"]:
                    hw_set[k] = data["settings"][k]
            settings["handwriting"] = hw_set
            save_settings(settings)
    return jsonify({"ok": True, "glyph_count": len(hw.get("glyphs") or {})})


@app.route("/api/handwriting/glyph", methods=["PUT", "DELETE"])
def api_handwriting_glyph():
    """Upsert or delete a single glyph. Body: { "char": "A", "strokes": [...] }"""
    data = request.get_json(force=True, silent=True) or {}
    ch = str(data.get("char") or "")[:8]
    if not ch:
        return jsonify({"ok": False, "error": "char required"}), 400
    hw = load_handwriting()
    glyphs = hw.setdefault("glyphs", {})
    if request.method == "DELETE":
        glyphs.pop(ch, None)
        # also try case variants
        glyphs.pop(ch.lower(), None)
        glyphs.pop(ch.upper(), None)
        save_handwriting(hw)
        return jsonify({"ok": True})
    strokes_in = data.get("strokes")
    if not isinstance(strokes_in, list) or not strokes_in:
        return jsonify({"ok": False, "error": "strokes empty"}), 400
    good_strokes = []
    for stroke in strokes_in:
        if not isinstance(stroke, list) or len(stroke) < 2:
            continue
        pts = []
        for pt in stroke:
            if not isinstance(pt, dict):
                continue
            try:
                pts.append({"x": float(pt["x"]), "y": float(pt["y"])})
            except (KeyError, TypeError, ValueError):
                continue
        if len(pts) >= 2:
            good_strokes.append(pts)
    if not good_strokes:
        return jsonify({"ok": False, "error": "Need at least one stroke with 2 points"}), 400
    glyphs[ch] = {"strokes": good_strokes}
    save_handwriting(hw)
    return jsonify({"ok": True, "char": ch})


@app.route("/api/field_names")
def api_field_names():
    """Return the standard field name catalog."""
    return jsonify({"fields": STANDARD_FIELD_NAMES})


def _find_font(size: int, family: str = "Segoe UI"):
    family = (family or "Segoe UI").strip()
    win = "C:/Windows/Fonts"
    family_map = {
        "Segoe UI": [f"{win}/segoeui.ttf", f"{win}/arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"],
        "Arial": [f"{win}/arial.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"],
        "Times New Roman": [f"{win}/times.ttf", f"{win}/timesnr.ttf", "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf"],
        "Courier New": [f"{win}/cour.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"],
        "Tahoma": [f"{win}/tahoma.ttf", f"{win}/arial.ttf"],
        "Georgia": [f"{win}/georgia.ttf", f"{win}/times.ttf"],
        "Verdana": [f"{win}/verdana.ttf", f"{win}/arial.ttf"],
        "Comic Sans MS": [f"{win}/comic.ttf", f"{win}/arial.ttf"],
    }
    candidates = family_map.get(family, []) + [
        f"{win}/arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "arial.ttf",
    ]
    for p in candidates:
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            continue
    return ImageFont.load_default()


def _draw_handwritten_text(
    draw: ImageDraw.ImageDraw,
    text: str,
    box: tuple,
    hw_glyphs: dict,
    hw_settings: dict,
    fallback_font,
) -> None:
    """Draw text using personal stroke samples when available; else TrueType."""
    x0, y0, w, h = box
    if w <= 2 or h <= 2 or not text:
        return
    ink = hw_settings.get("ink_color") or "#1a1a1a"
    try:
        stroke_w = float(hw_settings.get("stroke_width", 2.2))
    except (TypeError, ValueError):
        stroke_w = 2.2
    try:
        spacing = float(hw_settings.get("char_spacing", 0.12))
    except (TypeError, ValueError):
        spacing = 0.12
    try:
        line_h_mul = float(hw_settings.get("line_height", 1.15))
    except (TypeError, ValueError):
        line_h_mul = 1.15

    # Estimate cell height from box / lines
    lines = text.split("\n")
    n_lines = max(1, len(lines))
    cell_h = max(6.0, (h - 4) / (n_lines * line_h_mul))
    # Character width ≈ 0.55 of height for Latin medical text
    cell_w = cell_h * 0.55

    cy = y0 + 2
    for line in lines:
        cx = x0 + 2
        for ch in line:
            if ch == " ":
                cx += cell_w * 0.55
                continue
            # Prefer exact char, then case-folded
            sample = hw_glyphs.get(ch) or hw_glyphs.get(ch.lower()) or hw_glyphs.get(ch.upper())
            if sample and sample.get("strokes"):
                # Scale unit-square strokes into [cx, cy, cell_w, cell_h]
                for stroke in sample["strokes"]:
                    if len(stroke) < 2:
                        continue
                    pts = []
                    for pt in stroke:
                        px = cx + float(pt["x"]) * cell_w
                        py = cy + float(pt["y"]) * cell_h
                        pts.append((px, py))
                    if len(pts) >= 2:
                        draw.line(pts, fill=ink, width=max(1, int(stroke_w)), joint="curve")
                cx += cell_w * (1.0 + spacing)
            else:
                # Fallback single-char TrueType
                draw.text((cx, cy), ch, fill=ink, font=fallback_font)
                bbox = draw.textbbox((0, 0), ch, font=fallback_font)
                cx += max(cell_w * 0.5, (bbox[2] - bbox[0]) + 1)
            if cx > x0 + w - 2:
                break
        cy += cell_h * line_h_mul
        if cy > y0 + h - 2:
            break


def _render_prescription_image(fields: Dict[str, str], settings: dict) -> Optional[Image.Image]:
    tpl = settings.get("template_path", "") or ""
    path = None
    if tpl:
        c = Path(tpl)
        if c.is_file():
            path = c
        else:
            c = TEMPLATE_DIR / Path(tpl).name
            if c.is_file():
                path = c
    if not path:
        return None
    img = Image.open(path).convert("RGB")
    draw = ImageDraw.Draw(img)
    hw_cfg = settings.get("handwriting") or DEFAULT_SETTINGS["handwriting"]
    use_hw = bool(hw_cfg.get("enabled"))
    hw_data = load_handwriting() if use_hw else {"glyphs": {}}
    hw_glyphs = hw_data.get("glyphs") or {}

    for item in settings.get("field_rects", []) or []:
        field = item.get("field")
        text = (fields.get(field) or "").strip()
        if not text:
            continue
        rect = item.get("rect")
        if not rect or len(rect) < 4:
            continue
        x, y, w, h = float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3])
        mode = item.get("font_mode", "manual")
        if mode == "auto":
            size = max(8, int(h * 0.55))
        else:
            size = int(item.get("font_size", 16) or 16)
        font = _find_font(size, item.get("font_family") or "Segoe UI")
        box = (x, y, w, h)
        if use_hw and hw_glyphs:
            _draw_handwritten_text(draw, text, box, hw_glyphs, hw_cfg, font)
        else:
            # Word-wrap within box (computer font)
            lines = []
            for paragraph in text.split("\n"):
                words = paragraph.split(" ")
                current = ""
                for word in words:
                    test = (current + " " + word).strip()
                    bbox = draw.textbbox((0, 0), test, font=font)
                    if bbox[2] - bbox[0] <= w - 4 or not current:
                        current = test
                    else:
                        lines.append(current)
                        current = word
                if current:
                    lines.append(current)
            ty = y + 2
            for line in lines:
                draw.text((x + 2, ty), line, fill="#111111", font=font)
                bbox = draw.textbbox((0, 0), line, font=font)
                ty += (bbox[3] - bbox[1]) + 2
                if ty > y + h:
                    break
    return img



@app.route("/api/save_prescription", methods=["POST"])
def api_save_prescription():
    data = request.get_json(force=True, silent=True) or {}
    fields = data.get("fields") or {}
    if not isinstance(fields, dict):
        fields = {}
    settings = load_settings()
    img = _render_prescription_image(fields, settings)
    file_path = ""
    if img is not None:
        pres_dir = get_prescriptions_folder(settings)
        out = generate_prescription_filename(pres_dir, fields.get("patient_name", ""), fields.get("diagnosis", ""))
        img.save(out, "PNG")
        file_path = str(out)

    session = SessionLocal()
    try:
        row = PrescriptionRecord(
            patient_name=fields.get("patient_name", ""),
            diagnosis=fields.get("diagnosis", ""),
            date=fields.get("date", datetime.now().strftime("%Y-%m-%d")),
            fields_json=json.dumps(fields, ensure_ascii=False),
            created_at=datetime.now().isoformat(),
            file_path=file_path,
        )
        session.add(row)
        session.commit()
        return jsonify({"ok": True, "id": row.id, "file_path": file_path, "filename": Path(file_path).name if file_path else ""})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


@app.route("/api/render_preview", methods=["POST"])
@app.route("/api/preview", methods=["POST"])
def api_render_preview():
    """Return a rendered PNG of the current fields (for print / preview)."""
    data = request.get_json(force=True, silent=True) or {}
    fields = data.get("fields") or {}
    settings = load_settings()
    # Optional ad-hoc layout override (used by the Template Editor's "Field
    # Test" button) — preview it without writing anything to settings.json.
    override_rects = data.get("field_rects")
    if isinstance(override_rects, list):
        settings = dict(settings)
        settings["field_rects"] = override_rects
    img = _render_prescription_image(fields, settings)
    if img is None:
        return jsonify({"ok": False, "error": "Template missing"}), 400
    import io
    buf = io.BytesIO()
    img.save(buf, "PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


@app.route("/api/history")
def api_history():
    # Reconcile any PNGs on disk that predate their PrescriptionRecord row
    # (or were copied in from another machine/backup)
    # Prescription's show_history(), so History always reflects what's
    # actually in the folder, not just what the DB happened to see get created.
    try:
        sync_history_index_from_folder()
    except Exception as e:
        print(f"[RxSuite] sync_history_index_from_folder failed: {e}")

    q = (request.args.get("q") or "").strip()
    limit = min(int(request.args.get("limit", 100)), 300)
    session = SessionLocal()
    try:
        query = session.query(PrescriptionRecord)
        if q:
            like = f"%{q}%"
            query = query.filter(
                (PrescriptionRecord.patient_name.ilike(like))
                | (PrescriptionRecord.diagnosis.ilike(like))
                | (PrescriptionRecord.date.ilike(like))
            )
        rows = query.order_by(PrescriptionRecord.id.desc()).limit(limit).all()
        return jsonify({"records": [
            {
                "id": r.id,
                "patient_name": r.patient_name or "",
                "diagnosis": r.diagnosis or "",
                "date": r.date or "",
                "created_at": r.created_at or "",
                "file_path": r.file_path or "",
                "has_image": bool(r.file_path and Path(r.file_path).is_file()),
            }
            for r in rows
        ]})
    finally:
        session.close()


@app.route("/api/history/<int:rec_id>/image")
def api_history_image(rec_id: int):
    session = SessionLocal()
    try:
        row = session.query(PrescriptionRecord).get(rec_id)
        if not row or not row.file_path or not Path(row.file_path).is_file():
            abort(404)
        return send_file(row.file_path, mimetype="image/png")
    finally:
        session.close()


@app.route("/api/history/<int:rec_id>", methods=["DELETE"])
def api_history_delete(rec_id: int):
    session = SessionLocal()
    try:
        row = session.query(PrescriptionRecord).get(rec_id)
        if not row:
            return jsonify({"ok": False, "error": "Not found"}), 404
        if row.file_path:
            try:
                Path(row.file_path).unlink(missing_ok=True)
            except Exception:
                pass
        session.delete(row)
        session.commit()
        return jsonify({"ok": True})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


# ---------------------------------------------------------------------------
# Prescriptions folder (where saved prescription PNGs live on disk)
# ---------------------------------------------------------------------------
@app.route("/api/settings/prescriptions_dir", methods=["GET", "POST"])
def api_prescriptions_dir():
    if request.method == "GET":
        settings = load_settings()
        return jsonify({
            "ok": True,
            "path": str(get_prescriptions_folder(settings)),
            "is_custom": bool((settings.get("prescriptions_dir") or "").strip()),
            "default_path": str(PRESCRIPTIONS_DIR),
        })

    data = request.get_json(force=True, silent=True) or {}
    raw = (data.get("path") or "").strip()
    settings = load_settings()
    if not raw:
        # Empty path = reset to the built-in default folder.
        settings["prescriptions_dir"] = ""
        save_settings(settings)
        return jsonify({"ok": True, "path": str(PRESCRIPTIONS_DIR), "is_custom": False})

    p = Path(raw)
    try:
        p.mkdir(parents=True, exist_ok=True)
        probe = p / ".rxsuite_write_test"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
    except Exception as e:
        return jsonify({"ok": False, "error": f"این پوشه قابل استفاده نیست: {e}"}), 400

    settings["prescriptions_dir"] = str(p)
    save_settings(settings)
    return jsonify({"ok": True, "path": str(p), "is_custom": True})


@app.route("/api/fs/choose_folder", methods=["POST"])
def api_fs_choose_folder():
    """Native folder picker (desktop window).
    QFileDialog.getExistingDirectory(). Only works from the desktop window
    (launcher.py, running under pywebview); a plain browser tab (e.g. the
    tablet) has no native dialog to show, so this returns a clear error
    there instead of failing silently."""
    try:
        import webview
    except ImportError:
        return jsonify({"ok": False, "error": "Folder picker is only available in the RxSuite desktop window."}), 400
    if not webview.windows:
        return jsonify({"ok": False, "error": "Folder picker is only available in the RxSuite desktop window."}), 400
    result = webview.windows[0].create_file_dialog(webview.FOLDER_DIALOG)
    if not result:
        return jsonify({"ok": False, "cancelled": True})
    chosen = result[0] if isinstance(result, (list, tuple)) else result
    settings = load_settings()
    settings["prescriptions_dir"] = str(chosen)
    save_settings(settings)
    try:
        imported = sync_history_index_from_folder(settings)
    except Exception:
        imported = 0
    return jsonify({"ok": True, "path": str(chosen), "imported": imported})


def run_server(host: str = "127.0.0.1", port: int = 8891, debug: bool = False):
    app.run(host=host, port=port, debug=debug, threaded=True, use_reloader=False)



# ---------------------------------------------------------------------------
# Handwriting samples (recognition profile) — RxSuite
# ---------------------------------------------------------------------------
LETTERS_UPPER = list("ABCDEFGHIJKLMNOPQRSTUVWXYZ")
LETTERS_LOWER = list("abcdefghijklmnopqrstuvwxyz")
DIGITS = [str(i) for i in range(10)]
ALL_CHARS = set(LETTERS_UPPER + LETTERS_LOWER + DIGITS)
MAX_SAMPLES_PER_CHAR = 20


@app.route("/api/handwriting/chars")
def hw_chars():
    return jsonify({"upper": LETTERS_UPPER, "lower": LETTERS_LOWER, "digits": DIGITS})


@app.route("/api/handwriting/samples")
def hw_list_samples():
    char = request.args.get("char")
    session = SessionLocal()
    try:
        q = session.query(HandwritingSample)
        if char:
            q = q.filter(HandwritingSample.character == char)
        rows = q.order_by(HandwritingSample.character, HandwritingSample.sample_index).all()
        out = []
        for r in rows:
            url = f"/api/handwriting/sample_image/{r.id}" if r.image_path else None
            out.append({
                "id": r.id,
                "character": r.character,
                "sample_index": r.sample_index,
                "created_at": r.created_at,
                "image_url": url,
            })
        return jsonify({"samples": out})
    finally:
        session.close()


@app.route("/api/handwriting/sample_image/<int:sid>")
def hw_sample_image(sid: int):
    session = SessionLocal()
    try:
        row = session.query(HandwritingSample).filter_by(id=sid).first()
        if not row or not row.image_path:
            abort(404)
        path = HW_SAMPLES_DIR / row.image_path
        if not path.exists():
            abort(404)
        return send_file(path, mimetype="image/png")
    finally:
        session.close()


@app.route("/api/handwriting/save", methods=["POST"])
def hw_save_sample():
    data = request.get_json(force=True, silent=True) or {}
    char = (data.get("character") or "").strip()
    if char not in ALL_CHARS:
        return jsonify({"ok": False, "error": "Invalid character"}), 400
    image_b64 = data.get("image_data") or data.get("image_b64") or ""
    if "," in image_b64:
        image_b64 = image_b64.split(",", 1)[1]
    try:
        raw = base64.b64decode(image_b64)
        img = Image.open(io.BytesIO(raw)).convert("RGBA")
    except Exception as e:
        return jsonify({"ok": False, "error": f"Invalid image: {e}"}), 400

    session = SessionLocal()
    try:
        existing = (
            session.query(HandwritingSample)
            .filter_by(character=char)
            .order_by(HandwritingSample.sample_index)
            .all()
        )
        if len(existing) >= MAX_SAMPLES_PER_CHAR:
            # replace oldest
            row = existing[0]
            next_index = row.sample_index
            if row.image_path:
                try:
                    (HW_SAMPLES_DIR / row.image_path).unlink(missing_ok=True)
                except Exception:
                    pass
            session.delete(row)
            session.flush()
            used = {e.sample_index for e in existing[1:]}
            next_index = 0
            while next_index in used:
                next_index += 1
        else:
            used = {e.sample_index for e in existing}
            next_index = 0
            while next_index in used:
                next_index += 1

        safe_char = re.sub(r"[^A-Za-z0-9]", "_", char)
        fname = f"{safe_char}_{next_index}_{uuid.uuid4().hex[:8]}.png"
        out_path = HW_SAMPLES_DIR / fname
        img.save(out_path, "PNG")
        row = HandwritingSample(
            character=char,
            sample_index=next_index,
            image_path=fname,
            created_at=datetime.now().isoformat(),
        )
        session.add(row)
        session.commit()
        return jsonify({
            "ok": True,
            "id": row.id,
            "character": char,
            "sample_index": next_index,
            "image_url": f"/api/handwriting/sample_image/{row.id}",
        })
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


@app.route("/api/handwriting/delete/<int:sid>", methods=["DELETE", "POST"])
def hw_delete_sample(sid: int):
    session = SessionLocal()
    try:
        row = session.query(HandwritingSample).filter_by(id=sid).first()
        if not row:
            return jsonify({"ok": False, "error": "Not found"}), 404
        if row.image_path:
            try:
                (HW_SAMPLES_DIR / row.image_path).unlink(missing_ok=True)
            except Exception:
                pass
        session.delete(row)
        session.commit()
        return jsonify({"ok": True})
    except Exception as e:
        session.rollback()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        session.close()


@app.route("/api/handwriting/profile_summary")
def hw_profile_summary():
    session = SessionLocal()
    try:
        rows = session.query(HandwritingSample.character, HandwritingSample.id).all()
        counts = {}
        for ch, _ in rows:
            counts[ch] = counts.get(ch, 0) + 1
        return jsonify({"counts": counts, "max_per_char": MAX_SAMPLES_PER_CHAR})
    finally:
        session.close()



# ─── Backup (manual + automatic) ─────────────────────────────────
_last_auto_backup = 0.0

def _make_backup(tag: str = "manual") -> dict:
    import zipfile, time
    ts = time.strftime("%Y%m%d_%H%M%S")
    name = f"rxsuite_{tag}_{ts}.zip"
    path = BACKUP_DIR / name
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for p in DATA_DIR.rglob("*"):
            if not p.is_file():
                continue
            if "backups" in p.parts:
                continue
            if p.suffix in (".db-shm", ".db-wal"):
                continue
            arc = str(p.relative_to(DATA_DIR))
            zf.write(p, arc)
    # Keep last 20 backups
    zips = sorted(BACKUP_DIR.glob("rxsuite_*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in zips[20:]:
        try:
            old.unlink()
        except Exception:
            pass
    return {"ok": True, "filename": name, "path": str(path), "size": path.stat().st_size}

@app.route("/api/backup", methods=["POST"])
def api_backup_create():
    data = request.get_json(force=True, silent=True) or {}
    tag = (data.get("tag") or "manual").strip() or "manual"
    try:
        return jsonify(_make_backup(tag))
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/backup/list")
def api_backup_list():
    items = []
    for p in sorted(BACKUP_DIR.glob("rxsuite_*.zip"), key=lambda x: x.stat().st_mtime, reverse=True):
        items.append({
            "filename": p.name,
            "size": p.stat().st_size,
            "mtime": p.stat().st_mtime,
        })
    return jsonify({"ok": True, "backups": items})

@app.route("/api/backup/download/<path:fname>")
def api_backup_download(fname):
    safe = Path(fname).name
    path = BACKUP_DIR / safe
    if not path.exists() or not path.is_file():
        return jsonify({"ok": False, "error": "Not found"}), 404
    return send_file(path, as_attachment=True, download_name=safe)

@app.route("/api/backup/auto", methods=["POST"])
def api_backup_auto():
    """Called by the client on a timer; at most once per hour server-side."""
    import time
    global _last_auto_backup
    now = time.time()
    if now - _last_auto_backup < 3600:
        return jsonify({"ok": True, "skipped": True, "reason": "too-soon"})
    try:
        res = _make_backup("auto")
        _last_auto_backup = now
        return jsonify(res)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


if __name__ == "__main__":
    # RxSuite runs in exactly one place: its own native window. Running this
    # file directly now goes straight through the same launcher used for the
    # packaged .exe, instead of leaving a bare localhost server that would
    # need to be opened by hand in a browser.
    import launcher
    launcher.main()
