---
name: clinmesh-billing
description: ClinMesh cashier CLI workflow for reading bills, reviewing synthetic patient insurance benefits, collecting combined or partial payments, correcting fees, refunding original transactions, and recovering unknown payment or refund attempts.
---

# ClinMesh Billing

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first. Built-in local cashier billing and payment states exist only in `full-hospital` deployments with the `billing` module enabled and `paymentGatePolicy: 'required'` (independent of world mode). Under `external` or `waived` policies—and in all `specialist-lite` deployments—investigations and prescriptions carry no built-in local payment state and skip local cashier collection. Billing reads (`mode: 'query'`) and payment/refund/insurance previews (`mode: 'preview'`) retain `identities: ['agent', 'human']`, whereas all billing `mode: 'command'` writes (`payment.{confirm,recover}`, `payment.multi-charge.{confirm,recover}`, `billing.charge.adjust`, `refund.{confirm,recover}`, `insurance.{confirm,cancel}`) have `identities: ['human']`: human high-risk CLI commands require `--yes`, while direct Agent CLI writes are permitted only under an explicit `evaluation` Capability Grant in `sandbox` without `--yes` (before sending business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`; `assist` Grants reject issuance or allowlisted writes with `403 OPERATION_IDENTITY_NOT_ALLOWED` and ungranted calls with `403 OPERATION_NOT_ALLOWED`, while `evaluation` tokens fail in `live` with `401 AGENT_TOKEN_INVALID`).

Read the queue, then the selected case's unified bill. The bill includes registration, laboratory, imaging, pathology, functional examination and medication charges, their paid and remaining amounts, and payment attempts with their current versions. Registration charges remain unpaid and read-only in this workflow. For an independent investigation, review its original `requestId`, `sourceReference`, frozen `price` and `chargeItemId`; two charges in the same case and category remain separate payment targets. Hospital outpatient prescriptions (including multiple auto-split or follow-up prescriptions in the same Encounter) each create an independent medication `ChargeItem` (`sourceReference: Prescription/<id>`) that becomes collectable and eligible for outpatient insurance immediately upon signing without waiting for Encounter completion, whereas external reference prescriptions create no hospital charges.

`billing.case.get` returns complete bill balances and one page of `payments`, newest first by creation time and payment ID. Use `paymentsPagination` (`page`, `pageSize`, `total`) to request further pages; the default page size is 20 and the hard maximum is 100. A missing attempt on one page does not mean it never existed. Find the original unknown attempt before recovery; never replace it with a new collection. The Surface bill read accepts `page` and displays that history page for human review.

Payment uses preview then confirm, binding the exact `chargeItemId` and its current version; `caseId` and `category` only filter. Optional `tenders` combine `cash`, `bank-card` and `mobile` amounts in positive integer fen; omitted tenders use the default full remaining amount. Keep the preview ID, commit token, ChargeItem version and each command's idempotency key together. Confirm freezes the previewed tenders. A successful partial payment leaves a balance; only a fully paid charge with definite funds, including valid insurance allocations, releases its original investigation once. An accepted request keeps that release snapshot through later financial changes. A cancelled request cannot be collected or released.

For multiple existing charges, `payment.multi-charge.preview` reviews 2–20 distinct original charges belonging to the same patient and encounter. Copy every `chargeItemId` and `chargeVersion` from the complete bill; laboratory, imaging, pathology, functional examination and medication may be selected together when already collectable. Each frozen row shows net `amountFen`, `paidFen`, `insuranceFen`, `remainingFen` and `collectionAmountFen`; the collection total equals all selected remaining balances. Omitted tenders default to cash; explicit tenders must match that full total. A missing, stale, cancelled, paid or unresolved-funds item rejects the entire preview. Refresh and review all selected rows before creating a new intent.

The preview creates no collection or clinical release. Review it, then use `payment.multi-charge.confirm` with its required `commitToken` and every frozen charge version to create one collection with the full `allocations`, not one payment per charge. Operation discovery declares `previewToken: "required"`; never confirm without the reviewed original token. Its preview ID and token cannot be consumed by single-charge `payment.confirm`. Preserve the single-charge flow for partial payments. Any change to selected charges, balances, insurance coverage, tenders or versions requires a fresh preview and human review; `WORKFLOW_CONFLICT` rejects the entire collection.

Multi-charge history has `kind: "multi-charge"`, an original whole-payment `amountFen` and complete `allocations`; there is no top-level `chargeItemId`. Pagination counts whole collections and never splits an allocation list. A recorded ambiguous collection blocks all its original charges. Use `payment.multi-charge.recover` with the original `paymentId`, `expectedPaymentVersion` and all current original ChargeItem versions. Recovery appends the original resolution and creates no new collection, allocation or clinical request. An ambiguous-pending result stays blocked. Do not use single-charge recovery for multi-charge money.

Before sending preview, confirm or recovery, persist the complete actor/patient/encounter binding, exact input and original idempotency key. After response loss query the original Command receipt first; only a missing receipt permits exact replay with the same key and payload. An existing ambiguous receipt requires original transaction recovery. Draft loss or logout must not erase a submitted money intent.

```bash
clinmesh operations schema payment.multi-charge.preview
clinmesh payment preview-multi-charge --input @payment-multi-charge-preview.json --idempotency-key <key>
clinmesh command receipt get --operation-id payment.multi-charge.preview --idempotency-key <key>
clinmesh payment confirm-multi-charge --input @payment-multi-charge-confirm.json --idempotency-key <confirm-key>
clinmesh command receipt get --operation-id payment.multi-charge.confirm --idempotency-key <confirm-key>
clinmesh payment recover-multi-charge --input @payment-multi-charge-recover.json --idempotency-key <recovery-key>
clinmesh command receipt get --operation-id payment.multi-charge.recover --idempotency-key <recovery-key>
```

```json
{"caseId":"<case-id>","charges":[{"chargeItemId":"<laboratory-charge-id>","chargeVersion":1},{"chargeItemId":"<imaging-charge-id>","chargeVersion":2}],"simulatorRule":"success"}
```

```json
{"previewId":"<preview-id>","commitToken":"<commit-token-from-preview>","charges":[{"chargeItemId":"<laboratory-charge-id>","chargeVersion":1},{"chargeItemId":"<imaging-charge-id>","chargeVersion":2}]}
```

```json
{"paymentId":"<payment-id>","expectedPaymentVersion":1,"charges":[{"chargeItemId":"<laboratory-charge-id>","chargeVersion":2},{"chargeItemId":"<imaging-charge-id>","chargeVersion":3}]}
```

```bash
clinmesh billing queue list --category laboratory --status pending
clinmesh billing queue list --category imaging --status pending
clinmesh billing queue list --category pathology --status pending
clinmesh billing queue list --category medication --status pending
clinmesh billing case get --case-id <case-id> --page 1 --page-size 20
clinmesh billing case get --case-id <case-id> --page 2 --page-size 20
clinmesh operations schema payment.preview
clinmesh payment preview --input @payment-preview.json --idempotency-key <key>
clinmesh payment confirm --input @payment-confirm.json --idempotency-key <key>
clinmesh command receipt get --operation-id payment.confirm --idempotency-key <key>
```

Use these synthetic input shapes for `payment-preview.json` and `payment-confirm.json`, replacing identifiers, versions, amounts and tokens with the reviewed bill and preview. The two tender amounts below are one partial collection, not a replacement price.

```json
{"caseId":"<case-id>","category":"imaging","chargeItemId":"<charge-item-id>","chargeVersion":1,"simulatorRule":"success","tenders":[{"method":"cash","amountFen":300},{"method":"mobile","amountFen":500}]}
```

```json
{"previewId":"<preview-id>","chargeItemId":"<charge-item-id>","chargeVersion":1,"commitToken":"<commit-token-from-preview>"}
```

If the response is lost or the CLI reports `ambiguous_outcome`, read the original Command receipt with the original operation ID and key first. A completed confirm receipt can itself report a recorded ambiguous payment: that receipt proves the payment attempt exists, not that the channel collected funds.

For a recorded ambiguous payment, read the latest bill and recover that existing `paymentId`, binding its `expectedPaymentVersion` and current ChargeItem version. Recovery queries the channel without collecting again. Simulator `ambiguous` resolves to success, `ambiguous-decline` resolves to declined, and `ambiguous-pending` remains ambiguous. Pending stays blocked for new payment; a definite decline permits a fresh preview. When a recovery response is lost, inspect its receipt with the recovery key before another query.

```bash
clinmesh billing queue list --category laboratory --status ambiguous
clinmesh billing case get --case-id <case-id>
clinmesh operations schema payment.recover
clinmesh payment recover --input @payment-recover.json --idempotency-key <recovery-key>
clinmesh command receipt get --operation-id payment.recover --idempotency-key <recovery-key>
```

`payment-recover.json` binds the recorded original attempt, never a substitute collection:

```json
{"paymentId":"<payment-id>","chargeItemId":"<charge-item-id>","chargeVersion":2,"expectedPaymentVersion":1}
```

## Fee corrections and original-payment refunds

Read `billing.refunds.get` before correcting fees or refunding. Each successful source reports its `version`, `refundedFen`, `reservedFen` and `refundableFen`. The current bill subtracts recorded fee corrections from receivables and successful refunds from collections; original charges, payment attempts and clinical execution remain in their original history.

`billing.charge.adjust` records a positive integer fen reduction with the original ChargeItem version and a specific financial-error reason. It creates refund allowance but sends no money. Refund only an original successful payment, bounded by both its remaining funds and the unconsumed correction allowance across every original payment for that charge. Refunds consume the original frozen tender order and remaining amount per method; do not choose a new refund method. Unknown refunds reserve these amounts; definite decline releases the reservation.

For multi-charge originals, `billing.refunds.get` groups one whole source with its complete allocation list. Select an explicit original allocation and use `refund.allocation.preview`: the amount cannot exceed the remaining whole source, that source's remaining original allocation, or the charge's unused cumulative correction allowance across all sources. Successful and ambiguous refunds consume or reserve all three. An unknown refund blocks further refunds from that source until recovered. Whole-source totals are counted once. Original tenders remain whole-payment facts. `refund.confirm` follows the frozen allocation; `refund.recover` follows the immutable original `basisId`, never the first allocation. Legacy `refund.preview` only accepts a single-allocation source.

```bash
clinmesh refund preview-allocation --input @refund-allocation-preview.json --idempotency-key <allocation-preview-key>
clinmesh command receipt get --operation-id refund.allocation.preview --idempotency-key <allocation-preview-key>
```

```json
{"paymentId":"<payment-id>","chargeItemId":"<original-charge-id>","chargeVersion":3,"amountFen":500,"expectedSourceVersion":1,"simulatorRule":"success"}
```

For a new independent investigation before its first release, ask the responsible doctor to cancel the original request instead of reducing its release threshold with an ordinary correction. Cancellation appends the full fee reduction and preserves the original charge; it does not refund money. Refresh the refund read model and return only the actual original successful collections, even when the original charge was only partly paid. Resolve unknown funds first and cancel active insurance through its original settlement before clinical cancellation. Pending cancellation refunds keep the Scenario Run active through Encounter completion or dispensing until the original refund responsibility is settled. Follow the [investigation billing and cancellation contract](../../../../docs/architecture/clinical-workflows.md#门诊独立检查的应收与执行门禁) for allowed states.

Cancel the charge's active insurance settlement before reducing its fee. Benefits, collections and clinical release use the fee after recorded reductions. Resolve the original unknown collection or refund before changing benefits, collecting again or correcting that charge; keep using the original recovery command while its result remains unknown.

```bash
clinmesh billing refunds get --case-id <case-id>
clinmesh billing charge adjust --input @charge-adjustment.json --idempotency-key <adjustment-key>
clinmesh refund preview --input @refund-preview.json --idempotency-key <refund-preview-key>
clinmesh refund confirm --input @refund-confirm.json --idempotency-key <refund-confirm-key>
clinmesh command receipt get --operation-id refund.confirm --idempotency-key <refund-confirm-key>
clinmesh refund recover --input @refund-recover.json --idempotency-key <refund-recovery-key>
clinmesh command receipt get --operation-id refund.recover --idempotency-key <refund-recovery-key>
```

Preview input binds `paymentId`, `amountFen`, `expectedSourceVersion`, `chargeItemId`, `chargeVersion` and `simulatorRule`; confirm preserves its `previewId`, `commitToken` and original ChargeItem version. Query recovery uses the original `refundId`, `expectedRefundVersion` and latest ChargeItem version. Never supply an outcome to recovery or replace an unknown refund with a fresh refund. After response loss inspect the original Command receipt and reuse the original key and payload. A stale preview requires explicit review of a new preview. New corrections, previews and confirmations require an active Scenario Run. Only `refund.recover` permits a current-Epoch human cashier to query an existing refund in a completed Scenario Run; closed Run and completed Agent Grant are rejected. Definite decline releases the original reservation. This exception does not authorize new post-settlement or archived-account correction.

Payment does not complete the clinical Encounter. Confirm the bill's remaining amounts and queue state before handing off a fully paid medication charge to a pharmacist `evaluation` Grant in `sandbox` (or human pharmacist session) or continuing the original laboratory, imaging or pathology request. Historical `legacy-unbilled` independent requests keep their original behavior; do not create retrospective charges. New request retries and report corrections preserve the original frozen fee rather than creating another charge.

## Synthetic patient insurance

Read benefits before collecting patient funds. `insurance.get` returns the patient's current annual balance, `annualBalances` for original settlement years, active settlements and append-only settlement/compensation history. Cancellation uses `expectedBalanceVersion` from the entry matching the selected settlement's `year`, even when the current calendar year differs. `insurance.preview` reviews real charge references and versions, synthetic coverage, prior self pay, deductible, fund, personal account and patient cash due. Fund and personal account allocations reduce the receivable; they are not payment tenders and do not create cash receipts. Registration, imaging and pathology are outside synthetic coverage; imaging and pathology do not inherit laboratory prior-self-pay rules.

```bash
clinmesh insurance get --kind outpatient --id <case-id>
clinmesh operations schema insurance.preview
clinmesh insurance preview --input @insurance-preview.json --idempotency-key <preview-key>
clinmesh insurance confirm --input @insurance-confirm.json --idempotency-key <confirm-key>
clinmesh command receipt get --operation-id insurance.confirm --idempotency-key <confirm-key>
clinmesh insurance cancel --input @insurance-cancel.json --idempotency-key <cancel-key>
clinmesh command receipt get --operation-id insurance.cancel --idempotency-key <cancel-key>
```

The input files have these shapes. Copy `previewId`, `commitToken`, settlement ID and balance version from the actual responses; a human must review the amounts before confirm or cancellation.

```json
{"kind":"outpatient","id":"<case-id>","planCode":"employee-v1"}
```

```json
{"kind":"outpatient","id":"<case-id>","previewId":"<preview-id>","commitToken":"<commit-token-from-preview>"}
```

```json
{"kind":"outpatient","id":"<case-id>","settlementId":"<settlement-id>","expectedBalanceVersion":1}
```

Two fixed synthetic plans are available. Ordinary outpatient employee v1 uses a 1000-fen annual deductible, 70% fund rate, 100000-fen annual fund cap and 2000-fen initial personal account; resident v1 uses 2000 fen, 50%, 50000 fen and no personal account. Coverage is frozen at the catalog item level when prescriptions, orders or charges are created: Class A (`included: true, priorSelfPayBps: 0`), Class B (`included: true, priorSelfPayBps: 1..9999`, e.g. 10%/15%/20%), and Class C (`included: false, priorSelfPayBps: 0`, 100% self-pay). Mixed-tier outpatient prescriptions split `outsideFen`, `priorSelfPayFen` and `eligibleFen` per item in integer fen, aggregate onto the ChargeItem allocation with `items` breakdown, and stay immutable if catalog coverage changes later; missing item coverage rejects with `INSURANCE_COVERAGE_UNAVAILABLE` (409). Historical rows without frozen snapshots keep legacy category rules (laboratory 10%, medication 20%). All arithmetic uses integer fen. These are simulation parameters, not local reimbursement policy.

Balances bind workspace, epoch, patient and virtual calendar year. The first settlement fixes that year's plan even after cancellation; ordinary outpatient and inpatient deductible/fund accumulators are separate, while the personal account is shared. New hospital medication charges become eligible for outpatient insurance preview and confirmation immediately upon signing (case-level batched, without waiting for Encounter completion), and follow-up prescriptions can receive their own settlement while existing allocations stay valid. Original settlement cancellation remains available. Unresolved collections/refunds or charges already collected reject with `INSURANCE_FUNDS_CONFLICT` and require recovery or the financial correction workflow before a new benefits settlement.

Previews expire after five minutes and bind the actor, target, exact charge and coverage versions, calendar year and annual balance version. `INSURANCE_PREVIEW_STALE` requires a fresh preview and human review. Never reuse a commit token with changed intent. Cancellation appends an inverse event referencing the original settlement, restores only its annual impact and preserves later transactions and clinical progress. Collect any resulting balance through a fresh payment preview; do not repeat clinical release.

For lost insurance responses, inspect the original Command receipt with the original operation ID and idempotency key before replay. A definitive business rejection permits a new reviewed intent; an unknown result keeps the original intent and key pending. Refresh the bill and benefits after a completed receipt.

### Inpatient benefits and first settlement

Use the same insurance commands with `kind=inpatient` and the actual admission ID. Review benefits after departure and before the first financial settlement. Unknown collections or refunds must be resolved before changing benefits. Employee v1 uses a 5000-fen inpatient annual deductible, 80% fund rate and 1000000-fen cap; resident v1 uses 10000 fen, 60% and 500000 fen. Coverage and personal-account availability come from the preview.

```bash
clinmesh insurance get --kind inpatient --id <admission-id>
clinmesh insurance preview --input @inpatient-insurance-preview.json --idempotency-key <preview-key>
clinmesh insurance confirm --input @inpatient-insurance-confirm.json --idempotency-key <confirm-key>
clinmesh insurance cancel --input @inpatient-insurance-cancel.json --idempotency-key <cancel-key>
```

```json
{"kind":"inpatient","id":"<admission-id>","planCode":"employee-v1"}
```

```json
{"kind":"inpatient","id":"<admission-id>","previewId":"<preview-id>","commitToken":"<commit-token-from-preview>"}
```

```json
{"kind":"inpatient","id":"<admission-id>","settlementId":"<settlement-id>","expectedBalanceVersion":1}
```

Read the [inpatient funding and settlement workflow](../clinmesh-inpatient/SKILL.md#出院结算清床与召回) for deposit offsets, combined supplements and original-payment refunds. Patient funds cover `patientFen`; fund and personal-account benefits do not create cash receipts. Re-preview the first settlement after any benefit or funding change. Once settled, use the controlled later financial workflow rather than ordinary insurance cancellation.
