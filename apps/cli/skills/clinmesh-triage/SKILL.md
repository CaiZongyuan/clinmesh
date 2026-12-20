---
name: clinmesh-triage
description: ClinMesh triage CLI workflow for reading the triage queue and recording structured acuity, complaint, and vital signs before handing an Encounter to the doctor queue.
---

# ClinMesh Triage

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first.

Take Encounter and Task versions from the current pending queue item. Record one structured triage intent with those exact versions; a conflict means the queue item changed and must be read again. Do not infer vitals or acuity from a diagnosis that has not been established. `triage.record` is classified as `risk: 'high-risk-write'` and `identities: ['human']` in `hisOperationCatalog`: human CLI invocations require `--yes`, direct Agent CLI writes are permitted only under an explicit `evaluation` Capability Grant in `sandbox` without `--yes` (before sending business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`; `assist` Grants reject issuance or allowlisted writes with `403 OPERATION_IDENTITY_NOT_ALLOWED` and ungranted calls with `403 OPERATION_NOT_ALLOWED`, while `evaluation` tokens fail in `live` with `401 AGENT_TOKEN_INVALID`), and the built-in Clinician Assistant parks for explicit clinician confirmation (optional code execution is disabled by default and restricted to read-only `mode: 'query'` operations when enabled by an administrator; drafts, previews, and writes remain model-direct only).

```bash
clinmesh triage queue list --status pending
clinmesh operations schema triage.record
clinmesh triage record --input @triage.json --idempotency-key <key>
```

Success creates structured vital-sign Observations (including optional `weightKg` and `heightCm` when measured) with `Provenance` and moves work to the doctor queue. Confirm the item leaves the pending triage queue, hand the Encounter to an outpatient-doctor `evaluation` Grant in `sandbox` (or human doctor session), and stop. Triage does not diagnose, order treatment, or complete the Encounter.
