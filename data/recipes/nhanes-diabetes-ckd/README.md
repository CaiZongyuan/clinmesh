# NHANES Diabetes & CKD Ingestion Recipe (`nhanes-diabetes-ckd`)

Converts public CDC National Health and Nutrition Examination Survey (NHANES) SAS Transport (`.xpt`) files (or `.csv` test fixtures) into survey-weighted Silver and Gold Parquet datasets ready for ClinMesh Data Catalog publication.

## Preserved Columns & Survey Design Integrity

Every emitted Silver and Gold table enforces:

1. **Zero join row inflation**: `SEQN` uniqueness is validated on `DEMO` and every joined component (`GHB`, `GLU`, `BIOPRO`, `BMX`, `BPX`) before left-joining; `len(output) == len(DEMO)` is hard-asserted.
2. **Complex survey design preservation**: `SEQN`, `WTMEC2YR`, `WTINT2YR`, `SDMVPSU`, `SDMVSTRA` are always retained and verified non-null for PSU/stratum.
3. **Explicit `Field Derivation`**:
   - `observed`: `SEQN`, `WTMEC2YR`, `WTINT2YR`, `SDMVPSU`, `SDMVSTRA`, `RIDAGEYR`, `RIAGENDR`, `RIDRETH3`, `INDFMPIR`, `LBXGH` (HbA1c), `LBXGLU` (fasting glucose), `LBXSCR` (serum creatinine), `BMXBMI`, `BPXSY1`, `BPXDI1`.
   - `derived` (Gold layer only): `BPXSY_MEAN`, `BPXDI_MEAN`, `egfr_ckd_epi_2021` (2021 race-free CKD-EPI equation).

## Usage

### 1. Prepare a Zone 2 `sources.json` (never commit `.xpt` files into Git Zone 1)

```json
{
  "DEMO": ".data/raw/nhanes/DEMO_L.xpt",
  "GHB": ".data/raw/nhanes/GHB_L.xpt",
  "GLU": ".data/raw/nhanes/GLU_L.xpt",
  "BIOPRO": ".data/raw/nhanes/BIOPRO_L.xpt",
  "BMX": ".data/raw/nhanes/BMX_L.xpt",
  "BPX": ".data/raw/nhanes/BPXO_L.xpt"
}
```

### 2. Run directly with `uv`

```sh
uv run --project data/recipes/nhanes-diabetes-ckd \
  python data/recipes/nhanes-diabetes-ckd/convert_nhanes.py \
  --sources .data/raw/nhanes/sources.json \
  --output-dir .data/tmp/nhanes-out
```

### 3. Submit via ClinMesh Compute Runtime CLI

```sh
clinmesh compute submit --input @nhanes-job.json
clinmesh compute status <jobId>
clinmesh compute publish <jobId>
```
