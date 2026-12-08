---
name: clinmesh-shared
description: ClinMesh CLI shared routing for authentication, trusted context, operation discovery, structured errors, idempotency, and ambiguous Command recovery. Use before any other clinmesh-* skill or whenever a ClinMesh CLI call fails.
---

# ClinMesh CLI Shared

Use `clinmesh` only against a synthetic ClinMesh environment. Complete one operation at a time through this loop: read trusted context, select the Skill matching `actor.roleCode`, inspect current state and versions, inspect an unfamiliar operation schema, execute once, then branch on the structured result. Completion means the returned state or receipt proves the intended Effect; exit code zero alone is insufficient.

## Identity

Human sessions use an explicit profile. Agent tasks receive `CLINMESH_SERVER_URL`, `CLINMESH_TOKEN`, and task identity from the runner; in Agent context omit `--profile` because the CLI fails closed instead of reading human profiles. `GET /api/auth/context` (`clinmesh context show --profile <profile>`) returns `worldMode` (`sandbox` or `live`); `GET /api/agent/v1/context` (`clinmesh context show`) returns both `worldMode` and grant `purpose` (`assist` default or `evaluation`, matching `grant.purpose`). One Agent Grant represents one Practitioner Role and carries an explicit `purpose` (`assist` default or `evaluation`). A cross-role handoff requires the runner to issue a different Grant, not a role flag. In `hisOperationCatalog`, all `mode: 'query'`, `mode: 'preview'`, and `mode: 'propose'` operations plus the sole registered recovery exception `encounter.clinical-document.sign.cancel` allow `['agent', 'human']`, whereas all other `mode: 'command'` and `mode: 'draft'` write operations are restricted to `identities: ['human']`. A `mode: 'propose'` operation only creates a pending item awaiting human review without altering any active business state (`risk: 'write'`, `identities` includes `agent`, identical across `sandbox` and `live`, executed through `CommandExecutor` with required `--idempotency-key` and receipt/audit); allowlisted `assist` Agent Grants can invoke `mode: 'propose'` in both `sandbox` and `live` without `--yes`, while human review/approval remains governed by its own operation (`high-risk-write` when affecting clinical decisions). Before sending any HIS business HTTP request, the CLI reads trusted context (`worldMode`, plus `purpose` and `grant.operationIds` for Agent tokens) and locally enforces the exact first three steps of the server gateway in fixed order (one shared rule set across `sandbox` and `live`), rejecting with exit code `3` (`type: 'authorization'`, `outcome: 'definitely_not_sent'`) and zero business HTTP requests: **1. world** (`operation.worlds` omits `worldMode` -> `OPERATION_WORLD_NOT_ALLOWED`) -> **2. Grant allowlist** (Agent mode only: `operation.id` absent from `grant.operationIds` -> `OPERATION_NOT_ALLOWED`) -> **3. identity / `sandbox` `evaluation` Grant** (`operation.identities` omits the CLI identity — allowing `agent` on `human`-only operations only when `purpose === 'evaluation'` and `worldMode === 'sandbox'`, and rejecting any `evaluation` Grant in `live` -> `OPERATION_IDENTITY_NOT_ALLOWED`). Consequently, direct Agent CLI writes are permitted only with an explicit `evaluation` Grant in the `sandbox` world: `sandbox`-only operations in `live` reject with `OPERATION_WORLD_NOT_ALLOWED` (locally at exit code `3`, or `403` at the server gateway), ungranted operations reject with `OPERATION_NOT_ALLOWED` (locally at exit code `3`, or `403` at the server gateway), `assist` Grants reject issuance or allowlisted writes with `OPERATION_IDENTITY_NOT_ALLOWED` (locally at exit code `3`, or `403` at the server gateway), and `evaluation` Grants are invalidated in `live` (`401 AGENT_TOKEN_INVALID`). The server gateway reads `workspace.world_mode` and enforces catalog requests in the matching four-step order: world (`OPERATION_WORLD_NOT_ALLOWED`) -> Grant allowlist (`OPERATION_NOT_ALLOWED`) -> identity / `sandbox` `evaluation` Grant (`OPERATION_IDENTITY_NOT_ALLOWED`) -> Practitioner Role (`ROLE_NOT_ALLOWED`).

```bash
clinmesh auth login --profile <profile> --server-url <url> --email <email> --password-stdin
clinmesh auth status --profile <profile>
clinmesh auth role use --profile <profile> --practitioner-role-id <role-id>
clinmesh context show
clinmesh workspace clock get
```

Use local discovery before an unfamiliar call. `operations schema` owns flags, nested input, expected versions, risk and output; Skills do not cache those fields.

```bash
clinmesh operations list
clinmesh operations schema reference.diagnoses.search
```

## Writes

- Read the current resource and draft versions first.
- Give each business intent one idempotency key and reuse that key only for an identical retry.
- Supply nested clinical input through `--input @<workspace-file>` or `--input -`.
- On `validation`, correct the named input before another call. On `MODULE_DISABLED` (HTTP `503`, exit code `3`, `type: 'authorization'`, `outcome: 'definitely_not_sent'`), stop immediately — the owning server module is disabled in the current runtime assembly, so do not request a new Grant, switch credentials, or poll `command receipt get`; report the unavailable module capability to the operator or inspect the active runtime assembly. On other `authentication` or `authorization` errors (`OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, `OPERATION_IDENTITY_NOT_ALLOWED`, `ROLE_NOT_ALLOWED`, `AGENT_TOKEN_INVALID`), stop and request a valid Grant or human context.
- On `conflict`, read current state and form a new intent; keep stale input as evidence but do not replay it.
- On `ambiguous_outcome`, query `command receipt get` with the original operation ID and idempotency key. A completed receipt is success; a missing or executing receipt is a stop condition for immediate resubmission.
- Preserve `error.correlationId` when present. It identifies the Server response and its runtime log; it is neither an idempotency key nor proof that a write completed.
- `hisOperationCatalog` (`risk: 'high-risk-write'`) is the sole `Clinical Risk Tier` source of truth. Human high-risk CLI commands require `--yes`; `mode: 'propose'` operations (`risk: 'write'`, `identities: ['agent', 'human']`, both `sandbox` and `live`) require `--idempotency-key` (never `--yes`) and are callable by allowlisted `assist` Agent Grants; direct Agent CLI writes (`mode: 'command'` / `mode: 'draft'`, except `encounter.clinical-document.sign.cancel`) require a server-bound `evaluation` Capability Grant in `sandbox` and do not add `--yes` (before sending business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`; `assist` Grants reject issuance/allowlisted writes with `OPERATION_IDENTITY_NOT_ALLOWED` and ungranted calls with `OPERATION_NOT_ALLOWED`; in `live`, `sandbox`-only operations reject with `OPERATION_WORLD_NOT_ALLOWED` and `evaluation` tokens fail with `401 AGENT_TOKEN_INVALID`); built-in Clinician Assistant calls park for 1-click clinician approval, and optional code execution (`codemode`) is disabled by default and restricted strictly to read-only `mode: 'query'` operations when enabled by an administrator (drafts, previews, proposals (`mode: 'propose'`), commands, and non-catalog write tools remain model-direct only).

```bash
clinmesh command receipt get --operation-id <operation-id> --idempotency-key <key>
```

The CLI has no raw URL, method/body, SQL, FHIR write, Bundle write, or Case Truth command.
