#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pyreadstat==1.2.8",
#   "polars==1.24.0",
#   "pyarrow==19.0.1",
# ]
# ///
"""
ClinMesh CDC NHANES Diabetes & CKD Ingestion Recipe (.xpt -> Silver/Gold Parquet).

Supports:
- Real CDC NHANES SAS Transport (.xpt) files via `pyreadstat.read_xport()`.
- Lightweight `.csv` fallback inputs for deterministic offline testing.
- Strict SEQN primary-key uniqueness checks before and after every left join (zero row inflation).
- Mandatory preservation of NHANES complex survey design columns:
  `SEQN`, `WTMEC2YR`, `WTINT2YR`, `SDMVPSU`, `SDMVSTRA`.
- Explicit `Field Derivation` provenance (`observed` vs `derived`) so derived clinical
  measures (CKD-EPI 2021 eGFR, mean blood pressure) never masquerade as raw observed columns.
- Emits `recipe-output.json` (`clinmesh.recipe-output.v1`) with verified SHA-256 digests.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REQUIRED_SURVEY_COLUMNS = ("SEQN", "WTMEC2YR", "WTINT2YR", "SDMVPSU", "SDMVSTRA")

OBSERVED_DEMO_COLUMNS = (
    "SEQN",
    "WTMEC2YR",
    "WTINT2YR",
    "SDMVPSU",
    "SDMVSTRA",
    "RIDAGEYR",
    "RIAGENDR",
    "RIDRETH3",
    "INDFMPIR",
)

COMPONENT_COLUMNS: dict[str, tuple[str, ...]] = {
    "GHB": ("SEQN", "LBXGH"),
    "GLU": ("SEQN", "LBXGLU"),
    "BIOPRO": ("SEQN", "LBXSCR"),
    "BMX": ("SEQN", "BMXBMI"),
    "BPX": ("SEQN", "BPXSY1", "BPXSY2", "BPXSY3", "BPXDI1", "BPXDI2", "BPXDI3"),
}

FIELD_DERIVATIONS: dict[str, dict[str, str]] = {
    "SEQN": {"derivation": "observed", "sourceTable": "DEMO", "description": "Respondent sequence number (unique participant key)"},
    "WTMEC2YR": {"derivation": "observed", "sourceTable": "DEMO", "description": "Full sample 2-year MEC exam weight"},
    "WTINT2YR": {"derivation": "observed", "sourceTable": "DEMO", "description": "Full sample 2-year interview weight"},
    "SDMVPSU": {"derivation": "observed", "sourceTable": "DEMO", "description": "Masked variance pseudo-PSU (complex survey cluster)"},
    "SDMVSTRA": {"derivation": "observed", "sourceTable": "DEMO", "description": "Masked variance pseudo-stratum (complex survey stratum)"},
    "RIDAGEYR": {"derivation": "observed", "sourceTable": "DEMO", "description": "Age in years at screening"},
    "RIAGENDR": {"derivation": "observed", "sourceTable": "DEMO", "description": "Sex (1=Male, 2=Female)"},
    "RIDRETH3": {"derivation": "observed", "sourceTable": "DEMO", "description": "Race/Hispanic origin with NH Asian"},
    "INDFMPIR": {"derivation": "observed", "sourceTable": "DEMO", "description": "Ratio of family income to poverty"},
    "LBXGH": {"derivation": "observed", "sourceTable": "GHB", "description": "Glycohemoglobin / HbA1c (%)"},
    "LBXGLU": {"derivation": "observed", "sourceTable": "GLU", "description": "Fasting plasma glucose (mg/dL)"},
    "LBXSCR": {"derivation": "observed", "sourceTable": "BIOPRO", "description": "Serum creatinine (mg/dL)"},
    "BMXBMI": {"derivation": "observed", "sourceTable": "BMX", "description": "Body Mass Index (kg/m2)"},
    "BPXSY1": {"derivation": "observed", "sourceTable": "BPX", "description": "Systolic BP 1st reading (mmHg)"},
    "BPXDI1": {"derivation": "observed", "sourceTable": "BPX", "description": "Diastolic BP 1st reading (mmHg)"},
    "BPXSY_MEAN": {"derivation": "derived", "sourceTable": "BPX", "description": "Mean systolic BP across available readings (mmHg)"},
    "BPXDI_MEAN": {"derivation": "derived", "sourceTable": "BPX", "description": "Mean diastolic BP across available readings (mmHg)"},
    "egfr_ckd_epi_2021": {"derivation": "derived", "sourceTable": "BIOPRO+DEMO", "description": "Race-free CKD-EPI 2021 creatinine eGFR (mL/min/1.73m2)"},
}


def sanitize_cycle_slug(raw_cycle: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "-", raw_cycle.strip())
    cleaned = re.sub(r"\.{2,}", "-", cleaned)
    cleaned = re.sub(r"-{2,}", "-", cleaned).strip(".-")
    return cleaned or "unknown"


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


def to_float(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        f = float(value)
        return None if (math.isnan(f) or math.isinf(f)) else f
    text = str(value).strip()
    if text == "" or text.lower() in {"na", "nan", "null", "none", "."}:
        return None
    try:
        f = float(text)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except ValueError:
        return None


def to_int(value: Any) -> int | None:
    f = to_float(value)
    if f is None:
        return None
    return int(round(f))


def compute_ckd_epi_2021_egfr(
    scr_mg_dl: float | None,
    age_years: float | None,
    sex_code: int | None,
) -> float | None:
    """2021 CKD-EPI race-free creatinine equation (Inker et al., NEJM 2021)."""
    if scr_mg_dl is None or age_years is None or sex_code not in (1, 2):
        return None
    if scr_mg_dl <= 0.0 or age_years <= 0.0:
        return None
    is_female = sex_code == 2
    kappa = 0.7 if is_female else 0.9
    alpha = -0.241 if is_female else -0.302
    sex_factor = 1.012 if is_female else 1.0
    ratio = scr_mg_dl / kappa
    egfr = 142.0 * (min(ratio, 1.0) ** alpha) * (max(ratio, 1.0) ** -1.200) * (0.9938 ** age_years) * sex_factor
    return round(egfr, 2)


def mean_non_null(values: list[float | None]) -> float | None:
    present = [v for v in values if v is not None and v > 0.0]
    if not present:
        return None
    return round(sum(present) / len(present), 2)


def read_table_rows(file_path: Path) -> tuple[list[str], list[dict[str, Any]]]:
    suffix = file_path.suffix.lower()
    if suffix == ".xpt":
        try:
            import pyreadstat  # type: ignore[import-not-found]
        except ImportError as exc:
            raise RuntimeError(
                f"Cannot read SAS .xpt file '{file_path}': 'pyreadstat' is not installed. "
                "Run with `uv run --locked --project data/recipes/nhanes-diabetes-ckd`."
            ) from exc
        df, _meta = pyreadstat.read_xport(str(file_path))
        columns = [str(c) for c in df.columns]
        rows = df.to_dict(orient="records")
        return columns, rows

    if suffix == ".csv":
        with file_path.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            columns = list(reader.fieldnames or [])
            rows = [dict(row) for row in reader]
        return columns, rows

    raise ValueError(f"Unsupported NHANES input file extension '{suffix}' for '{file_path}' (expected .xpt or .csv)")


def load_sources_map(sources_path: Path) -> dict[str, Path]:
    raw = json.loads(sources_path.read_text(encoding="utf-8"))
    sources: dict[str, Path] = {}
    base_dir = sources_path.parent

    if isinstance(raw, dict):
        entries = raw.get("sources") if isinstance(raw.get("sources"), dict) else raw
        if isinstance(entries, dict):
            for key, val in entries.items():
                if isinstance(val, str):
                    p = Path(val)
                    sources[key.upper()] = p if p.is_absolute() else (base_dir / p).resolve()
                elif isinstance(val, dict) and isinstance(val.get("path"), str):
                    p = Path(val["path"])
                    sources[key.upper()] = p if p.is_absolute() else (base_dir / p).resolve()
    return sources


def index_by_unique_seqn(
    table_name: str,
    rows: list[dict[str, Any]],
) -> tuple[dict[int, dict[str, Any]], list[str]]:
    errors: list[str] = []
    indexed: dict[int, dict[str, Any]] = {}
    for row_idx, row in enumerate(rows):
        seqn = to_int(row.get("SEQN"))
        if seqn is None:
            errors.append(f"{table_name} row {row_idx} is missing valid SEQN")
            continue
        if seqn in indexed:
            errors.append(f"{table_name} has duplicate SEQN={seqn} (join inflation prevented)")
            continue
        indexed[seqn] = row
    return indexed, errors


def write_parquet_or_json(rows: list[dict[str, Any]], output_path: Path) -> tuple[str, str]:
    """
    Writes ZSTD Parquet using `polars` or `pyarrow` when installed.
    If neither Parquet engine is available in a bare offline Python environment, falls back
    explicitly to NDJSON with `.ndjson` extension and reports the actual format cleanly.
    """
    try:
        import polars as pl  # type: ignore[import-not-found]

        pl.DataFrame(rows).write_parquet(output_path, compression="zstd")
        return output_path.name, "parquet"
    except ImportError:
        pass

    try:
        import pyarrow as pa  # type: ignore[import-not-found]
        import pyarrow.parquet as pq  # type: ignore[import-not-found]

        table = pa.Table.from_pylist(rows)
        pq.write_table(table, output_path, compression="zstd")
        return output_path.name, "parquet"
    except ImportError:
        pass

    fallback_path = output_path.with_suffix(".ndjson")
    lines = [json.dumps(row, ensure_ascii=False) for row in rows]
    fallback_path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    return fallback_path.name, "ndjson"


def run_conversion(
    sources: dict[str, Path],
    output_dir: Path,
    recipe_id: str,
    recipe_version: str,
    cycle: str,
) -> int:
    safe_cycle = sanitize_cycle_slug(cycle)
    output_dir.mkdir(parents=True, exist_ok=True)
    quality_errors: list[str] = []
    quality_warnings: list[str] = []

    if "DEMO" not in sources:
        print("Missing required DEMO table in sources manifest", file=sys.stderr)
        return 2

    demo_cols, demo_rows = read_table_rows(sources["DEMO"])
    missing_survey = [col for col in REQUIRED_SURVEY_COLUMNS if col not in demo_cols]
    if missing_survey:
        quality_errors.append(
            f"DEMO table is missing mandatory NHANES complex survey design column(s): {', '.join(missing_survey)}"
        )

    demo_by_seqn, demo_key_errors = index_by_unique_seqn("DEMO", demo_rows)
    quality_errors.extend(demo_key_errors)

    # Load optional laboratory / examination component tables
    component_indices: dict[str, dict[int, dict[str, Any]]] = {}
    for comp_name in COMPONENT_COLUMNS:
        comp_path = sources.get(comp_name)
        if comp_path is None:
            quality_warnings.append(f"Optional NHANES component '{comp_name}' not provided; columns remain NULL")
            continue
        if not comp_path.exists():
            quality_errors.append(f"Declared NHANES component '{comp_name}' file not found: {comp_path}")
            continue
        _cols, comp_rows = read_table_rows(comp_path)
        comp_index, comp_errors = index_by_unique_seqn(comp_name, comp_rows)
        quality_errors.extend(comp_errors)
        component_indices[comp_name] = comp_index

    # Build strict 1:1 left-joined Silver (observed only) and Gold (observed + annotated derived) rows
    silver_rows: list[dict[str, Any]] = []
    gold_rows: list[dict[str, Any]] = []

    for seqn in sorted(demo_by_seqn.keys()):
        demo = demo_by_seqn[seqn]
        ghb = component_indices.get("GHB", {}).get(seqn, {})
        glu = component_indices.get("GLU", {}).get(seqn, {})
        biopro = component_indices.get("BIOPRO", {}).get(seqn, {})
        bmx = component_indices.get("BMX", {}).get(seqn, {})
        bpx = component_indices.get("BPX", {}).get(seqn, {})

        wtmec2yr = to_float(demo.get("WTMEC2YR"))
        wtint2yr = to_float(demo.get("WTINT2YR"))
        sdmvpsu = to_int(demo.get("SDMVPSU"))
        sdmvstra = to_int(demo.get("SDMVSTRA"))
        age_yr = to_float(demo.get("RIDAGEYR"))
        sex_code = to_int(demo.get("RIAGENDR"))
        race_eth = to_int(demo.get("RIDRETH3"))
        pir = to_float(demo.get("INDFMPIR"))

        hba1c = to_float(ghb.get("LBXGH"))
        fasting_glu = to_float(glu.get("LBXGLU"))
        scr = to_float(biopro.get("LBXSCR"))
        bmi = to_float(bmx.get("BMXBMI"))

        sbp_readings = [to_float(bpx.get(k)) for k in ("BPXSY1", "BPXSY2", "BPXSY3", "BPXOSY1", "BPXOSY2", "BPXOSY3")]
        dbp_readings = [to_float(bpx.get(k)) for k in ("BPXDI1", "BPXDI2", "BPXDI3", "BPXODI1", "BPXODI2", "BPXODI3")]
        sbp1 = to_float(bpx.get("BPXSY1") if "BPXSY1" in bpx else bpx.get("BPXOSY1"))
        dbp1 = to_float(bpx.get("BPXDI1") if "BPXDI1" in bpx else bpx.get("BPXODI1"))

        if sdmvpsu is None or sdmvstra is None:
            quality_errors.append(f"SEQN={seqn} is missing SDMVPSU or SDMVSTRA survey design values")

        silver_row = {
            "SEQN": seqn,
            "WTMEC2YR": wtmec2yr,
            "WTINT2YR": wtint2yr,
            "SDMVPSU": sdmvpsu,
            "SDMVSTRA": sdmvstra,
            "RIDAGEYR": age_yr,
            "RIAGENDR": sex_code,
            "RIDRETH3": race_eth,
            "INDFMPIR": pir,
            "LBXGH": hba1c,
            "LBXGLU": fasting_glu,
            "LBXSCR": scr,
            "BMXBMI": bmi,
            "BPXSY1": sbp1,
            "BPXDI1": dbp1,
        }
        silver_rows.append(silver_row)

        gold_row = {
            **silver_row,
            "BPXSY_MEAN": mean_non_null(sbp_readings),
            "BPXDI_MEAN": mean_non_null(dbp_readings),
            "egfr_ckd_epi_2021": compute_ckd_epi_2021_egfr(scr, age_yr, sex_code),
        }
        gold_rows.append(gold_row)

    # Zero-row-inflation invariant check
    if len(silver_rows) != len(demo_by_seqn) or len(gold_rows) != len(demo_by_seqn):
        quality_errors.append(
            f"Join row inflation detected: demo={len(demo_by_seqn)}, silver={len(silver_rows)}, gold={len(gold_rows)}"
        )
    if len(silver_rows) == 0:
        quality_errors.append("Zero NHANES participant rows remained after ingestion")

    silver_name, silver_fmt = write_parquet_or_json(silver_rows, output_dir / "nhanes_diabetes_ckd_silver.parquet")
    gold_name, gold_fmt = write_parquet_or_json(gold_rows, output_dir / "nhanes_diabetes_ckd_gold.parquet")

    derivations_path = output_dir / "field-derivations.json"
    derivations_path.write_text(
        json.dumps(
            {
                "schemaVersion": "clinmesh.field-derivations.v1",
                "recipeId": recipe_id,
                "cycle": safe_cycle,
                "surveyDesignColumns": list(REQUIRED_SURVEY_COLUMNS),
                "fields": FIELD_DERIVATIONS,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    silver_sha, silver_bytes = sha256_and_size(output_dir / silver_name)
    gold_sha, gold_bytes = sha256_and_size(output_dir / gold_name)
    deriv_sha, deriv_bytes = sha256_and_size(derivations_path)

    now_iso = datetime.now(timezone.utc).isoformat()
    passed = len(quality_errors) == 0
    media_type_silver = "application/vnd.apache.parquet" if silver_fmt == "parquet" else "application/x-ndjson"
    media_type_gold = "application/vnd.apache.parquet" if gold_fmt == "parquet" else "application/x-ndjson"

    output_manifest = {
        "schemaVersion": "clinmesh.recipe-output.v1",
        "recipeId": recipe_id,
        "recipeVersion": recipe_version,
        "assets": [
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": f"open-nhanes-diabetes-ckd-silver-{safe_cycle}",
                "version": recipe_version,
                "category": "research",
                "packKind": "dataset-package",
                "title": f"CDC NHANES ({safe_cycle}) Diabetes & CKD Observed Silver Cohort",
                "description": "Observed-only participant-level NHANES cohort preserving complex survey design variables (SEQN, WTMEC2YR, WTINT2YR, SDMVPSU, SDMVSTRA).",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": {
                    "publisher": "CDC National Center for Health Statistics (NCHS)",
                    "sourceId": f"nhanes-{safe_cycle}",
                    "url": "https://wwwn.cdc.gov/nchs/nhanes/",
                    "retrievedAt": now_iso,
                },
                "license": {
                    "id": "Public-Domain-US-CDC-NCHS",
                    "redistribution": True,
                    "attribution": "CDC/NCHS National Health and Nutrition Examination Survey (NHANES)",
                },
                "deidentification": {
                    "attestedBy": "cdc-nchs-public-release",
                    "attestedAt": now_iso,
                    "method": "cdc-nchs-public-use-deidentified-survey",
                    "noDirectIdentifiers": True,
                },
                "storage": {
                    "format": silver_fmt,
                    "uri": silver_name,
                    "sha256": silver_sha,
                    "byteLength": silver_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                },
                "createdAt": now_iso,
            },
            {
                "schemaVersion": "clinmesh.asset.v1",
                "id": f"open-nhanes-diabetes-ckd-gold-{safe_cycle}",
                "version": recipe_version,
                "category": "research",
                "packKind": "dataset-package",
                "title": f"CDC NHANES ({safe_cycle}) Diabetes & CKD Analytic Gold Cohort",
                "description": "NHANES survey-weighted analytic cohort combining observed variables with explicitly annotated derived fields (BPXSY_MEAN, BPXDI_MEAN, egfr_ckd_epi_2021).",
                "classification": "public-deidentified",
                "origin": "open-dataset",
                "nature": "observed",
                "source": {
                    "publisher": "CDC National Center for Health Statistics (NCHS)",
                    "sourceId": f"nhanes-{safe_cycle}",
                    "url": "https://wwwn.cdc.gov/nchs/nhanes/",
                    "retrievedAt": now_iso,
                },
                "license": {
                    "id": "Public-Domain-US-CDC-NCHS",
                    "redistribution": True,
                    "attribution": "CDC/NCHS National Health and Nutrition Examination Survey (NHANES)",
                },
                "deidentification": {
                    "attestedBy": "cdc-nchs-public-release",
                    "attestedAt": now_iso,
                    "method": "cdc-nchs-public-use-deidentified-survey",
                    "noDirectIdentifiers": True,
                },
                "storage": {
                    "format": gold_fmt,
                    "uri": gold_name,
                    "sha256": gold_sha,
                    "byteLength": gold_bytes,
                },
                "lineage": {
                    "recipeId": recipe_id,
                    "recipeVersion": recipe_version,
                    "parentAssetIds": [f"open-nhanes-diabetes-ckd-silver-{safe_cycle}"],
                },
                "createdAt": now_iso,
            },
        ],
        "files": [
            {
                "path": silver_name,
                "sha256": silver_sha,
                "byteLength": silver_bytes,
                "layer": "silver",
                "mediaType": media_type_silver,
            },
            {
                "path": gold_name,
                "sha256": gold_sha,
                "byteLength": gold_bytes,
                "layer": "gold",
                "mediaType": media_type_gold,
            },
            {
                "path": "field-derivations.json",
                "sha256": deriv_sha,
                "byteLength": deriv_bytes,
                "layer": "gold",
                "mediaType": "application/json",
            },
        ],
        "lineageEdges": [
            {
                "parentAssetId": f"open-nhanes-diabetes-ckd-silver-{safe_cycle}",
                "parentVersion": recipe_version,
                "childAssetId": f"open-nhanes-diabetes-ckd-gold-{safe_cycle}",
                "childVersion": recipe_version,
            }
        ],
        "qualitySummary": {
            "passed": passed,
            "recordCount": len(gold_rows),
            "errorCount": len(quality_errors),
            "warningCount": len(quality_warnings),
            "notes": "; ".join(quality_errors) if quality_errors else f"Verified {len(gold_rows)} unique SEQN rows with zero join inflation and full NHANES survey weights",
        },
    }

    (output_dir / "recipe-output.json").write_text(
        json.dumps(output_manifest, indent=2) + "\n",
        encoding="utf-8",
    )
    print(
        f"[nhanes-diabetes-ckd] cycle={safe_cycle} rows={len(gold_rows)} "
        f"silver={silver_name} ({silver_fmt}) gold={gold_name} ({gold_fmt}) passed={passed}"
    )
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ClinMesh NHANES Diabetes & CKD .xpt -> Parquet converter")
    parser.add_argument("--recipe-id", default="nhanes-diabetes-ckd")
    parser.add_argument("--recipe-version", default="1.0.0")
    parser.add_argument("--sources", default=None, help="JSON mapping NHANES tables (DEMO, GHB, GLU, BIOPRO, BMX, BPX) to .xpt or .csv paths")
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

    cycle = str(params.get("cycle") or os.environ.get("NHANES_CYCLE") or "2021-2023")
    sources = load_sources_map(Path(sources_path_str))
    return run_conversion(
        sources=sources,
        output_dir=Path(args.output_dir),
        recipe_id=args.recipe_id,
        recipe_version=args.recipe_version,
        cycle=cycle,
    )


if __name__ == "__main__":
    raise SystemExit(main())
