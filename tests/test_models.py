"""Basic unit tests for RxSuite models and helpers."""
from __future__ import annotations

import sys
from pathlib import Path

# Ensure project root is on path
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from rxsuite.models import Drug, format_drug_line
from rxsuite.config import DEFAULT_SETTINGS, STANDARD_FIELD_NAMES, load_settings


def test_format_drug_line_basic():
    d = Drug(
        name="Amoxicillin",
        drug_type="Cap",
        dosage="500mg",
        times_left=1,
        times_right=3,
        time_of_day="Morning",
        before_after_meal="After meal",
        N=1,
        details="",
    )
    line = format_drug_line(d)
    assert "Cap Amoxicillin" in line
    assert "500mg" in line
    assert "1×3" in line
    assert "Morning" in line
    assert "After meal" in line


def test_format_drug_line_with_details_and_n():
    d = Drug(
        name="Metformin",
        drug_type="Tab",
        dosage="850mg",
        times_left=1,
        times_right=2,
        time_of_day="",
        before_after_meal="",
        N=2,
        details="with food",
    )
    line = format_drug_line(d)
    assert "N:2" in line
    assert "(with food)" in line


def test_standard_field_names_include_drugs():
    assert "patient_name" in STANDARD_FIELD_NAMES
    assert "drug_1" in STANDARD_FIELD_NAMES
    assert "drug_15" in STANDARD_FIELD_NAMES
    assert STANDARD_FIELD_NAMES.count("drug_10") == 1


def test_default_settings_structure():
    assert "field_rects" in DEFAULT_SETTINGS
    assert "print_settings" in DEFAULT_SETTINGS
    assert "handwriting" in DEFAULT_SETTINGS
    assert DEFAULT_SETTINGS["handwriting"]["enabled"] is False


def test_load_settings_returns_dict():
    s = load_settings()
    assert isinstance(s, dict)
    assert "field_rects" in s
