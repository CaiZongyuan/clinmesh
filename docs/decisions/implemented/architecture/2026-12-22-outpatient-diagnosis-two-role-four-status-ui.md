# Agent Note: Outpatient Diagnosis Two-Role & Four-Status Independent UI over Single-Track Changesets

Status: implemented

## Problem

Outpatient diagnoses persist FHIR R5 `role` (`primary | secondary`) and `verificationStatus` (`unconfirmed | provisional | confirmed | refuted`) independently, yet `main`'s diagnosis UI coupled them into three synthetic categories (`主诊断 / 次诊断 / 鉴别`) and hid `unconfirmed` behind `初步`, preventing clinicians from marking suspected secondary diagnoses directly as `疑似/待查` or switching roles without overwriting verification status.

## Decision

1. Align all outpatient diagnosis UI surfaces (`diagnosis-role.ts`, `diagnosis-status-label.ts`, `diagnosis-role-control.tsx`, `sign-facts.ts`, `catalog-picker-dialogs.tsx`, `diagnosis-page.tsx`, and A4 paper impression diagnoses) with the `1030` model: two roles (`主诊断 / 次诊断`) and four independent statuses (`疑似/待查` / `初步诊断` / `确诊` / `已排除`), enforcing only that a `refuted` diagnosis cannot be `primary`. Keep `鉴别` strictly as an AI analysis heading in the right-rail advice card.
2. Preserve `main`'s `clinical-proposal` single-track changesets, `evidence` references, and sign-bar preview; add one-click non-refuted secondary-to-primary promotion via `DiagnosisRoleControl` in both pending and confirmed tables.
3. Promote the first non-refuted `secondary` diagnosis `list-add` adoption to `primary` inside `applyAgentDraftEntryToPayload` when `ClinicalProposalService` confirms neither the draft nor signed baseline has a primary diagnosis, keeping disease-pack `unconfirmed` status atomic across web, HTTP, and CLI.

## Alternatives considered

- **Coupled 3-category UI (`主诊断 / 次诊断 / 鉴别`)**: Rejected; hides `unconfirmed` and couples role changes to status overwrites.
- **Two-step frontend adopt + edit for first pack diagnosis**: Rejected; risks partial state and duplicates state-machine logic outside `ClinicalProposalService`.

## Consequences

- Clinicians freely combine `主诊断 / 次诊断` with all four FHIR R5 verification statuses while server order/completion gates still require a `confirmed` primary diagnosis.
- `diagnosis-status-label.ts` remains dependency-free to preserve the `/consultation` `@staff-entry-budget` code-split boundary.
