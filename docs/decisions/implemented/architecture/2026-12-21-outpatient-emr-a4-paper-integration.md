# Agent Note: Outpatient EMR A4 Paper Integration over Clinical-Proposal Single Track

Status: implemented

## Problem

Upgrading outpatient medical record views to an official A4 paper layout on top of `main`'s `clinical-proposal` single-track model (`RecordSuggestionRow`, `SourceWindow`, debounced writes, 409 conflict recovery) created four structural constraints:

1. `features/outpatient` depends on `features/clinical-proposal`, so `clinical-proposal` cannot import `outpatient` to share A4 paper chrome or vitals deduplication.
2. Live `<Input>` / `<Textarea>` nodes must stay mounted across async proposals to preserve cursor and selection, while `@media print` must output full multiline values without scrollbars or unadopted suggestion controls.
3. `createWorkingClinicalDocument` prefills triage vitals in `physicalExamination`, while the A4 sheet renders a structured `T / P / R / BP / SpO₂` strip.
4. E2E contracts expect CSS `zoom` on the printable `<article>` (reset to `1` in print) and 2-column fallback for narrow metadata grids without scaling layout geometry under `--clinmesh-font-scale`.

## Decision

1. Hoist neutral A4 chrome and vitals deduplication (`PaperSheetShell`, `PaperVitalsStrip`, `PaperImpressionDiagnosisSection`, `hasLeadingVitalsText`, `resolvePaperPhysicalExamDisplay`) into `apps/web/src/shell/clinical-document-paper-chrome.tsx` with semantic-token stylesheets `clinical-document-paper.css` and `clinical-document-print.css`, preserving unidirectional feature imports.
2. Project print output via semantic attributes (`data-print-record`, `data-print-value`, `data-record-suggestion-strip`, `data-record-suggestion-actions`, `data-physical-exam-measurement-drafts`) so inputs stay mounted while `@media print` isolates the target `<article>` and prints full text via `.cm-emr-island[data-print-value]::after`.
3. Keep `createWorkingClinicalDocument` unchanged and deduplicate matching leading triage vitals at display time; hide the strip when the doctor edits vitals to different values.
4. Scope 2-column metadata fallback to container queries (`@container emr-stage (max-width: 720px)`, `emr-paper (max-width: 560px)`) and `< 768px` screens, lock `3×3` / `2×2` print grids, and scale only `font-size` with `--clinmesh-font-scale`.

## Alternatives considered

- **Re-introducing preview-branch `ambient-provenance` / side-rail auto-adopt**: Rejected; regresses single-track safety gates and cursor preservation.
- **Duplicating A4 markup in `clinical-proposal` and `outpatient`**: Rejected; causes vitals regex and section-order drift.
- **Adding an "Insert Diagnosis" dialog**: Rejected per UI subtraction; read-only 「印象诊断」 already syncs from diagnosis state and open drafts.
- **Using `transform: scale()` instead of `zoom`**: Rejected; breaks scroll flow and existing `zoom` E2E assertions.

## Consequences

- Edit, preview, signed read-only, history expansion, `ClinicalSignPaperSheet`, and `DoctorCompletedCaseLibrary` share one A4 chrome, vitals deduplication, and `[data-print-record]` print pipeline with cycle-free boundaries.
- Uncontrolled revision inputs in `ClinicalDocumentForm` must maintain `data-print-value` on change for complete print projection.
