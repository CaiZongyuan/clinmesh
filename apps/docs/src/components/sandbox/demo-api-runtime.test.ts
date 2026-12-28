import { agentActionListResponseSchema } from '@clinmesh/contracts/agent-actions'
import { agentCapabilitiesManifestSchema } from '@clinmesh/contracts/agent-capabilities'
import {
  adoptClinicalChangesetResponseSchema,
  dismissClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  personalItemsResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetRequestSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import {
  agentExecutionPolicyResponseSchema,
  agentSessionDetailSchema,
  agentSessionSseEventSchema,
  clinicalEntitiesResponseSchema,
  listAgentDevReflectionsResponseSchema,
  listAgentSessionsResponseSchema,
  listClinicianMemoryResponseSchema,
  llmProviderCatalogResponseSchema,
  llmProviderStatusResponseSchema,
  sessionContextResponseSchema,
  type AgentSessionSseEvent,
} from '@clinmesh/contracts/agent-sessions'
import {
  getArtifactDetailResponseSchema,
  listArtifactVersionsResponseSchema,
  listArtifactsResponseSchema,
} from '@clinmesh/contracts/artifacts'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import {
  PRACTITIONER_ROLE_HEADER,
  billingQueueSchema,
  clinicalCatalogSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  patientSearchSchema,
  pharmacyQueueSchema,
  scenarioStateSchema,
  sessionContextSchema,
  workspaceClockSchema,
} from '@clinmesh/contracts/his'
import { openArtifactStatusResponseSchema } from '@clinmesh/contracts/open-artifact'
import { orderSetDraftBundleSchema } from '@clinmesh/contracts/order-set-templates'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { voiceConfigResponseSchema } from '@clinmesh/contracts/voice'
import { afterEach, describe, expect, it } from 'vitest'
import { FORBIDDEN_OUTPUT_PATTERNS } from '../../../public-manifest.ts'
import {
  SANDBOX_BRIEF_ARTIFACT_ID,
  SANDBOX_PRIMARY_SESSION_ID,
  createDemoApiRuntime,
  type DemoApiRuntime,
} from './demo-api-runtime.ts'
import { createSandboxMemoryHistory } from './sandbox-history.ts'
import { SANDBOX_ALLOWED_ROUTES, sanitizeSandboxRoute } from './sandbox-protocol.ts'

async function fetchJson(runtime: DemoApiRuntime, path: string, init?: RequestInit): Promise<unknown> {
  const res = await runtime.handleFetch(path, init)
  expect(res, `Expected runtime to handle ${path}`).not.toBeNull()
  expect(res!.status, `Expected HTTP 2xx for ${path}`).toBeLessThan(300)
  return res!.json()
}

describe('sandbox demo-api-runtime contract & compliance verification', () => {
  let runtime: DemoApiRuntime | null = null

  afterEach(() => {
    runtime?.dispose()
    runtime = null
  })

  it('validates all primary GET endpoints against strict @clinmesh/contracts Zod schemas with zero forbidden leaks', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })

    // Non-API URLs pass through untouched
    expect(await runtime.handleFetch('/clinmesh/assets/app.js')).toBeNull()

    const payloads = [
      sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context')),
      agentCapabilitiesManifestSchema.parse(await fetchJson(runtime, '/api/agents/capabilities')),
      agentExecutionPolicyResponseSchema.parse(await fetchJson(runtime, '/api/agents/execution-policy')),
      llmProviderStatusResponseSchema.parse(await fetchJson(runtime, '/api/agents/providers/status')),
      llmProviderCatalogResponseSchema.parse(await fetchJson(runtime, '/api/agents/providers/catalog')),
      listAgentSessionsResponseSchema.parse(await fetchJson(runtime, '/api/agents/sessions')),
      agentSessionDetailSchema.parse(await fetchJson(runtime, `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}`)),
      sessionContextResponseSchema.parse(await fetchJson(runtime, `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/context`)),
      clinicalEntitiesResponseSchema.parse(await fetchJson(runtime, `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/clinical-entities`)),
      listArtifactsResponseSchema.parse(await fetchJson(runtime, '/api/artifacts')),
      getArtifactDetailResponseSchema.parse(await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}`)),
      listArtifactVersionsResponseSchema.parse(await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions`)),
      openArtifactStatusResponseSchema.parse(await fetchJson(runtime, '/api/open-artifact/status')),
      listClinicianMemoryResponseSchema.parse(await fetchJson(runtime, '/api/agents/memory')),
      listAgentDevReflectionsResponseSchema.parse(await fetchJson(runtime, '/api/agents/dev-reflections')),
      voiceConfigResponseSchema.parse(await fetchJson(runtime, '/api/voice/config')),
      scenarioStateSchema.parse(await fetchJson(runtime, '/api/sim/v1/scenario-runs/current')),
      doctorQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/queue?view=active')),
      doctorCompletedCaseListSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/completed-cases')),
      doctorCaseDetailSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001')),
      clinicalCatalogSchema.parse(await fetchJson(runtime, '/api/his/v1/catalogs/clinical')),
      encounterCompletionPreviewSchema.parse(await fetchJson(runtime, '/api/his/v1/encounters/enc-landing-001/completion')),
      clinicalScoreBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/clinical-scores')),
      orderSetDraftBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/order-set-drafts')),
      patientSearchSchema.parse(await fetchJson(runtime, '/api/his/v1/patients')),
      billingQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/billing/queue')),
      pharmacyQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/pharmacy/queue')),
      readClinicalChangesetResponseSchema.parse(await fetchJson(runtime, '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=case-landing-001')),
      personalItemsResponseSchema.parse(await fetchJson(runtime, '/api/his/v1/clinical-changesets/my-items')),
      agentActionListResponseSchema.parse(await fetchJson(runtime, '/api/his/v1/agent-actions/proposals?subjectKind=outpatient&subjectId=case-landing-001&status=pending&limit=100&offset=0')),
      diseasePackRuntimeBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/outpatient/cases/case-landing-001/disease-packs')),
      workspaceClockSchema.parse(await fetchJson(runtime, '/api/his/v1/workspace/clock')),
      clinicalPromptBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/clinical-prompts?timing=encounter-open&includeDismissed=true')),
      clinicalPromptBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/clinical-prompts?timing=report-arrived')),
      previsitSummarySchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/previsit')),
      externalDocumentsSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/external-documents')),
      encounterReviewResponseSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/encounter-review')),
    ]

    const openPrompts = clinicalPromptBundleSchema.parse(
      await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/clinical-prompts?timing=encounter-open&includeDismissed=true'),
    )
    expect(openPrompts.adviceRun?.status).toBe('completed')
    expect(openPrompts.adviceHistory?.[0]?.general?.judgment).toContain('胸闷')
    expect(openPrompts.adviceHistory?.[0]?.general?.questions.length).toBeGreaterThanOrEqual(1)
    expect(openPrompts.adviceHistory?.[0]?.general?.missing.length).toBeGreaterThanOrEqual(1)
    expect(openPrompts.adviceHistory?.[0]?.packId).toBeUndefined()
    expect(openPrompts.adviceHistory?.[0]?.candidates).toBeUndefined()

    const serialized = JSON.stringify(payloads)
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(serialized), `Forbidden pattern matched: ${rule.label}`).toBe(false)
    }

    const capabilities = agentCapabilitiesManifestSchema.parse(await fetchJson(runtime, '/api/agents/capabilities'))
    expect(capabilities.codeExecutionEnabled).toBe(false)
    expect(capabilities.events.flatMap(ev => ev.tools)).not.toContain('codemode')

    const nonAdminPatch = await runtime.handleFetch('/api/agents/execution-policy', {
      method: 'PATCH',
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(nonAdminPatch?.status).toBe(403)

    // Switch to administrator role to test strict Zod validation & policy toggle
    const session = sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context'))
    const adminRole = session.availableRoles.find(role => role.code === 'administrator')
    if (adminRole !== undefined) {
      await fetchJson(runtime, '/api/auth/role', {
        method: 'POST',
        body: JSON.stringify({ practitionerRoleId: adminRole.id }),
      })
      const invalidExtraField = await runtime.handleFetch('/api/agents/execution-policy', {
        method: 'PATCH',
        body: JSON.stringify({ codeExecutionEnabled: true, unexpected: 'x' }),
      })
      expect(invalidExtraField?.status).toBe(400)

      const enabledPolicy = agentExecutionPolicyResponseSchema.parse(await fetchJson(
        runtime,
        '/api/agents/execution-policy',
        {
          method: 'PATCH',
          body: JSON.stringify({ codeExecutionEnabled: true }),
        },
      ))
      expect(enabledPolicy.policy.codeExecutionEnabled).toBe(true)

      const enabledCaps = agentCapabilitiesManifestSchema.parse(await fetchJson(runtime, '/api/agents/capabilities'))
      expect(enabledCaps.codeExecutionEnabled).toBe(true)
    }
  })

  it('proposes DAPT into changeset draft layer with zero prescription/billing/pharmacy until clinician signs, and supports mid-turn stop', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })
    const events: AgentSessionSseEvent[] = []
    const unsub = runtime.subscribeSession(SANDBOX_PRIMARY_SESSION_ID, ev => {
      events.push(agentSessionSseEventSchema.parse(ev))
    })

    // 1. Send prescription proposal request -> writes into draft layer, zero clinical approval cards
    const started = agentSessionDetailSchema.parse(await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: '请为林建国提出双抗处方建议' }),
      },
    ))
    expect(started.session.status).toBe('running')

    await new Promise(resolve => setTimeout(resolve, 40))
    const seqs = events
      .filter((ev): ev is Extract<AgentSessionSseEvent, { seq: number }> => 'seq' in ev)
      .map(ev => ev.seq)
    expect(seqs.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!)
    }
    const latestSnap = events[events.length - 1]
    expect(latestSnap?.type).toBe('snapshot')
    expect(latestSnap?.type === 'snapshot' ? latestSnap.detail.session.status : undefined).toBe('idle')
    expect(latestSnap?.type === 'snapshot' ? latestSnap.detail.pendingApprovals : undefined).toHaveLength(0)

    const lastMessage = latestSnap?.type === 'snapshot'
      ? latestSnap.detail.messages[latestSnap.detail.messages.length - 1]
      : undefined
    const serializedLast = JSON.stringify(lastMessage)
    expect(serializedLast).toContain('clinical_changeset_propose')
    expect(serializedLast).not.toContain('batch_confirm_clinical_orders')
    expect(serializedLast).not.toContain('医生已原位批准')

    const proposeBlock = lastMessage?.blocks.find(
      block => block.type === 'tool-call' && block.name === 'clinical_changeset_propose',
    )
    expect(proposeBlock?.type === 'tool-call' ? proposeBlock.status : undefined).toBe('done')
    if (proposeBlock?.type === 'tool-call') {
      proposeClinicalChangesetRequestSchema.parse(JSON.parse(proposeBlock.argumentsJson))
      proposeClinicalChangesetResponseSchema.parse(JSON.parse(proposeBlock.output ?? '{}'))
    }

    // 2. Before clinician signs: draft layer holds 2 drafts, formal records & queues stay empty
    const draftRead = readClinicalChangesetResponseSchema.parse(
      await fetchJson(runtime, '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=case-landing-001'),
    )
    const rxGroup = draftRead.changeset?.groups.find(group => group.groupKind === 'prescription-sheet')
    expect(draftRead.changeset?.rev).toBe(1)
    expect(rxGroup?.status).toBe('draft')
    expect(rxGroup?.agentDrafts).toHaveLength(2)
    expect(rxGroup?.payload.items).toEqual([])

    const preSignCase = doctorCaseDetailSchema.parse(
      await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001'),
    )
    expect(preSignCase.medicationConclusion).toBeUndefined()
    const preSignBilling = billingQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/billing/queue'))
    const preSignPharmacy = pharmacyQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/pharmacy/queue'))
    expect(preSignBilling.total).toBe(0)
    expect(preSignPharmacy.total).toBe(0)

    const preSignCompletion = encounterCompletionPreviewSchema.parse(
      await fetchJson(runtime, '/api/his/v1/encounters/enc-landing-001/completion'),
    )
    expect(preSignCompletion.items.find(item => item.code === 'no-pending-drafts')?.status).toBe('incomplete')

    // 3. Retired clinical approval endpoint fails closed with 404 AGENT_APPROVAL_NOT_FOUND
    const retiredApproval = await runtime.handleFetch(
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/approvals/appr-retired-1`,
      { method: 'POST', body: JSON.stringify({ approved: true }) },
    )
    expect(retiredApproval?.status).toBe(404)
    expect(await retiredApproval?.json()).toMatchObject({
      error: { code: 'AGENT_APPROVAL_NOT_FOUND' },
    })

    // 4. Clinician adopts both drafts -> preview-sign -> sign commits prescription, bill, and pharmacy queue
    const adopted = adoptClinicalChangesetResponseSchema.parse(await fetchJson(
      runtime,
      '/api/his/v1/clinical-changesets/actions/adopt',
      {
        method: 'POST',
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-landing-001',
            expectedRev: draftRead.changeset!.rev,
            scope: 'section',
            groupId: rxGroup!.groupId,
            draftIds: rxGroup!.agentDrafts.map(draft => draft.draftId),
          },
        }),
      },
    ))
    expect(adopted.data.adoptedEntries).toHaveLength(2)
    const adoptedGroup = adopted.data.changeset.groups.find(group => group.groupId === rxGroup!.groupId)
    expect(adoptedGroup?.agentDrafts).toHaveLength(0)
    expect(adoptedGroup?.payload.items).toHaveLength(2)

    // Still zero formal prescription/bill/pharmacy after adopt, before sign
    expect(doctorCaseDetailSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001')).medicationConclusion).toBeUndefined()
    expect(billingQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/billing/queue')).total).toBe(0)
    expect(pharmacyQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/pharmacy/queue')).total).toBe(0)

    const preview = previewClinicalChangesetSignResponseSchema.parse(await fetchJson(
      runtime,
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-landing-001',
            expectedRev: adopted.data.changeset.rev,
            selectedGroupIds: [rxGroup!.groupId],
          },
        }),
      },
    ))
    expect(preview.canSign).toBe(true)
    expect(preview.requiresSummaryConfirmation).toBe(true)

    const afterPreviewRead = readClinicalChangesetResponseSchema.parse(
      await fetchJson(runtime, '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=case-landing-001'),
    )
    expect(afterPreviewRead.changeset?.lastPreview?.payloadDigest).toBe(preview.payloadDigest)
    expect(afterPreviewRead.changeset?.lastPreviewAt).toBe(preview.checkedAt)

    const signed = signClinicalChangesetResponseSchema.parse(await fetchJson(
      runtime,
      '/api/his/v1/clinical-changesets/actions/sign',
      {
        method: 'POST',
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-landing-001',
            expectedRev: preview.rev,
            selectedGroupIds: preview.selectedGroupIds,
            previewDigest: preview.payloadDigest,
            expectedVersions: preview.expectedVersions,
          },
        }),
      },
    ))
    expect(signed.data.outcome).toBe('committed')
    expect(signed.data.groups[0]?.status).toBe('committed')

    const postSignCase = doctorCaseDetailSchema.parse(
      await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001'),
    )
    expect(postSignCase.medicationConclusion?.prescriptions?.[0]?.status).toBe('signed')
    expect(postSignCase.medicationConclusion?.prescriptions?.[0]?.items).toHaveLength(2)

    const postSignBilling = billingQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/billing/queue'))
    expect(postSignBilling.total).toBe(1)
    expect(postSignBilling.items[0]?.amountFen).toBe(1820)
    expect(postSignBilling.items[0]?.category).toBe('medication')

    const postSignPharmacy = pharmacyQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/pharmacy/queue'))
    expect(postSignPharmacy.total).toBe(1)
    expect(postSignPharmacy.items[0]?.status).toBe('awaiting-review')
    expect(postSignPharmacy.items[0]?.medications).toHaveLength(2)

    const postSignCompletion = encounterCompletionPreviewSchema.parse(
      await fetchJson(runtime, '/api/his/v1/encounters/enc-landing-001/completion'),
    )
    expect(postSignCompletion.canComplete).toBe(true)

    // 5. Start another turn and interrupt it immediately via /stop
    await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: 'hi' }),
      },
    )
    const stopped = agentSessionDetailSchema.parse(await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/stop`,
      { method: 'POST' },
    ))
    expect(stopped.session.status).toBe('idle')
    expect(JSON.stringify(stopped.messages[stopped.messages.length - 1])).toContain('[已中断]: 用户中断')

    unsub()
  })

  it('supports clinical-changeset propose, edit, dismiss, and rejects stale previews with schema-valid responses', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })

    const proposed = proposeClinicalChangesetResponseSchema.parse(await fetchJson(
      runtime,
      '/api/his/v1/clinical-changesets/actions/propose',
      {
        method: 'POST',
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-landing-001',
            expectedRev: 0,
            turnId: 'turn-test-edit-1',
            proposals: [{
              groupKind: 'prescription-sheet',
              entries: [{
                draftId: 'draft-test-1',
                fieldPath: 'prescription.items[rx-med-aspirin-100]',
                operation: 'list-add',
                rowId: 'rx-med-aspirin-100',
                value: {
                  rowId: 'rx-med-aspirin-100',
                  catalogItemId: 'med-aspirin-100',
                  doseText: '100 mg',
                  frequencyCode: 'qd',
                  routeCode: 'PO',
                  quantity: 1,
                  courseDays: 14,
                },
                sourceReferences: [{ reference: 'Encounter/enc-landing-001', versionId: '3' }],
              }],
            }],
          },
        }),
      },
    ))
    const groupId = proposed.data.changeset.groups[0]!.groupId

    const dismissed = dismissClinicalChangesetResponseSchema.parse(await fetchJson(
      runtime,
      '/api/his/v1/clinical-changesets/actions/dismiss',
      {
        method: 'POST',
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-landing-001',
            expectedRev: proposed.data.changeset.rev,
            mode: 'entries',
            groupId,
            draftIds: ['draft-test-1'],
          },
        }),
      },
    ))
    expect(dismissed.data.dismissedDraftIds).toStrictEqual(['draft-test-1'])

    const edited = editClinicalChangesetResponseSchema.parse(await fetchJson(
      runtime,
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-landing-001',
            expectedRev: dismissed.data.changeset.rev,
            edits: [{
              groupKind: 'prescription-sheet',
              groupId,
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'prescription.items',
                rowId: 'rx-med-aspirin-100',
                value: {
                  rowId: 'rx-med-aspirin-100',
                  catalogItemId: 'med-aspirin-100',
                  doseText: '100 mg',
                  frequencyCode: 'qd',
                  routeCode: 'PO',
                  quantity: 2,
                  courseDays: 14,
                },
              }],
            }],
          },
        }),
      },
    ))
    expect(edited.data.changeset.groups[0]?.payload.items).toHaveLength(1)

    const staleSign = await runtime.handleFetch('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: 'case-landing-001',
          expectedRev: edited.data.changeset.rev,
          selectedGroupIds: [groupId],
          previewDigest: '0'.repeat(64),
        },
      }),
    })
    expect(staleSign?.status).toBe(409)
    expect(await staleSign?.json()).toMatchObject({
      error: { code: 'CHANGESET_PREVIEW_STALE' },
    })

    const conflictEdit = await runtime.handleFetch('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: 'case-landing-001',
          expectedRev: 1,
          edits: [{ groupKind: 'prescription-sheet', groupId, action: 'discard-group' }],
        },
      }),
    })
    expect(conflictEdit?.status).toBe(409)
    expect(await conflictEdit?.json()).toMatchObject({
      error: { code: 'CHANGESET_REV_CONFLICT' },
    })
  })

  it('tracks in-memory navigation cleanly via createSandboxMemoryHistory', () => {
    const history = createSandboxMemoryHistory(['/chat'])
    const observed: string[] = []
    const unsub = history.subscribe(({ location }) => observed.push(location.pathname))

    expect(history.location.pathname).toBe('/chat')
    history.push('/consultation')
    expect(history.location.pathname).toBe('/consultation')
    expect(history.canGoBack()).toBe(true)
    history.back()
    expect(history.location.pathname).toBe('/chat')
    expect(observed).toStrictEqual(['/consultation', '/chat'])

    unsub()
    history.destroy()
  })

  it('paginates /api/artifacts/:id/versions with limit, cursor, offset, total, and nextCursor (#640)', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })
    // Trigger an artifact update turn so SANDBOX_BRIEF_ARTIFACT_ID has 2 versions (v2 + v1)
    await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: '请更新 GRACE 评分简报' }),
      },
    )
    await new Promise(resolve => setTimeout(resolve, 60))

    const full = listArtifactVersionsResponseSchema.parse(
      await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions`),
    )
    expect(full.total).toBe(2)
    expect(full.versions).toHaveLength(2)
    expect(full.nextCursor).toBeNull()

    const page1 = listArtifactVersionsResponseSchema.parse(
      await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions?limit=1`),
    )
    expect(page1.versions).toHaveLength(1)
    expect(page1.versions[0]?.revision).toBe(2)
    expect(page1.total).toBe(2)
    expect(page1.nextCursor).toBe('rev:2')

    const page2 = listArtifactVersionsResponseSchema.parse(
      await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions?limit=1&cursor=${page1.nextCursor}`),
    )
    expect(page2.versions).toHaveLength(1)
    expect(page2.versions[0]?.revision).toBe(1)
    expect(page2.total).toBe(2)
    expect(page2.nextCursor).toBeNull()
  })

  it('strictly enforces SANDBOX_ALLOWED_ROUTES whitelist in sanitizeSandboxRoute and rejects traversal/illegal routes (#640)', () => {
    for (const allowed of SANDBOX_ALLOWED_ROUTES) {
      expect(sanitizeSandboxRoute(allowed)).toBe(allowed)
      expect(sanitizeSandboxRoute(`${allowed}/`)).toBe(allowed)
      expect(sanitizeSandboxRoute(`  ${allowed}///  `)).toBe(allowed)
    }

    const rejected = [
      null,
      undefined,
      '',
      '   ',
      '/',
      '/admin',
      '/settings/secret',
      '//evil.example/chat',
      '/chat/../admin',
      '/settings/%2e%2e/admin',
      '/chat?foo=bar',
      '/chat#hash',
      '/chat\\evil',
      'javascript:alert(1)',
      'https://example.com/chat',
    ]
    for (const bad of rejected) {
      expect(sanitizeSandboxRoute(bad), `Expected fallback to /chat for ${String(bad)}`).toBe('/chat')
    }
  })

  it('uses the request-level practitioner role header when creating a new agent session', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })
    const initialSession = sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context'))
    const triageRole = initialSession.availableRoles.find(role => role.code === 'triage-nurse')
    expect(triageRole).toBeDefined()
    expect(initialSession.actor.roleCode).toBe('outpatient-doctor')

    const created = agentSessionDetailSchema.parse(await fetchJson(runtime, '/api/agents/sessions', {
      method: 'POST',
      headers: {
        [PRACTITIONER_ROLE_HEADER]: triageRole!.id,
      },
      body: JSON.stringify({ title: '请求级分诊护士会话' }),
    }))
    expect(created.session.scope.roleCode).toBe('triage-nurse')

    // 未携带角色头的默认会话仍保持原岗位
    const afterSession = sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context'))
    expect(afterSession.actor.roleCode).toBe('outpatient-doctor')
  })
})
