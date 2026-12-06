# PhysioNet MIMIC-IV Demo v2.2 Ingestion Recipe (`mimic-iv-demo-v2.2`)

Converts PhysioNet MIMIC-IV Clinical Database Demo v2.2 multi-table CSV / CSV.GZ files (`patients`, `admissions`, `diagnoses_icd`, `labevents`, `d_labitems`, `prescriptions`) into Zone 2 Bronze/Silver/Gold assets ready for ClinMesh Data Catalog registration.

## Data Authenticity & Compliance Guarantees

1. **Zero Zone 1 raw data**: Never commit downloaded MIMIC-IV files into Git (`data/`). Keep downloads strictly inside local Zone 2 (`.data/raw/mimic-iv-demo/`).
2. **Observed-only & NULL-preserving**:
   - Every emitted asset carries `classification: "public-deidentified"`, `origin: "open-dataset"`, `nature: "observed"`, and explicit PhysioNet `DeidentificationAttestation` (`noDirectIdentifiers: true`).
   - All Silver columns and Gold timeline events preserve exact observed values and `NULL`s with `Field Derivation = "observed"` — zero imputed labs or fabricated clinical variables.
   - `d_labitems` join enforces strict unique `itemid` lookup with zero row inflation on `labevents`.
3. **Medallion Outputs**:
   - **Bronze**: `bronze/mimic_iv_demo_bronze_manifest.json` (input SHA-256 digests, byte lengths, raw column headers, row counts).
   - **Silver**: `silver/mimic_{patients,admissions,diagnoses_icd,labevents,prescriptions}.parquet` (ZSTD Parquet via `pyarrow`; falls back cleanly to `.ndjson` only if run outside `uv` without Parquet libraries) + `silver/field-derivations.json`.
   - **Gold**: `gold/mimic_patient_records.ndjson` (`clinmesh.patient-record.v1`-compatible longitudinal patient archives).

## Usage

### 1. Prepare Zone 2 `sources.json`

```json
{
  "hosp_dir": ".data/raw/mimic-iv-demo-2.2/hosp"
}
```

Or map individual `.csv` / `.csv.gz` paths explicitly:

```json
{
  "patients": ".data/raw/mimic-iv-demo-2.2/hosp/patients.csv.gz",
  "admissions": ".data/raw/mimic-iv-demo-2.2/hosp/admissions.csv.gz",
  "diagnoses_icd": ".data/raw/mimic-iv-demo-2.2/hosp/diagnoses_icd.csv.gz",
  "labevents": ".data/raw/mimic-iv-demo-2.2/hosp/labevents.csv.gz",
  "d_labitems": ".data/raw/mimic-iv-demo-2.2/hosp/d_labitems.csv.gz",
  "prescriptions": ".data/raw/mimic-iv-demo-2.2/hosp/prescriptions.csv.gz"
}
```

### 2. Run with `uv`

```sh
uv run --locked --project data/recipes/mimic-iv-demo-v2.2 \
  python data/recipes/mimic-iv-demo-v2.2/convert_mimic_demo.py \
  --sources .data/raw/mimic-iv-demo-2.2/sources.json \
  --output-dir .data/tmp/mimic-iv-demo-out
```
