---
name: clinmesh-pharmacy
description: ClinMesh pharmacist CLI workflow for reading the pharmacy queue, reviewing signed and paid prescriptions, selecting versioned inventory lots, and recording Dispense facts.
---

# ClinMesh Pharmacy

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first.

Review and dispense are separate high-risk Commands (`mode: 'command'`, `risk: 'high-risk-write'`, `identities: ['human']`): human CLI invocations require `--yes`, while direct Agent CLI writes are permitted only under an explicit `evaluation` Capability Grant in `sandbox` without `--yes` (before sending business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`; `assist` Grants reject issuance or allowlisted writes with `403 OPERATION_IDENTITY_NOT_ALLOWED` and ungranted calls with `403 OPERATION_NOT_ALLOWED`, while `evaluation` tokens fail in `live` with `401 AGENT_TOKEN_INVALID`); `pharmacy.queue.list` remains `['agent', 'human']`. Read current Prescription, Encounter, MedicationRequest and Inventory Lot versions from `pharmacy queue list` before each action, verifying each medication's `doseText`, controlled `routeCode`, `frequencyCode`, `remainingQuantity` and `allergyWarnings`. Review only signed and paid prescriptions; dispense only an approved prescription with explicit lot selections and sufficient current quantity.

```bash
clinmesh pharmacy queue list --status pending
clinmesh prescription review --input @review.json --idempotency-key <key>
clinmesh prescription dispense --input @dispense.json --idempotency-key <key>
```

Dispense records the selected lots and quantities. It does not rewrite the original prescription or imply Administration. Re-read the pharmacy queue after a partial dispense and use new versions for the next intent. Completing all lines may complete the Scenario Run but does not complete the Encounter.
