# PMC-Patients Curated Case Source Recipe (`pmc-patients-subset`)

Curates open-access PMC-Patients clinical case report summaries across **Cardiology**, **Endocrinology**, and **Nephrology** into read-only `Case Source` JSON bundles and a normalized Silver Parquet index for ClinMesh Virtual Patient authoring and Data Catalog publication.

## Data Authenticity & Compliance Guarantees

1. **Zero Zone 1 raw data**: Never commit downloaded PMC-Patients corpora into Git (`data/`). Place downloaded `.json` / `.jsonl` / `.csv` files under local Zone 2 (`.data/raw/pmc-patients/`).
2. **Observed narrative preservation without fabrication**:
   - Emitted assets carry `origin: "open-dataset"`, `nature: "observed"`, `classification: "public-deidentified"`, and `readonlyExternalHistory: true`.
   - Extracts demographics (`ageYears`, `sex`), verbatim `chiefClinicalNarrative`, `specialtyTags`, and `PMID` / `PMC` provenance strictly from the source record — **never fabricates laboratory values or missing measurements**.
3. **Medallion Outputs**:
   - **Bronze**: `bronze/pmc_patients_bronze_manifest.json` (source SHA-256, scanned count, specialty hit counts).
   - **Silver**: `silver/pmc_patients_curated_index.parquet` (ZSTD Parquet index via `pyarrow`, with explicit `.ndjson` fallback only when Parquet libraries are unavailable).
   - **Gold**: `gold/pmc_patients_case_sources.json` (read-only Case Source JSON bundle) + `gold/cases/<caseSourceId>.json` individual read-only Case Source files.

## Usage

### 1. Prepare Zone 2 `sources.json`

```json
{
  "pmc_patients": ".data/raw/pmc-patients/PMC-patients.json"
}
```

### 2. Run with `uv`

```sh
uv run --locked --project data/recipes/pmc-patients-subset \
  python data/recipes/pmc-patients-subset/convert_pmc_patients.py \
  --sources .data/raw/pmc-patients/sources.json \
  --output-dir .data/tmp/pmc-patients-out
```
