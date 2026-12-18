import { waitForAdvice } from './wait-for-advice.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'
import { setupConsultedCoronaryCase } from './fixtures/advice-case.ts'
import { coronaryTurn } from './fixtures/previsit-turn.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

it.each([true, false])('逐项绑定原话 %s · DR-04 冠心病专病号只把选中的包条目送入共用提案，保留出处与原话', async (bind) => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-advice-candidates-'))
  const runtime = await createTestClinMeshRuntime({
    consultationModel: 'controlled-advice-model',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
        if (input.schemaName !== 'doctor_recommendations') throw new Error(input.schemaName)
        const { candidates } = z.object({
          candidates: z.array(z.object({ id: z.string(), kind: z.string() })),
        }).parse(input.userPayload)
        const candidateIds = candidates.length ? [
          candidates.find(item => item.kind === 'differential')!.id,
          'orderSets/chest-pain-stat-workup/ecg-12-lead',
          'ruleOutChecklist/acute-chest-pain-differential',
        ] : []
        return {
          model: input.model,
          content: JSON.stringify({
            judgment: '活动后胸口发紧，需核对当前症状。', questions: ['现在还发紧吗？'], missing: ['当前状态'],
            candidateIds, quote: null, bindings: candidateIds.map(id => ({
              id, quote: bind ? '胸口发紧' : null, optionId: id.startsWith('orderSets/') ? 'O1' : null, indicationCode: null,
            })), citedGuidelineIds: [], keyEvidenceIds: [],
          }),
        }
      },
    },
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const complaint = bind ? '最近三个星期上坡或者走快了就胸口发紧，停下来三分钟就缓解了。' : '我今天坐公交来的。'
  const { get, caseId, post, doctor } = await setupConsultedCoronaryCase(runtime, 'chest-a', complaint, false)
  const path = `/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`
  const bundle = await waitForAdvice(() => get(path))
  const advice = bundle.adviceHistory?.[0]
  expect(advice).toMatchObject({ packSource: 'specialist-visit', packId: 'coronary-cad' })
  const candidates = advice?.candidates ?? []
  expect(candidates.map(item => item.kind).sort()).toEqual(['differential', 'investigation', 'management'])
  const read = async () => readClinicalChangesetResponseSchema.parse(await get(
    `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`,
  )).changeset
  const changeset = await read()
  for (const item of candidates) {
    expect(item.source).toBe(`coronary-cad@${advice?.packVersion}#${item.id}`)
    if (item.kind === 'management') {
      expect(item.draftId).toBeUndefined()
      expect(item.groupId).toBeUndefined()
      expect(changeset?.groups.flatMap(group => group.agentDrafts).map(draft => draft.fieldPath)).not.toContain('clinicalNote.disposition')
      if (bind) expect(complaint).toContain(item.quote)
      else expect(item.quote).toBeUndefined()
      continue
    }
    if (!bind) {
      expect(item.quote).toBeUndefined()
      expect(changeset?.groups.flatMap(group => group.agentDrafts).find(d => d.draftId === item.draftId)?.rationale).toBe(item.source)
      continue
    }
    expect(item.quote).toBeTruthy()
    expect(complaint).toContain(item.quote)
    const group = changeset?.groups.find(group => group.groupId === item.groupId)
    const draft = group?.agentDrafts.find(draft => draft.draftId === item.draftId)
    expect(draft?.rationale).toContain(item.source)
    expect(draft?.rationale).toContain(item.quote)
    if (item.kind === 'differential') expect(draft?.value).toMatchObject({ verificationStatus: 'unconfirmed' })
    if (item.kind === 'investigation') expect(group?.investigationKind).toBe('examination')
  }
  await get(path)
  expect((await read())?.rev).toBe(changeset?.rev)

  const edit = await post('/api/his/v1/clinical-changesets/actions/edit', doctor, {
    input: {
      subjectKind: 'outpatient', subjectId: caseId, expectedRev: changeset?.rev,
      edits: [{ groupKind: 'clinical-note', action: 'patch', operations: [
        { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '活动后胸口发紧三周' },
      ] }],
    },
  })
  expect(edit.status, await edit.clone().text()).toBe(200)
  const edited = await read()
  const refreshed = (await waitForAdvice(() => get(path))).adviceHistory?.[0]
  expect(refreshed?.revision).toBeGreaterThan(advice!.revision)
  expect((await read())?.rev).toBe(edited?.rev)
  expect(refreshed?.candidates).toEqual(candidates)

  const diagnosis = candidates.find(item => item.kind === 'differential')!
  const dismissed = await post('/api/his/v1/clinical-changesets/actions/dismiss', doctor, {
    input: { subjectKind: 'outpatient', subjectId: caseId, expectedRev: edited?.rev,
      mode: 'entries', draftIds: [diagnosis.draftId] },
  })
  expect(dismissed.status, await dismissed.clone().text()).toBe(200)
  const packsPath = `/api/his/v1/outpatient/cases/${caseId}/disease-packs`
  const toggle = async (overrideMode: 'enabled' | 'disabled') => {
    const packs = diseasePackRuntimeBundleSchema.parse(await get(packsPath)).packs
    const expectedVersion = packs.find(pack => pack.packId === 'coronary-cad')!.manualOverrideVersion
    const changed = await post(`${packsPath}/coronary-cad/toggle`, doctor, { expectedVersion, overrideMode })
    expect(changed.status, await changed.clone().text()).toBe(200)
    return (await waitForAdvice(() => get(path))).adviceHistory?.[0]
  }
  expect((await toggle('disabled'))?.candidates).toEqual([])
  expect((await read())?.groups.flatMap(group => group.agentDrafts)).toEqual([])
  const restored = await toggle('enabled')
  expect(restored?.candidates?.map(item => item.kind).sort()).toEqual(['investigation', 'management'])
  expect(restored?.ignoredCandidateSources).toContain(diagnosis.source)
})
