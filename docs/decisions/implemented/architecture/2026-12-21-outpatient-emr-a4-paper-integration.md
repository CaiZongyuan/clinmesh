# Agent Note: Outpatient EMR A4 Paper Integration over Clinical-Proposal Single Track

Status: implemented

## Problem

Outpatient medical record editing on `main` uses the `clinical-proposal` single-track draft/signing model with inline `RecordSuggestionRow` review, `SourceWindow` cursor/selection restoration, 250ms debounced writes, 409 conflict recovery, and report-revision gates. Upgrading the presentation layer to an official A4 hospital medical record layout across edit, clean preview, signed read-only, history expansion, pre-sign review (`ClinicalSignPaperSheet`), and completed cases (`DoctorCompletedCaseLibrary`) introduced four recurring architectural trade-offs:

1. **Cross-feature reuse without cycles**: `features/outpatient` imports `features/clinical-proposal`, so `clinical-proposal` cannot import `outpatient` to share A4 paper chrome or physical-exam vitals deduplication.
2. **Stable input nodes vs. clean A4 printing**: `RecordSuggestionRow` relies on keeping the live `<Input>` / `<Textarea>` DOM node mounted across async proposals so cursor and selection survive; meanwhile `@media print` must output full multiline record text cleanly without form scrollbars, filling-island tints, or unadopted suggestion strips.
3. **Vitals strip deduplication**: `createWorkingClinicalDocument` still prefills triage vitals (`分诊生命体征：T ...`) in `physicalExamination` for legacy and ambient-scribe compatibility, yet the A4 sheet displays a structured `T / P / R / BP / SpO₂` strip.
4. **Zoom and responsive container rules**: Existing E2E contracts expect CSS `zoom` on the printable `<article>` (reset to `1` in `@media print`) and 2-column fallback for the `3×3` metadata grid in narrow containers (`<= 720px`) across both in-progress and completed case views.

## Decision

1. **Hoist neutral A4 paper chrome and vitals deduplication to `apps/web/src/shell/clinical-document-paper-chrome.tsx`** (paired with semantic-token stylesheets `apps/web/src/shell/clinical-document-paper.css` and `apps/web/src/shell/clinical-document-print.css`). Both `features/outpatient` and `features/clinical-proposal` import `PaperSheetShell`, `PaperVitalsStrip`, `PaperImpressionDiagnosisSection`, `hasLeadingVitalsText`, and `resolvePaperPhysicalExamDisplay` from `shell/`, preserving unidirectional feature dependencies.
2. **Use semantic DOM attributes (`data-record-suggestion-strip`, `data-record-suggestion-actions`, `data-physical-exam-measurement-drafts`, `data-print-record`, `data-print-value`) for print projection** rather than `data-testid` selectors or swapping mounted inputs. During `@media print`, `[data-print-record]` isolates the target `<article>`, hides unadopted suggestion controls, and renders `.cm-emr-island[data-print-value]::after` so edited multiline values print completely without clipping.
3. **Keep `createWorkingClinicalDocument` unchanged and deduplicate at display time** via `resolvePaperPhysicalExamDisplay`: suppress the duplicate triage vitals strip when the doctor edits vitals to different values, strip only matching leading triage vitals in read-only/sign views so the formatted strip is shown once, and keep live value checks in editable forms.
4. **Scope 2-column fallback to `.cm-emr-stage` (`@container emr-stage (max-width: 720px)`), standalone dialog paper (`@container emr-paper (max-width: 560px)`), and narrow screens (`@media screen and (max-width: 767px)`)**, while locking `3×3` metadata and `2×2` signature grids in `@media print` and restricting `--clinmesh-font-scale` strictly to typography tokens (`font-size`) rather than layout geometry.

## Alternatives considered

- **Re-introducing preview-branch `ambient-provenance` / `doctor-recommendations` or replacing `RecordSuggestionRow` with side-rail auto-adopt**: Rejected because it would regress `main`'s single-track `clinical-proposal` safety gates, character-level diffs, and cursor preservation.
- **Duplicating A4 header/meta/vitals markup independently in `clinical-proposal` and `outpatient`**: Rejected after review because inline vitals regexes and section ordering diverged between `ClinicalSignBar` and `ClinicalDocumentPaperContentBody`.
- **Adding an "Insert Diagnosis" dialog on the record sheet**: Rejected per UI subtraction; the record sheet renders a read-only Western Medicine 「印象诊断」 section synchronized from `detail.diagnosis` and open `diagnosis-set` drafts, avoiding duplicate entry points with the Diagnosis tab.
- **Using CSS `transform: scale()` instead of `zoom`**: Rejected because `transform` does not update layout box flow for scrolling and breaks existing `getComputedStyle(article).zoom` E2E assertions.

## Consequences

- All six outpatient record surfaces (edit mode, clean preview, signed read-only, signed history expansion, `ClinicalSignPaperSheet`, and `DoctorCompletedCaseLibrary`) share one A4 chrome implementation, one vitals deduplication algorithm, and one `[data-print-record]` print pipeline.
- Package boundary checks stay cycle-free (`features/outpatient` and `features/clinical-proposal` both depend downward on `shell/`).
- Because `clinical-document-paper.css` scales only `font-size` via `--clinmesh-font-scale`, accessibility font scaling preserves fixed control geometry as required by `docs/DESIGN.md`.
- Print projection for uncontrolled revision inputs in `ClinicalDocumentForm` updates `data-print-value` on change; if new uncontrolled fields are added to A4 forms in the future, they must maintain `data-print-value` or use controlled state.
