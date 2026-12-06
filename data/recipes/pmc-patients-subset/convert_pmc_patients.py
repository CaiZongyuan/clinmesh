#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pyarrow==19.0.1",
# ]
# ///
"""
ClinMesh PMC-Patients Subset Curation Recipe (Cardiology / Endocrinology / Nephrology).

Reads PMC-Patients open-access case summaries (`.json`, `.jsonl`/`.ndjson`, `.csv`, or `.csv.gz`),
filters deterministically for Cardiology, Endocrinology, and Nephrology case abstracts, and emits:
- Bronze: input provenance & curation statistics (`bronze/pmc_patients_bronze_manifest.json`)
- Silver: normalized Parquet index (`silver/pmc_patients_curated_index.parquet`, with clean
  `.ndjson` fallback ONLY if neither `pyarrow` nor `polars` is installed)
- Gold: read-only `Case Source` JSON bundle (`gold/pmc_patients_case_sources.json`) plus
  per-case read-only JSON files (`gold/cases/<case_source_id>.json`) annotated with
  `origin: "open-dataset"`, `nature: "observed"`, `classification: "public-deidentified"`,
  PMID/PMC provenance, demographics, specialty tags, and verbatim narrative — NEVER fabricating
  laboratory values or clinical measurements.
"""

from __future__ import annotations

import argparse
import ast
import csv
import gzip
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_SPECIALTIES = ("cardiology", "endocrinology", "nephrology")

SPECIALTY_KEYWORDS: dict[str, tuple[str, ...]] = {
    "cardiology": (
        "myocardial infarction",
        "coronary artery",
        "acute coronary syndrome",
        "stemi",
        "nstemi",
        "angina",
        "atrial fibrillation",
        "heart failure",
        "cardiomyopathy",
        "arrhythmia",
        "pericarditis",
        "myocarditis",
        "ejection fraction",
        "troponin",
        "percutaneous coronary intervention",
        "coronary angiography",
        "aortic stenosis",
        "mitral regurgitation",
        "ventricular tachycardia",
        "electrocardiogram",
        "echocardiography",
    ),
    "endocrinology": (
        "diabetes mellitus",
        "type 2 diabetes",
        "type 1 diabetes",
        "diabetic ketoacidosis",
        "hba1c",
        "glycated hemoglobin",
        "hyperglycemia",
        "hypoglycemia",
        "insulin",
        "hypothyroidism",
        "hyperthyroidism",
        "thyroiditis",
        "graves disease",
        "cushing",
        "adrenal insufficiency",
        "pituitary adenoma",
        "pheochromocytoma",
        "acromegaly",
        "hyperparathyroidism",
        "thyroid stimulating hormone",
    ),
    "nephrology": (
        "chronic kidney disease",
        "acute kidney injury",
        "nephrotic syndrome",
        "nephritic syndrome",
        "glomerulonephritis",
        "hemodialysis",
        "peritoneal dialysis",
        "renal failure",
        "end-stage renal",
        "serum creatinine",
        "proteinuria",
        "albuminuria",
        "hematuria",
        "egfr",
        "diabetic nephropathy",
        "polycystic kidney",
        "lupus nephritis",
        "uremia",
        "kidney biopsy",
    ),
}

PMC_ID_RE = re.compile(r"(PMC\d+)(?![A-Za-z0-9])", re.IGNORECASE)
AGE_NUMBER_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(year|yr|y|month|mo|week|wk|day)?", re.IGNORECASE)
MISSING_TOKENS = frozenset({"", "NA", "N/A", "n/a", "nan", "NaN", "null", "NULL", "none", "None"})
SQLITE_FORBIDDEN_RE = re.compile(r"\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$", re.IGNORECASE)
MAX_CASE_ID_LENGTH = 80
MAX_AGE_LITERAL_LENGTH = 1024
MAX_AGE_PARSE_DEPTH = 8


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


def clean_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    if text in MISSING_TOKENS:
        return None
    return text


def sanitize_case_id(raw: str) -> str:
    stripped = raw.strip()
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", stripped)
    cleaned = re.sub(r"\.{2,}", "-", cleaned)
    cleaned = re.sub(r"-{2,}", "-", cleaned).strip(".-")
    if not cleaned:
        return "case"
    if len(cleaned) > MAX_CASE_ID_LENGTH:
        suffix = hashlib.sha256(stripped.encode("utf-8")).hexdigest()[:8]
        prefix = cleaned[: MAX_CASE_ID_LENGTH - 9].rstrip(".-")
        return f"{prefix}-{suffix}" if prefix else f"case-{suffix}"
    return cleaned


def normalize_sex(raw: Any) -> str:
    text = (clean_str(raw) or "").lower()
    if text in {"m", "male", "man", "boy"}:
        return "male"
    if text in {"f", "female", "woman", "girl"}:
        return "female"
    return "unknown"


def parse_age_years(raw: Any, _depth: int = 0) -> float | None:
    if raw is None or _depth > MAX_AGE_PARSE_DEPTH:
        return None
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        val = float(raw)
        return round(val, 2) if 0.0 <= val <= 125.0 else None

    if isinstance(raw, list) and raw:
        first = raw[0]
        if isinstance(first, (list, tuple)) and first:
            num = parse_age_years(first[0], _depth + 1)
            unit = str(first[1]).lower() if len(first) > 1 else "year"
            if num is None:
                return None
            if unit.startswith("month"):
                return round(num / 12.0, 2)
            if unit.startswith("week"):
                return round(num / 52.0, 2)
            if unit.startswith("day"):
                return round(num / 365.0, 2)
            return round(num, 2)
        return parse_age_years(first, _depth + 1)

    text = clean_str(raw)
    if text is None:
        return None
    if text.startswith("[") and len(text) <= MAX_AGE_LITERAL_LENGTH:
        try:
            parsed_literal = ast.literal_eval(text)
            return parse_age_years(parsed_literal, _depth + 1)
        except (ValueError, SyntaxError, TypeError, RecursionError, MemoryError):
            pass
    match = AGE_NUMBER_RE.search(text)
    if match is None:
        return None
    num = float(match.group(1))
    unit = (match.group(2) or "year").lower()
    if unit.startswith("mo"):
        return round(num / 12.0, 2)
    if unit.startswith("wk") or unit.startswith("week"):
        return round(num / 52.0, 2)
    if unit.startswith("day"):
        return round(num / 365.0, 2)
    return round(num, 2) if 0.0 <= num <= 125.0 else None


def extract_pmc_id(row: dict[str, Any]) -> str | None:
    for key in ("pmc_id", "pmcid", "PMCID", "file_path", "patient_uid"):
        val = clean_str(row.get(key))
        if val is None:
            continue
        match = PMC_ID_RE.search(val)
        if match is not None:
            return match.group(1).upper()
    return None


def classify_specialties(title: str, narrative: str, allowed: tuple[str, ...]) -> list[str]:
    haystack = f"{title}\n{narrative}".lower()
    matched: list[str] = []
    for specialty in allowed:
        keywords = SPECIALTY_KEYWORDS.get(specialty, ())
        if any(kw in haystack for kw in keywords):
            matched.append(specialty)
    return matched


def read_pmc_records(file_path: Path) -> list[dict[str, Any]]:
    lower_name = file_path.name.lower()
    is_gz = lower_name.endswith(".gz")
    opener = gzip.open if is_gz else open
    stripped_name = lower_name[:-3] if is_gz else lower_name

    if stripped_name.endswith(".csv"):
        with opener(file_path, "rt", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            return [dict(row) for row in reader]

    if stripped_name.endswith(".jsonl") or stripped_name.endswith(".ndjson"):
        records: list[dict[str, Any]] = []
        with opener(file_path, "rt", encoding="utf-8-sig") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                parsed = json.loads(line)
                if isinstance(parsed, dict):
                    records.append(parsed)
        return records

    if stripped_name.endswith(".json"):
        with opener(file_path, "rt", encoding="utf-8-sig") as fh:
            parsed = json.load(fh)
        if isinstance(parsed, list):
            return [item for item in parsed if isinstance(item, dict)]
        if isinstance(parsed, dict):
            for key in ("records", "cases", "patients", "data"):
                if isinstance(parsed.get(key), list):
                    return [item for item in parsed[key] if isinstance(item, dict)]
            return [parsed]

    raise ValueError(
        f"Unsupported PMC-Patients source extension for '{file_path}' (expected .json, .jsonl, .ndjson, .csv, or .gz)"
    )


def _resolve_relative_input(base_dir: Path, raw_path: str) -> Path:
    if "\x00" in raw_path:
        raise ValueError("Input path contains illegal NUL byte")
    candidate = Path(raw_path)
    if candidate.is_absolute():
        return assert_safe_input_path(candidate)
    combined = base_dir / candidate
    if ".." in candidate.parts:
        assert_safe_input_path(combined)
        return assert_safe_input_path(combined.resolve(strict=False))
    return assert_safe_input_path(combined, walk_from=base_dir)


def resolve_input_file(sources_path: Path) -> Path:
    assert_safe_input_path(sources_path)
    lower = sources_path.name.lower()
    if lower.endswith((".jsonl", ".ndjson", ".csv", ".csv.gz", ".jsonl.gz")):
        return sources_path

    raw = json.loads(sources_path.read_text(encoding="utf-8"))
    base_dir = sources_path.parent
    if isinstance(raw, list):
        # The JSON file itself is a PMC-Patients array.
        return sources_path
    if isinstance(raw, dict):
        if "patient" in raw and ("patient_uid" in raw or "patient_id" in raw):
            return sources_path
        entries = raw.get("sources") if isinstance(raw.get("sources"), dict) else raw
        if isinstance(entries, dict):
            for key in ("pmc_patients", "patients", "cases", "input", "file"):
                val = entries.get(key)
                if isinstance(val, str):
                    return _resolve_relative_input(base_dir, val)
                if isinstance(val, dict) and isinstance(val.get("path"), str):
                    return _resolve_relative_input(base_dir, val["path"])
    raise ValueError(f"Could not resolve PMC-Patients input file from '{sources_path}'")


def write_parquet_or_ndjson(
    rows: list[dict[str, Any]],
    output_path: Path,
    column_order: list[str],
) -> tuple[Path, str]:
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


def run_curation(
    input_file: Path,
    output_dir: Path,
    recipe_id: str,
    recipe_version: str,
    specialties: tuple[str, ...],
    max_cases: int,
) -> int:
    assert_safe_input_path(input_file)
    if not input_file.is_file():
        print(f"PMC-Patients input file not found: {input_file}", file=sys.stderr)
        return 2

    output_dir.mkdir(parents=True, exist_ok=True)
    bronze_dir = output_dir / "bronze"
    silver_dir = output_dir / "silver"
    gold_dir = output_dir / "gold"
    cases_dir = gold_dir / "cases"
    bronze_dir.mkdir(parents=True, exist_ok=True)
    silver_dir.mkdir(parents=True, exist_ok=True)
    cases_dir.mkdir(parents=True, exist_ok=True)

    input_sha, input_bytes = sha256_and_size(input_file)
    raw_records = read_pmc_records(input_file)
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    quality_errors: list[str] = []
    quality_warnings: list[str] = []
    seen_case_ids: set[str] = set()
    specialty_counts: dict[str, int] = {spec: 0 for spec in specialties}
    curated_cases: list[dict[str, Any]] = []
    silver_rows: list[dict[str, Any]] = []

    for idx, row in enumerate(raw_records):
        narrative = clean_str(row.get("patient") or row.get("narrative") or row.get("summary"))
        if narrative is None:
            quality_warnings.append(f"Row {idx} missing clinical narrative ('patient'); skipped")
            continue

        title = clean_str(row.get("title")) or ""
        matched_specialties = classify_specialties(title, narrative, specialties)
        if not matched_specialties:
            continue

        raw_uid = (
            clean_str(row.get("patient_uid"))
            or clean_str(row.get("patient_id"))
            or f"row-{idx}"
        )
        case_source_id = f"pmc-patient-{sanitize_case_id(raw_uid)}"
        if case_source_id in seen_case_ids:
            quality_warnings.append(f"Duplicate patient_uid '{raw_uid}' skipped")
            continue
        seen_case_ids.add(case_source_id)

        pmid = clean_str(row.get("PMID") or row.get("pmid"))
        pmc_id = extract_pmc_id(row)
        file_path_val = clean_str(row.get("file_path"))
        age_years = parse_age_years(row.get("age"))
        age_raw = clean_str(row.get("age"))
        sex = normalize_sex(row.get("gender") or row.get("sex"))

        for spec in matched_specialties:
            specialty_counts[spec] = specialty_counts.get(spec, 0) + 1

        case_source = {
            "schemaVersion": "clinmesh.case-source.v1",
            "caseSourceId": case_source_id,
            "readonlyExternalHistory": True,
            "origin": "open-dataset",
            "nature": "observed",
            "classification": "public-deidentified",
            "specialtyTags": matched_specialties,
            "primarySpecialty": matched_specialties[0],
            "demographics": {
                "ageYears": age_years,
                "ageRaw": age_raw,
                "sex": sex,
            },
            "chiefClinicalNarrative": narrative,
            "provenance": {
                "sourceDataset": "PMC-Patients",
                "patientUid": raw_uid,
                "pmid": pmid,
                "pmcId": pmc_id,
                "articleTitle": title or None,
                "filePath": file_path_val,
                "sourceUrl": f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/" if pmid else None,
            },
            "fieldDerivations": {
                "demographics.ageYears": "observed",
                "demographics.sex": "observed",
                "chiefClinicalNarrative": "observed",
                "specialtyTags": "annotated",
                "provenance": "observed",
            },
            "nonFabricationGuarantee": {
                "fabricatedLabValues": False,
                "fabricatedVitalSigns": False,
                "note": "Preserves verbatim PMC-Patients open-access narrative without inventing unstated measurements.",
            },
            "curatedAt": now_iso,
        }
        curated_cases.append(case_source)

        silver_rows.append(
            {
                "case_source_id": case_source_id,
                "patient_uid": raw_uid,
                "pmid": pmid,
                "pmc_id": pmc_id,
                "primary_specialty": matched_specialties[0],
                "specialty_tags": ",".join(matched_specialties),
                "age_years": age_years,
                "sex": sex,
                "narrative_char_count": len(narrative),
                "article_title": title or None,
            }
        )

        if len(curated_cases) >= max_cases:
            break

    if len(curated_cases) == 0:
        quality_errors.append(
            f"Zero PMC-Patients cases matched target specialties ({', '.join(specialties)})"
        )

    # Emit Bronze provenance manifest
    bronze_path = bronze_dir / "pmc_patients_bronze_manifest.json"
    bronze_path.write_text(
        json.dumps(
            {
                "schemaVersion": "clinmesh.pmc-patients.bronze.v1",
                "sourceFileName": input_file.name,
                "sourceSha256": input_sha,
                "sourceByteLength": input_bytes,
                "totalScanned": len(raw_records),
                "curatedCount": len(curated_cases),
                "targetSpecialties": list(specialties),
                "specialtyHitCounts": specialty_counts,
                "curatedAt": now_iso,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    # Emit Silver Parquet index
    silver_columns = [
        "case_source_id",
        "patient_uid",
        "pmid",
        "pmc_id",
        "primary_specialty",
        "specialty_tags",
        "age_years",
        "sex",
        "narrative_char_count",
        "article_title",
    ]
    silver_path, silver_fmt = write_parquet_or_ndjson(
        silver_rows,
        silver_dir / "pmc_patients_curated_index.parquet",
        silver_columns,
    )

    # Emit Gold read-only Case Source bundle + per-case JSON files
    gold_bundle_path = gold_dir / "pmc_patients_case_sources.json"
    gold_bundle_path.write_text(
        json.dumps(
            {
                "schemaVersion": "clinmesh.pmc-case-sources.v1",
                "recipeId": recipe_id,
                "recipeVersion": recipe_version,
                "readonlyExternalHistory": True,
                "origin": "open-dataset",
                "nature": "observed",
                "classification": "public-deidentified",
                "specialties": list(specialties),
                "caseCount": len(curated_cases),
                "cases": curated_cases,
                "curatedAt": now_iso,
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )

    per_case_files: list[dict[str, Any]] = []
    for case_obj in curated_cases:
        rel_case_path = f"gold/cases/{case_obj['caseSourceId']}.json"
        abs_case_path = output_dir / rel_case_path
        abs_case_path.write_text(
            json.dumps(case_obj, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        c_sha, c_bytes = sha256_and_size(abs_case_path)
        per_case_files.append(
            {
                "path": rel_case_path,
                "sha256": c_sha,
                "byteLength": c_bytes,
                "layer": "gold",
                "mediaType": "application/json",
            }
        )

    bronze_sha, bronze_bytes = sha256_and_size(bronze_path)
    silver_sha, silver_bytes = sha256_and_size(silver_path)
    gold_sha, gold_bytes = sha256_and_size(gold_bundle_path)

    base_source = {
        "publisher": "PubMed Central Open Access Subset / PMC-Patients (Zhao et al., Scientific Data 2023)",
        "sourceId": "pmc-patients-subset",
        "url": "https://huggingface.co/datasets/zhengyun21/PMC-Patients",
        "retrievedAt": now_iso,
    }
    base_license = {
        "id": "CC-BY-SA-4.0",
        "redistribution": True,
        "attribution": "PMC-Patients (Zhao et al., Scientific Data 2023; PubMed Central Open Access Subset, CC BY-SA 4.0)",
        "termsUrl": "https://creativecommons.org/licenses/by-sa/4.0/",
    }
    base_deid = {
        "attestedBy": "pmc-open-access-published-case-reports",
        "attestedAt": now_iso,
        "method": "Published de-identified PubMed Central Open Access clinical case reports",
        "noDirectIdentifiers": True,
    }

    bronze_asset_id = "open-pmc-patients-subset-bronze"
    silver_asset_id = "open-pmc-patients-subset-silver-index"
    gold_asset_id = "open-pmc-patients-subset-case-sources"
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
                "category": "evidence",
                "packKind": "dataset-package",
                "title": "PMC-Patients Subset Bronze Provenance Manifest",
                "description": "Bronze input checksum and specialty selection summary for PMC-Patients curation.",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": base_source,
                "license": base_license,
                "deidentification": base_deid,
                "storage": {
                    "format": "json",
                    "uri": "bronze/pmc_patients_bronze_manifest.json",
                    "sha256": bronze_sha,
                    "byteLength": bronze_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                },
                "createdAt": now_iso,
            },
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": silver_asset_id,
                "version": recipe_version,
                "category": "research",
                "packKind": "dataset-package",
                "title": "PMC-Patients Cardiology/Endocrinology/Nephrology Silver Index",
                "description": "Tabular Silver index of curated PMC-Patients open-access case summaries with PMID/PMC provenance and specialty tags.",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": base_source,
                "license": base_license,
                "deidentification": base_deid,
                "storage": {
                    "format": silver_fmt,
                    "uri": f"silver/{silver_path.name}",
                    "sha256": silver_sha,
                    "byteLength": silver_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                    "parentAssetIds": [bronze_asset_id],
                },
                "createdAt": now_iso,
            },
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": gold_asset_id,
                "version": recipe_version,
                "category": "simulation",
                "packKind": "case-pack",
                "title": "PMC-Patients Curated Read-Only Case Sources (Cardiology / Endocrinology / Nephrology)",
                "description": "Read-only observed Case Source JSON bundle preserving verbatim PMC-Patients narratives and provenance without fabricating laboratory values.",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": base_source,
                "license": base_license,
                "deidentification": base_deid,
                "storage": {
                    "format": "json",
                    "uri": "gold/pmc_patients_case_sources.json",
                    "sha256": gold_sha,
                    "byteLength": gold_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                    "parentAssetIds": [silver_asset_id],
                },
                "createdAt": now_iso,
            },
        ],
        "files": [
            {
                "path": "bronze/pmc_patients_bronze_manifest.json",
                "sha256": bronze_sha,
                "byteLength": bronze_bytes,
                "layer": "bronze",
                "mediaType": "application/json",
            },
            {
                "path": f"silver/{silver_path.name}",
                "sha256": silver_sha,
                "byteLength": silver_bytes,
                "layer": "silver",
                "mediaType": "application/vnd.apache.parquet" if silver_fmt == "parquet" else "application/x-ndjson",
            },
            {
                "path": "gold/pmc_patients_case_sources.json",
                "sha256": gold_sha,
                "byteLength": gold_bytes,
                "layer": "gold",
                "mediaType": "application/json",
            },
            *per_case_files,
        ],
        "lineageEdges": [
            {
                "parentAssetId": bronze_asset_id,
                "parentVersion": recipe_version,
                "childAssetId": silver_asset_id,
                "childVersion": recipe_version,
            },
            {
                "parentAssetId": silver_asset_id,
                "parentVersion": recipe_version,
                "childAssetId": gold_asset_id,
                "childVersion": recipe_version,
            },
        ],
        "qualitySummary": {
            "passed": passed,
            "recordCount": len(curated_cases),
            "errorCount": len(quality_errors),
            "warningCount": len(quality_warnings),
            "notes": "; ".join(quality_errors)
            if quality_errors
            else f"Curated {len(curated_cases)} read-only Case Sources across {specialty_counts} (silver format: {silver_fmt})",
        },
    }

    (output_dir / "recipe-output.json").write_text(
        json.dumps(output_manifest, indent=2) + "\n",
        encoding="utf-8",
    )
    print(
        f"[pmc-patients-subset] scanned={len(raw_records)} curated={len(curated_cases)} "
        f"silver_format={silver_fmt} passed={passed}"
    )
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ClinMesh PMC-Patients Cardiology/Endocrinology/Nephrology curator")
    parser.add_argument("--recipe-id", default="pmc-patients-subset")
    parser.add_argument("--recipe-version", default="1.0.0")
    parser.add_argument("--sources", default=None, help="JSON sources manifest or PMC-Patients JSON/JSONL/CSV file")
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

    raw_specialties = params.get("specialties") or os.environ.get("PMC_PATIENTS_SPECIALTIES")
    if isinstance(raw_specialties, str):
        specialties = tuple(s.strip().lower() for s in raw_specialties.split(",") if s.strip())
    elif isinstance(raw_specialties, list):
        specialties = tuple(str(s).strip().lower() for s in raw_specialties if str(s).strip())
    else:
        specialties = DEFAULT_SPECIALTIES

    max_cases_raw = params.get("maxCases") or os.environ.get("PMC_PATIENTS_MAX_CASES") or 50
    max_cases = max(1, int(max_cases_raw))

    try:
        input_file = resolve_input_file(Path(sources_path_str))
        return run_curation(
            input_file=input_file,
            output_dir=Path(args.output_dir),
            recipe_id=args.recipe_id,
            recipe_version=args.recipe_version,
            specialties=specialties or DEFAULT_SPECIALTIES,
            max_cases=max_cases,
        )
    except ValueError as err:
        print(str(err), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
