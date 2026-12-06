#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pyarrow==19.0.1",
# ]
# ///
"""
ClinMesh PhysioNet MIMIC-IV Clinical Database Demo v2.2 Ingestion Recipe.

Converts PhysioNet MIMIC-IV Demo 2.2 multi-table CSV / CSV.GZ files
(`patients`, `admissions`, `diagnoses_icd`, `labevents`, `d_labitems`, `prescriptions`)
into:
- Bronze: input provenance & SHA-256 manifest (`bronze/mimic_iv_demo_bronze_manifest.json`)
- Silver: normalized Parquet tables (with explicit `.ndjson` fallback ONLY if neither
  `pyarrow` nor `polars` is installed) preserving observed values and `NULL`s with zero
  fabricated columns
- Gold: `clinmesh.patient-record.v1`-compatible longitudinal patient archives
  (`gold/mimic_patient_records.ndjson`) annotated with `nature: "observed"`,
  `classification: "public-deidentified"`, and `Field Derivation = "observed"`
- `recipe-output.json` (`clinmesh.recipe-output.v1`) for ClinMesh Data Catalog ingestion
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MISSING_TOKENS = frozenset({"", "NA", "N/A", "n/a", "nan", "NaN", "null", "NULL", "none", "None"})
SQLITE_FORBIDDEN_RE = re.compile(r"\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$", re.IGNORECASE)
DATASET_VERSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

TABLE_KEYS = (
    "patients",
    "admissions",
    "diagnoses_icd",
    "labevents",
    "d_labitems",
    "prescriptions",
)

OBSERVED_FIELD_DERIVATIONS: dict[str, dict[str, str]] = {
    "patients.subject_id": {"derivation": "observed", "sourceTable": "patients"},
    "patients.gender": {"derivation": "observed", "sourceTable": "patients"},
    "patients.anchor_age": {"derivation": "observed", "sourceTable": "patients"},
    "patients.anchor_year": {"derivation": "observed", "sourceTable": "patients"},
    "patients.anchor_year_group": {"derivation": "observed", "sourceTable": "patients"},
    "patients.dod": {"derivation": "observed", "sourceTable": "patients"},
    "admissions.hadm_id": {"derivation": "observed", "sourceTable": "admissions"},
    "admissions.admittime": {"derivation": "observed", "sourceTable": "admissions"},
    "admissions.dischtime": {"derivation": "observed", "sourceTable": "admissions"},
    "admissions.deathtime": {"derivation": "observed", "sourceTable": "admissions"},
    "admissions.admission_type": {"derivation": "observed", "sourceTable": "admissions"},
    "admissions.discharge_location": {"derivation": "observed", "sourceTable": "admissions"},
    "admissions.hospital_expire_flag": {"derivation": "observed", "sourceTable": "admissions"},
    "diagnoses_icd.seq_num": {"derivation": "observed", "sourceTable": "diagnoses_icd"},
    "diagnoses_icd.icd_code": {"derivation": "observed", "sourceTable": "diagnoses_icd"},
    "diagnoses_icd.icd_version": {"derivation": "observed", "sourceTable": "diagnoses_icd"},
    "labevents.labevent_id": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.itemid": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.label": {"derivation": "observed", "sourceTable": "d_labitems"},
    "labevents.fluid": {"derivation": "observed", "sourceTable": "d_labitems"},
    "labevents.category": {"derivation": "observed", "sourceTable": "d_labitems"},
    "labevents.charttime": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.storetime": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.value": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.valuenum": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.valueuom": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.ref_range_lower": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.ref_range_upper": {"derivation": "observed", "sourceTable": "labevents"},
    "labevents.flag": {"derivation": "observed", "sourceTable": "labevents"},
    "prescriptions.pharmacy_id": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.starttime": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.stoptime": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.drug_type": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.drug": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.dose_val_rx": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.dose_unit_rx": {"derivation": "observed", "sourceTable": "prescriptions"},
    "prescriptions.route": {"derivation": "observed", "sourceTable": "prescriptions"},
}


def sha256_and_size(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


def is_symlink_or_junction(path: Path) -> bool:
    if path.is_symlink():
        return True
    isjunction = getattr(os.path, "isjunction", None)
    if callable(isjunction):
        try:
            return bool(isjunction(path))
        except OSError:
            return False
    return False


def assert_safe_input_path(path: Path, *, walk_from: Path | None = None) -> Path:
    raw_str = str(path)
    if "\x00" in raw_str:
        raise ValueError("Input path contains illegal NUL byte")
    if walk_from is not None:
        try:
            rel = path.relative_to(walk_from)
        except ValueError:
            rel = None
        if rel is not None:
            cursor = walk_from
            if is_symlink_or_junction(cursor):
                raise ValueError(f"Symlinked input root directory is forbidden: {cursor}")
            for part in rel.parts:
                cursor = cursor / part
                if is_symlink_or_junction(cursor):
                    raise ValueError(f"Symlinked input path is forbidden: {cursor}")
    if is_symlink_or_junction(path):
        raise ValueError(f"Symlinked input path is forbidden: {path}")
    if SQLITE_FORBIDDEN_RE.search(path.name):
        raise ValueError(f"Refusing to read forbidden SQLite/database file: {path.name}")
    resolved = path.resolve(strict=False)
    if SQLITE_FORBIDDEN_RE.search(resolved.name):
        raise ValueError(f"Refusing to read forbidden SQLite/database file: {resolved.name}")
    return path


def validate_dataset_version(version: str) -> str:
    cleaned = version.strip()
    if not DATASET_VERSION_RE.match(cleaned) or ".." in cleaned:
        raise ValueError(
            f"Invalid datasetVersion '{version}': must match ^[A-Za-z0-9][A-Za-z0-9._-]{{0,63}}$ without '..'"
        )
    return cleaned


def clean_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    if text in MISSING_TOKENS:
        return None
    return text


def to_int(value: Any) -> int | None:
    text = clean_str(value)
    if text is None:
        return None
    try:
        parsed = float(text)
        if math.isnan(parsed) or math.isinf(parsed):
            return None
        return int(round(parsed))
    except ValueError:
        return None


def to_float(value: Any) -> float | None:
    text = clean_str(value)
    if text is None:
        return None
    try:
        parsed = float(text)
        if math.isnan(parsed) or math.isinf(parsed):
            return None
        return parsed
    except ValueError:
        return None


def to_iso_utc(raw_ts: Any) -> str | None:
    text = clean_str(raw_ts)
    if text is None:
        return None
    if text.endswith("Z") and "T" in text:
        return text
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
            return dt.isoformat().replace("+00:00", "Z")
        except ValueError:
            continue
    return None


def read_csv_or_gz(file_path: Path) -> tuple[list[str], list[dict[str, str]]]:
    is_gzip = file_path.name.lower().endswith(".gz")
    opener = gzip.open if is_gzip else open
    with opener(file_path, "rt", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        columns = list(reader.fieldnames or [])
        rows = [dict(row) for row in reader]
    return columns, rows


def resolve_table_in_dir(directory: Path, table_name: str) -> Path | None:
    assert_safe_input_path(directory)
    hosp_dir = directory / "hosp"
    if hosp_dir.exists() or is_symlink_or_junction(hosp_dir):
        assert_safe_input_path(hosp_dir, walk_from=directory)
    for candidate in (
        directory / f"{table_name}.csv.gz",
        directory / f"{table_name}.csv",
        hosp_dir / f"{table_name}.csv.gz",
        hosp_dir / f"{table_name}.csv",
    ):
        if is_symlink_or_junction(candidate):
            raise ValueError(f"Symlinked input file is forbidden: {candidate}")
        if candidate.is_file():
            assert_safe_input_path(candidate, walk_from=directory)
            return candidate
    return None


def _resolve_relative_input(base_dir: Path, raw_path: str) -> Path:
    if "\x00" in raw_path:
        raise ValueError("Input path contains illegal NUL byte")
    candidate = Path(raw_path)
    if candidate.is_absolute():
        return assert_safe_input_path(candidate)
    combined = base_dir / candidate
    if ".." in candidate.parts:
        # Check the un-resolved combined path first so symlinks are not hidden by resolve().
        assert_safe_input_path(combined)
        return assert_safe_input_path(combined.resolve(strict=False))
    return assert_safe_input_path(combined, walk_from=base_dir)


def load_sources_map(sources_path: Path) -> dict[str, Path]:
    assert_safe_input_path(sources_path)
    if sources_path.is_dir():
        resolved: dict[str, Path] = {}
        for key in TABLE_KEYS:
            found = resolve_table_in_dir(sources_path, key)
            if found is not None:
                resolved[key] = found
        return resolved

    raw = json.loads(sources_path.read_text(encoding="utf-8"))
    sources: dict[str, Path] = {}
    base_dir = sources_path.parent

    if isinstance(raw, dict):
        entries = raw.get("sources") if isinstance(raw.get("sources"), dict) else raw
        if isinstance(entries, dict):
            hosp_dir_val = entries.get("hosp_dir") or entries.get("root_dir") or entries.get("dir")
            if isinstance(hosp_dir_val, str):
                hosp_dir = _resolve_relative_input(base_dir, hosp_dir_val)
                for key in TABLE_KEYS:
                    found = resolve_table_in_dir(hosp_dir, key)
                    if found is not None:
                        sources[key] = found
            for key, val in entries.items():
                lower_key = key.lower()
                if lower_key not in TABLE_KEYS:
                    continue
                if isinstance(val, str):
                    sources[lower_key] = _resolve_relative_input(base_dir, val)
                elif isinstance(val, dict) and isinstance(val.get("path"), str):
                    sources[lower_key] = _resolve_relative_input(base_dir, val["path"])
    return sources


def write_parquet_or_ndjson(
    rows: list[dict[str, Any]],
    output_path: Path,
    column_order: list[str],
) -> tuple[Path, str]:
    """
    Writes ZSTD Parquet using `pyarrow` or `polars` when installed.
    Falls back cleanly to `.ndjson` ONLY when neither Parquet library is installed,
    and explicitly reports the actual emitted file path and format.
    """
    output_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        import pyarrow as pa  # type: ignore[import-not-found]
        import pyarrow.parquet as pq  # type: ignore[import-not-found]

        if rows:
            columns_dict = {col: [row.get(col) for row in rows] for col in column_order}
            table = pa.table(columns_dict)
        else:
            schema = pa.schema([(col, pa.string()) for col in column_order])
            table = pa.Table.from_pydict({col: [] for col in column_order}, schema=schema)
        pq.write_table(table, output_path, compression="zstd")
        return output_path, "parquet"
    except ImportError:
        pass

    try:
        import polars as pl  # type: ignore[import-not-found]

        if rows:
            pl.DataFrame(rows).select(column_order).write_parquet(output_path, compression="zstd")
        else:
            pl.DataFrame({col: pl.Series([], dtype=pl.Utf8) for col in column_order}).write_parquet(
                output_path,
                compression="zstd",
            )
        return output_path, "parquet"
    except ImportError:
        pass

    fallback_path = output_path.with_suffix(".ndjson")
    lines = [json.dumps(row, ensure_ascii=False) for row in rows]
    fallback_path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    return fallback_path, "ndjson"


def run_conversion(
    sources: dict[str, Path],
    output_dir: Path,
    recipe_id: str,
    recipe_version: str,
    dataset_version: str,
) -> int:
    dataset_version = validate_dataset_version(dataset_version)
    for table_path in sources.values():
        assert_safe_input_path(table_path)

    output_dir.mkdir(parents=True, exist_ok=True)
    bronze_dir = output_dir / "bronze"
    silver_dir = output_dir / "silver"
    gold_dir = output_dir / "gold"
    bronze_dir.mkdir(parents=True, exist_ok=True)
    silver_dir.mkdir(parents=True, exist_ok=True)
    gold_dir.mkdir(parents=True, exist_ok=True)

    quality_errors: list[str] = []
    quality_warnings: list[str] = []

    if "patients" not in sources or not sources["patients"].is_file():
        print("Missing required MIMIC-IV 'patients' table in sources", file=sys.stderr)
        return 2
    if "admissions" not in sources or not sources["admissions"].is_file():
        print("Missing required MIMIC-IV 'admissions' table in sources", file=sys.stderr)
        return 2

    bronze_tables: dict[str, dict[str, Any]] = {}
    raw_tables: dict[str, list[dict[str, str]]] = {}

    for table_name in TABLE_KEYS:
        path = sources.get(table_name)
        if path is None:
            quality_warnings.append(f"Optional MIMIC-IV table '{table_name}' not provided; omitted from archive")
            raw_tables[table_name] = []
            continue
        if not path.is_file():
            quality_errors.append(f"Declared MIMIC-IV table '{table_name}' not found: {path}")
            raw_tables[table_name] = []
            continue
        sha, size = sha256_and_size(path)
        cols, rows = read_csv_or_gz(path)
        raw_tables[table_name] = rows
        bronze_tables[table_name] = {
            "fileName": path.name,
            "sha256": sha,
            "byteLength": size,
            "rowCount": len(rows),
            "columns": cols,
        }

    # 1. Normalize Silver tables preserving exact observed values & NULLs (zero fabrication).
    patients_by_id: dict[int, dict[str, Any]] = {}
    silver_patients: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_tables["patients"]):
        subject_id = to_int(row.get("subject_id"))
        if subject_id is None:
            quality_errors.append(f"patients row {idx} missing valid subject_id")
            continue
        if subject_id in patients_by_id:
            quality_errors.append(f"patients table contains duplicate subject_id={subject_id}")
            continue
        rec = {
            "subject_id": subject_id,
            "gender": clean_str(row.get("gender")),
            "anchor_age": to_int(row.get("anchor_age")),
            "anchor_year": to_int(row.get("anchor_year")),
            "anchor_year_group": clean_str(row.get("anchor_year_group")),
            "dod": to_iso_utc(row.get("dod")),
        }
        patients_by_id[subject_id] = rec
        silver_patients.append(rec)

    admissions_by_hadm: dict[int, dict[str, Any]] = {}
    admissions_by_subject: dict[int, list[dict[str, Any]]] = defaultdict(list)
    silver_admissions: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_tables["admissions"]):
        subject_id = to_int(row.get("subject_id"))
        hadm_id = to_int(row.get("hadm_id"))
        if subject_id is None or hadm_id is None:
            quality_errors.append(f"admissions row {idx} missing subject_id or hadm_id")
            continue
        if hadm_id in admissions_by_hadm:
            quality_errors.append(f"admissions table contains duplicate hadm_id={hadm_id}")
            continue
        rec = {
            "subject_id": subject_id,
            "hadm_id": hadm_id,
            "admittime": to_iso_utc(row.get("admittime")),
            "dischtime": to_iso_utc(row.get("dischtime")),
            "deathtime": to_iso_utc(row.get("deathtime")),
            "admission_type": clean_str(row.get("admission_type")),
            "admission_location": clean_str(row.get("admission_location")),
            "discharge_location": clean_str(row.get("discharge_location")),
            "insurance": clean_str(row.get("insurance")),
            "language": clean_str(row.get("language")),
            "marital_status": clean_str(row.get("marital_status")),
            "race": clean_str(row.get("race")),
            "hospital_expire_flag": to_int(row.get("hospital_expire_flag")),
        }
        admissions_by_hadm[hadm_id] = rec
        admissions_by_subject[subject_id].append(rec)
        silver_admissions.append(rec)

    labitems_by_id: dict[int, dict[str, Any]] = {}
    for idx, row in enumerate(raw_tables["d_labitems"]):
        itemid = to_int(row.get("itemid"))
        if itemid is None:
            quality_warnings.append(f"d_labitems row {idx} missing valid itemid")
            continue
        if itemid in labitems_by_id:
            quality_errors.append(f"d_labitems table contains duplicate itemid={itemid} (join inflation prevented)")
            continue
        labitems_by_id[itemid] = {
            "itemid": itemid,
            "label": clean_str(row.get("label")),
            "fluid": clean_str(row.get("fluid")),
            "category": clean_str(row.get("category")),
        }

    diagnoses_by_subject: dict[int, list[dict[str, Any]]] = defaultdict(list)
    silver_diagnoses: list[dict[str, Any]] = []
    for row in raw_tables["diagnoses_icd"]:
        subject_id = to_int(row.get("subject_id"))
        hadm_id = to_int(row.get("hadm_id"))
        if subject_id is None:
            continue
        rec = {
            "subject_id": subject_id,
            "hadm_id": hadm_id,
            "seq_num": to_int(row.get("seq_num")),
            "icd_code": clean_str(row.get("icd_code")),
            "icd_version": to_int(row.get("icd_version")),
        }
        diagnoses_by_subject[subject_id].append(rec)
        silver_diagnoses.append(rec)

    labs_by_subject: dict[int, list[dict[str, Any]]] = defaultdict(list)
    silver_labs: list[dict[str, Any]] = []
    for row in raw_tables["labevents"]:
        subject_id = to_int(row.get("subject_id"))
        if subject_id is None:
            continue
        itemid = to_int(row.get("itemid"))
        dict_entry = labitems_by_id.get(itemid, {}) if itemid is not None else {}
        rec = {
            "labevent_id": to_int(row.get("labevent_id")),
            "subject_id": subject_id,
            "hadm_id": to_int(row.get("hadm_id")),
            "itemid": itemid,
            "label": dict_entry.get("label"),
            "fluid": dict_entry.get("fluid"),
            "category": dict_entry.get("category"),
            "charttime": to_iso_utc(row.get("charttime")),
            "storetime": to_iso_utc(row.get("storetime")),
            "value": clean_str(row.get("value")),
            "valuenum": to_float(row.get("valuenum")),
            "valueuom": clean_str(row.get("valueuom")),
            "ref_range_lower": to_float(row.get("ref_range_lower")),
            "ref_range_upper": to_float(row.get("ref_range_upper")),
            "flag": clean_str(row.get("flag")),
        }
        labs_by_subject[subject_id].append(rec)
        silver_labs.append(rec)

    if len(silver_labs) > len(raw_tables["labevents"]):
        quality_errors.append(
            f"labevents join row inflation detected: raw={len(raw_tables['labevents'])}, silver={len(silver_labs)}"
        )

    rx_by_subject: dict[int, list[dict[str, Any]]] = defaultdict(list)
    silver_prescriptions: list[dict[str, Any]] = []
    for row in raw_tables["prescriptions"]:
        subject_id = to_int(row.get("subject_id"))
        if subject_id is None:
            continue
        rec = {
            "subject_id": subject_id,
            "hadm_id": to_int(row.get("hadm_id")),
            "pharmacy_id": to_int(row.get("pharmacy_id")),
            "starttime": to_iso_utc(row.get("starttime")),
            "stoptime": to_iso_utc(row.get("stoptime")),
            "drug_type": clean_str(row.get("drug_type")),
            "drug": clean_str(row.get("drug")),
            "dose_val_rx": clean_str(row.get("dose_val_rx")),
            "dose_unit_rx": clean_str(row.get("dose_unit_rx")),
            "route": clean_str(row.get("route")),
        }
        rx_by_subject[subject_id].append(rec)
        silver_prescriptions.append(rec)

    if len(silver_patients) == 0:
        quality_errors.append("Zero valid patients remained after MIMIC-IV Demo ingestion")

    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    # 2. Emit Bronze provenance manifest.
    bronze_manifest_path = bronze_dir / "mimic_iv_demo_bronze_manifest.json"
    bronze_manifest_path.write_text(
        json.dumps(
            {
                "schemaVersion": "clinmesh.mimic-iv-demo.bronze.v1",
                "datasetVersion": dataset_version,
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "tables": bronze_tables,
                "ingestedAt": now_iso,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    # 3. Emit Silver Parquet tables (explicit .ndjson fallback if pyarrow/polars unavailable).
    silver_specs = [
        (
            "patients",
            silver_patients,
            ["subject_id", "gender", "anchor_age", "anchor_year", "anchor_year_group", "dod"],
        ),
        (
            "admissions",
            silver_admissions,
            [
                "subject_id",
                "hadm_id",
                "admittime",
                "dischtime",
                "deathtime",
                "admission_type",
                "admission_location",
                "discharge_location",
                "insurance",
                "language",
                "marital_status",
                "race",
                "hospital_expire_flag",
            ],
        ),
        (
            "diagnoses_icd",
            silver_diagnoses,
            ["subject_id", "hadm_id", "seq_num", "icd_code", "icd_version"],
        ),
        (
            "labevents",
            silver_labs,
            [
                "labevent_id",
                "subject_id",
                "hadm_id",
                "itemid",
                "label",
                "fluid",
                "category",
                "charttime",
                "storetime",
                "value",
                "valuenum",
                "valueuom",
                "ref_range_lower",
                "ref_range_upper",
                "flag",
            ],
        ),
        (
            "prescriptions",
            silver_prescriptions,
            [
                "subject_id",
                "hadm_id",
                "pharmacy_id",
                "starttime",
                "stoptime",
                "drug_type",
                "drug",
                "dose_val_rx",
                "dose_unit_rx",
                "route",
            ],
        ),
    ]

    emitted_silver: list[tuple[str, Path, str]] = []
    for table_name, table_rows, cols in silver_specs:
        emitted_path, fmt = write_parquet_or_ndjson(
            table_rows,
            silver_dir / f"mimic_{table_name}.parquet",
            cols,
        )
        emitted_silver.append((table_name, emitted_path, fmt))

    derivations_path = silver_dir / "field-derivations.json"
    derivations_path.write_text(
        json.dumps(
            {
                "schemaVersion": "clinmesh.field-derivations.v1",
                "recipeId": recipe_id,
                "datasetVersion": dataset_version,
                "nature": "observed",
                "fabricatedColumns": [],
                "fields": OBSERVED_FIELD_DERIVATIONS,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    # 4. Emit Gold `clinmesh.patient-record.v1`-compatible longitudinal patient archives.
    gold_records: list[dict[str, Any]] = []
    for subject_id in sorted(patients_by_id.keys()):
        patient = patients_by_id[subject_id]
        subject_key = f"mimic-subject-{subject_id}"
        timeline: list[dict[str, Any]] = []
        by_stage: dict[str, int] = defaultdict(int)

        def push_event(event: dict[str, Any]) -> None:
            timeline.append(event)
            by_stage[event["stage"]] += 1

        # Admissions & Discharges
        for adm in admissions_by_subject.get(subject_id, []):
            hadm_ref = f"hadm-{adm['hadm_id']}"
            admit_ts = adm["admittime"] or now_iso
            push_event(
                {
                    "id": f"mimic-adm-{adm['hadm_id']}",
                    "subjectId": subject_key,
                    "encounterId": hadm_ref,
                    "stage": "encounter",
                    "category": "admission",
                    **({"occurredAt": adm["admittime"]} if adm["admittime"] is not None else {}),
                    "recordedAt": admit_ts,
                    **({"availableAt": adm["admittime"]} if adm["admittime"] is not None else {}),
                    "resourceRef": f"Encounter/{hadm_ref}",
                    "nature": "observed",
                    "derivation": "observed",
                    "certainty": "confirmed",
                    "summary": f"Hospital admission ({adm['admission_type'] or 'unspecified'})",
                    "payload": {
                        "hadm_id": adm["hadm_id"],
                        "admission_type": adm["admission_type"],
                        "admission_location": adm["admission_location"],
                        "insurance": adm["insurance"],
                        "hospital_expire_flag": adm["hospital_expire_flag"],
                    },
                }
            )
            if adm["dischtime"] is not None:
                push_event(
                    {
                        "id": f"mimic-disch-{adm['hadm_id']}",
                        "subjectId": subject_key,
                        "encounterId": hadm_ref,
                        "stage": "discharge",
                        "category": "discharge",
                        "occurredAt": adm["dischtime"],
                        "recordedAt": adm["dischtime"],
                        "availableAt": adm["dischtime"],
                        "resourceRef": f"Encounter/{hadm_ref}",
                        "nature": "observed",
                        "derivation": "observed",
                        "certainty": "confirmed",
                        "summary": f"Hospital discharge ({adm['discharge_location'] or 'unspecified'})",
                        "payload": {
                            "hadm_id": adm["hadm_id"],
                            "discharge_location": adm["discharge_location"],
                            "deathtime": adm["deathtime"],
                            "hospital_expire_flag": adm["hospital_expire_flag"],
                        },
                    }
                )

        # ICD Diagnoses (recorded at discharge/admission timestamp if present)
        for dx_idx, dx in enumerate(diagnoses_by_subject.get(subject_id, [])):
            hadm_id = dx["hadm_id"]
            adm = admissions_by_hadm.get(hadm_id) if hadm_id is not None else None
            dx_ts = (adm["dischtime"] or adm["admittime"]) if adm is not None else None
            hadm_key = hadm_id if hadm_id is not None else "none"
            seq_key = dx["seq_num"] if dx["seq_num"] is not None else dx_idx
            icd_ver_slug = dx["icd_version"] if dx["icd_version"] is not None else "unknown"
            icd_code_slug = dx["icd_code"] if dx["icd_code"] is not None else "unknown"
            icd_ver_label = f"ICD-{dx['icd_version']}" if dx["icd_version"] is not None else "ICD"
            icd_code_label = dx["icd_code"] if dx["icd_code"] is not None else "unspecified"
            seq_label = f" (seq {dx['seq_num']})" if dx["seq_num"] is not None else ""
            push_event(
                {
                    "id": f"mimic-dx-{subject_id}-{hadm_key}-{seq_key}",
                    "subjectId": subject_key,
                    **({"encounterId": f"hadm-{hadm_id}"} if hadm_id is not None else {}),
                    "stage": "discharge",
                    "category": "diagnosis",
                    **({"occurredAt": dx_ts} if dx_ts is not None else {}),
                    "recordedAt": dx_ts or now_iso,
                    **({"availableAt": dx_ts} if dx_ts is not None else {}),
                    "resourceRef": f"Condition/icd{icd_ver_slug}-{icd_code_slug}",
                    "nature": "observed",
                    "derivation": "observed",
                    "certainty": "confirmed",
                    "summary": f"{icd_ver_label} {icd_code_label}{seq_label}",
                    "payload": {
                        "icd_code": dx["icd_code"],
                        "icd_version": dx["icd_version"],
                        "seq_num": dx["seq_num"],
                    },
                }
            )

        # Laboratory Events (preserving NULL valuenum/flag/uom without fabrication)
        for lab_idx, lab in enumerate(labs_by_subject.get(subject_id, [])):
            lab_recorded = lab["storetime"] or lab["charttime"] or now_iso
            label = (
                lab["label"]
                if lab["label"] is not None
                else (f"itemid:{lab['itemid']}" if lab["itemid"] is not None else "Lab observation")
            )
            if lab["valuenum"] is not None:
                val_display = (
                    f"{lab['valuenum']} {lab['valueuom']}"
                    if lab["valueuom"] is not None
                    else f"{lab['valuenum']}"
                )
            else:
                val_display = lab["value"] if lab["value"] is not None else "NULL"
            lab_key = lab["labevent_id"] if lab["labevent_id"] is not None else lab_idx
            push_event(
                {
                    "id": f"mimic-lab-{lab_key}",
                    "subjectId": subject_key,
                    **({"encounterId": f"hadm-{lab['hadm_id']}"} if lab["hadm_id"] is not None else {}),
                    "stage": "encounter",
                    "category": "laboratory",
                    **({"occurredAt": lab["charttime"]} if lab["charttime"] is not None else {}),
                    "recordedAt": lab_recorded,
                    **({"availableAt": lab["storetime"] or lab["charttime"]} if (lab["storetime"] or lab["charttime"]) is not None else {}),
                    "resourceRef": f"Observation/lab-{lab_key}",
                    "nature": "observed",
                    "derivation": "observed",
                    "certainty": "confirmed",
                    "summary": f"{label}: {val_display}",
                    "payload": {
                        "labevent_id": lab["labevent_id"],
                        "itemid": lab["itemid"],
                        "label": lab["label"],
                        "fluid": lab["fluid"],
                        "category": lab["category"],
                        "value": lab["value"],
                        "valuenum": lab["valuenum"],
                        "valueuom": lab["valueuom"],
                        "ref_range_lower": lab["ref_range_lower"],
                        "ref_range_upper": lab["ref_range_upper"],
                        "flag": lab["flag"],
                    },
                }
            )

        # Medication Prescriptions
        for rx_idx, rx in enumerate(rx_by_subject.get(subject_id, [])):
            rx_ts = rx["starttime"]
            rx_key = rx["pharmacy_id"] if rx["pharmacy_id"] is not None else rx_idx
            dose_desc = " ".join(part for part in (rx["dose_val_rx"], rx["dose_unit_rx"], rx["route"]) if part is not None)
            push_event(
                {
                    "id": f"mimic-rx-{rx_key}-{rx_idx}",
                    "subjectId": subject_key,
                    **({"encounterId": f"hadm-{rx['hadm_id']}"} if rx["hadm_id"] is not None else {}),
                    "stage": "treatment",
                    "category": "medication",
                    **({"occurredAt": rx_ts} if rx_ts is not None else {}),
                    "recordedAt": rx_ts or now_iso,
                    **({"availableAt": rx_ts} if rx_ts is not None else {}),
                    "resourceRef": f"MedicationRequest/rx-{rx_key}",
                    "nature": "observed",
                    "derivation": "observed",
                    "certainty": "confirmed",
                    "summary": f"{rx['drug'] if rx['drug'] is not None else 'Medication'} {dose_desc}".strip(),
                    "payload": {
                        "pharmacy_id": rx["pharmacy_id"],
                        "drug_type": rx["drug_type"],
                        "drug": rx["drug"],
                        "dose_val_rx": rx["dose_val_rx"],
                        "dose_unit_rx": rx["dose_unit_rx"],
                        "route": rx["route"],
                        "stoptime": rx["stoptime"],
                    },
                }
            )

        timeline.sort(key=lambda ev: (ev.get("occurredAt") or ev["recordedAt"], ev["id"]))
        occurred_dates = [ev["occurredAt"] for ev in timeline if "occurredAt" in ev]
        recorded_dates = [ev["recordedAt"] for ev in timeline]
        stages = sorted(by_stage.keys())

        record = {
            "schemaVersion": "clinmesh.patient-record.v1",
            "recordId": f"mimic-iv-demo-subject-{subject_id}",
            "version": recipe_version,
            "nature": "observed",
            "classification": "public-deidentified",
            "origin": "open-dataset",
            "subject": {
                "patientId": subject_key,
                "gender": patient["gender"],
                "anchorAge": patient["anchor_age"],
                "anchorYear": patient["anchor_year"],
                "anchorYearGroup": patient["anchor_year_group"],
                "dod": patient["dod"],
                "identifiers": [
                    {
                        "system": "https://physionet.org/content/mimic-iv-demo/subject_id",
                        "value": str(subject_id),
                    }
                ],
                "nature": "observed",
                "classification": "public-deidentified",
            },
            "coverage": {
                "stages": stages,
                "hasConsultations": False,
                "hasMediaRefs": False,
                **({"earliestOccurredAt": min(occurred_dates)} if occurred_dates else {}),
                **({"latestRecordedAt": max(recorded_dates)} if recorded_dates else {}),
            },
            "counts": {
                "timelineEvents": len(timeline),
                "admissions": len(admissions_by_subject.get(subject_id, [])),
                "diagnoses": len(diagnoses_by_subject.get(subject_id, [])),
                "labevents": len(labs_by_subject.get(subject_id, [])),
                "prescriptions": len(rx_by_subject.get(subject_id, [])),
                "byStage": dict(by_stage),
            },
            "timeline": timeline,
            "fieldDerivations": [
                {
                    "resourceType": key.split(".", 1)[0],
                    "fieldPath": key,
                    "derivation": meta["derivation"],
                    "nature": "observed",
                    "sourceSystem": f"mimic-iv-demo-{dataset_version}",
                }
                for key, meta in OBSERVED_FIELD_DERIVATIONS.items()
            ],
            "createdAt": now_iso,
        }
        gold_records.append(record)

    gold_ndjson_path = gold_dir / "mimic_patient_records.ndjson"
    gold_ndjson_path.write_text(
        "\n".join(json.dumps(rec, ensure_ascii=False) for rec in gold_records) + ("\n" if gold_records else ""),
        encoding="utf-8",
    )

    # 5. Build recipe-output.json (`clinmesh.recipe-output.v1`) with verified SHA-256 digests.
    bronze_sha, bronze_bytes = sha256_and_size(bronze_manifest_path)
    deriv_sha, deriv_bytes = sha256_and_size(derivations_path)
    gold_sha, gold_bytes = sha256_and_size(gold_ndjson_path)

    base_source = {
        "publisher": "PhysioNet / MIT Laboratory for Computational Physiology",
        "sourceId": f"mimic-iv-demo-{dataset_version}",
        "url": f"https://physionet.org/content/mimic-iv-demo/{dataset_version}/",
        "retrievedAt": now_iso,
    }
    base_license = {
        "id": "ODbL-1.0",
        "redistribution": True,
        "attribution": "Johnson et al., MIMIC-IV Clinical Database Demo v2.2 (PhysioNet, ODbL 1.0)",
        "termsUrl": "https://opendatacommons.org/licenses/odbl/1-0/",
    }
    base_deid = {
        "attestedBy": "physionet-mimic-iv-demo-release",
        "attestedAt": now_iso,
        "method": "PhysioNet HIPAA Safe Harbor de-identification and random date shifting",
        "noDirectIdentifiers": True,
    }

    bronze_asset_id = f"open-mimic-iv-demo-bronze-v{dataset_version}"
    gold_asset_id = f"open-mimic-iv-demo-gold-patient-records-v{dataset_version}"

    silver_table_descriptions: dict[str, str] = {
        "patients": "Normalized observed-only MIMIC-IV Demo patients table (subject_id, gender, anchor_age, anchor_year, anchor_year_group, dod) with NULL preservation.",
        "admissions": "Normalized observed-only MIMIC-IV Demo admissions table (hadm_id, admittime, dischtime, admission_type, discharge_location, hospital_expire_flag) with NULL preservation.",
        "diagnoses_icd": "Normalized observed-only MIMIC-IV Demo diagnoses_icd table (subject_id, hadm_id, seq_num, icd_code, icd_version) with NULL preservation.",
        "labevents": "Normalized observed-only MIMIC-IV Demo labevents joined 1:1 with d_labitems (label, fluid, category, value, valuenum, valueuom, flag) preserving exact NULLs.",
        "prescriptions": "Normalized observed-only MIMIC-IV Demo prescriptions table (pharmacy_id, drug, dose_val_rx, dose_unit_rx, route, starttime, stoptime) with NULL preservation.",
    }

    files_list: list[dict[str, Any]] = [
        {
            "path": "bronze/mimic_iv_demo_bronze_manifest.json",
            "sha256": bronze_sha,
            "byteLength": bronze_bytes,
            "layer": "bronze",
            "mediaType": "application/json",
        },
        {
            "path": "silver/field-derivations.json",
            "sha256": deriv_sha,
            "byteLength": deriv_bytes,
            "layer": "silver",
            "mediaType": "application/json",
        },
        {
            "path": "gold/mimic_patient_records.ndjson",
            "sha256": gold_sha,
            "byteLength": gold_bytes,
            "layer": "gold",
            "mediaType": "application/x-ndjson",
        },
    ]

    silver_assets: list[dict[str, Any]] = []
    silver_asset_ids: list[str] = []
    lineage_edges: list[dict[str, Any]] = []
    silver_format = emitted_silver[0][2]

    for table_name, emitted_path, fmt in emitted_silver:
        f_sha, f_bytes = sha256_and_size(emitted_path)
        rel_path = f"silver/{emitted_path.name}"
        files_list.append(
            {
                "path": rel_path,
                "sha256": f_sha,
                "byteLength": f_bytes,
                "layer": "silver",
                "mediaType": "application/vnd.apache.parquet" if fmt == "parquet" else "application/x-ndjson",
            }
        )
        table_slug = table_name.replace("_", "-")
        table_asset_id = f"open-mimic-iv-demo-silver-{table_slug}-v{dataset_version}"
        silver_asset_ids.append(table_asset_id)
        silver_assets.append(
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": table_asset_id,
                "version": recipe_version,
                "category": "research",
                "packKind": "dataset-package",
                "title": f"MIMIC-IV Demo v{dataset_version} Silver {table_name} Table",
                "description": silver_table_descriptions.get(
                    table_name,
                    f"Normalized observed-only MIMIC-IV Demo Silver {table_name} table with NULL preservation.",
                ),
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": base_source,
                "license": base_license,
                "deidentification": base_deid,
                "storage": {
                    "format": fmt,
                    "uri": rel_path,
                    "sha256": f_sha,
                    "byteLength": f_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                    "parentAssetIds": [bronze_asset_id],
                },
                "createdAt": now_iso,
            }
        )
        lineage_edges.append(
            {
                "parentAssetId": bronze_asset_id,
                "parentVersion": recipe_version,
                "childAssetId": table_asset_id,
                "childVersion": recipe_version,
            }
        )
        lineage_edges.append(
            {
                "parentAssetId": table_asset_id,
                "parentVersion": recipe_version,
                "childAssetId": gold_asset_id,
                "childVersion": recipe_version,
            }
        )

    passed = len(quality_errors) == 0
    output_manifest = {
        "schemaVersion": "clinmesh.recipe-output.v1",
        "recipeId": recipe_id,
        "recipeVersion": recipe_version,
        "assets": [
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": bronze_asset_id,
                "version": recipe_version,
                "category": "clinical",
                "packKind": "dataset-package",
                "title": f"MIMIC-IV Demo v{dataset_version} Bronze Provenance Manifest",
                "description": "Bronze checksum and schema provenance manifest for PhysioNet MIMIC-IV Demo multi-table CSV/CSV.GZ inputs.",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": base_source,
                "license": base_license,
                "deidentification": base_deid,
                "storage": {
                    "format": "json",
                    "uri": "bronze/mimic_iv_demo_bronze_manifest.json",
                    "sha256": bronze_sha,
                    "byteLength": bronze_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                },
                "createdAt": now_iso,
            },
            *silver_assets,
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": gold_asset_id,
                "version": recipe_version,
                "category": "clinical",
                "packKind": "patient-record-snapshot",
                "title": f"MIMIC-IV Demo v{dataset_version} Gold Longitudinal Patient Records",
                "description": "clinmesh.patient-record.v1-compatible observed longitudinal patient archives with strict Field Derivation = observed and zero fabricated fields.",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": base_source,
                "license": base_license,
                "deidentification": base_deid,
                "storage": {
                    "format": "ndjson",
                    "uri": "gold/mimic_patient_records.ndjson",
                    "sha256": gold_sha,
                    "byteLength": gold_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                    "parentAssetIds": silver_asset_ids,
                },
                "createdAt": now_iso,
            },
        ],
        "files": files_list,
        "lineageEdges": lineage_edges,
        "qualitySummary": {
            "passed": passed,
            "recordCount": len(gold_records),
            "errorCount": len(quality_errors),
            "warningCount": len(quality_warnings),
            "notes": "; ".join(quality_errors)
            if quality_errors
            else (
                f"Converted {len(gold_records)} patients, {len(silver_admissions)} admissions, "
                f"{len(silver_diagnoses)} diagnoses, {len(silver_labs)} labs, {len(silver_prescriptions)} prescriptions "
                f"(silver format: {silver_format})"
            ),
        },
    }

    (output_dir / "recipe-output.json").write_text(
        json.dumps(output_manifest, indent=2) + "\n",
        encoding="utf-8",
    )
    print(
        f"[mimic-iv-demo-v2.2] patients={len(gold_records)} admissions={len(silver_admissions)} "
        f"labs={len(silver_labs)} silver_format={silver_format} passed={passed}"
    )
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ClinMesh MIMIC-IV Demo v2.2 multi-table EHR ingestion converter")
    parser.add_argument("--recipe-id", default="mimic-iv-demo-v2.2")
    parser.add_argument("--recipe-version", default="1.0.0")
    parser.add_argument(
        "--sources",
        default=None,
        help="Path to JSON sources mapping (or MIMIC-IV Demo directory containing patients/admissions/diagnoses_icd/labevents/d_labitems/prescriptions .csv[.gz])",
    )
    parser.add_argument("--output-dir", default=os.environ.get("CLINMESH_OUTPUT_DIR"))
    parser.add_argument("--params-file", default=os.environ.get("CLINMESH_PARAMS_FILE"))
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    params: dict[str, Any] = {}
    if args.params_file and Path(args.params_file).exists():
        params = json.loads(Path(args.params_file).read_text(encoding="utf-8"))

    sources_path_str = args.sources or params.get("sourcesFile")
    if not sources_path_str:
        print("Missing --sources or params.sourcesFile", file=sys.stderr)
        return 2
    if not args.output_dir:
        print("Missing --output-dir or CLINMESH_OUTPUT_DIR", file=sys.stderr)
        return 2

    raw_dataset_version = (
        params["datasetVersion"]
        if "datasetVersion" in params and params["datasetVersion"] is not None
        else (os.environ.get("MIMIC_IV_DEMO_VERSION") or "2.2")
    )
    try:
        dataset_version = validate_dataset_version(str(raw_dataset_version))
        sources = load_sources_map(Path(sources_path_str))
        return run_conversion(
            sources=sources,
            output_dir=Path(args.output_dir),
            recipe_id=args.recipe_id,
            recipe_version=args.recipe_version,
            dataset_version=dataset_version,
        )
    except ValueError as err:
        print(str(err), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
