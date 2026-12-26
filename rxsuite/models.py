"""Database models for RxSuite."""
from __future__ import annotations

from sqlalchemy import Column, Integer, String, Text
from sqlalchemy.orm import declarative_base

Base = declarative_base()


class Drug(Base):
    __tablename__ = "drugs"
    id = Column(Integer, primary_key=True)
    name = Column(String, unique=True, nullable=False)
    drug_type = Column(String, default="Tab")
    dosage = Column(String, default="")
    times_left = Column(Integer, default=1)
    times_right = Column(Integer, default=3)
    time_of_day = Column(String, default="Morning")
    before_after_meal = Column(String, default="")
    N = Column(Integer, default=1)
    details = Column(Text, default="")


class DiseasePreset(Base):
    __tablename__ = "disease_presets"
    id = Column(Integer, primary_key=True)
    disease_name = Column(String, unique=True, nullable=False)
    drugs_json = Column(Text, default="[]")


class HandwritingSample(Base):
    """Personal handwriting samples for recognition."""
    __tablename__ = "handwriting_samples"
    id = Column(Integer, primary_key=True)
    character = Column(String, nullable=False, index=True)
    sample_index = Column(Integer, default=0)
    image_path = Column(String, default="")
    created_at = Column(String, default="")


class PrescriptionRecord(Base):
    __tablename__ = "prescriptions"
    id = Column(Integer, primary_key=True)
    patient_name = Column(String, default="")
    diagnosis = Column(String, default="")
    date = Column(String, default="")
    fields_json = Column(Text, default="{}")
    created_at = Column(String, default="")
    file_path = Column(String, default="")


def format_drug_line(d: Drug) -> str:
    parts = []
    label = (d.drug_type or "").strip()
    name = (d.name or "").strip()
    if label and name:
        parts.append(f"{label} {name}")
    elif name:
        parts.append(name)
    if d.dosage:
        parts.append(d.dosage)
    if d.times_left is not None and d.times_right is not None:
        parts.append(f"{d.times_left}×{d.times_right}")
    if d.time_of_day:
        parts.append(d.time_of_day)
    if d.before_after_meal:
        parts.append(d.before_after_meal)
    if d.N and d.N > 1:
        parts.append(f"N:{d.N}")
    line = " - ".join(p for p in parts if p)
    if d.details:
        line = f"{line} ({d.details})"
    return line
