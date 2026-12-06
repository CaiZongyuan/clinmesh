import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clinmeshUiAgentBridge,
  computeStagedDraftFieldDiffs,
  reportStagedDraftEditDiff,
} from './ui-agent-bridge.ts'

afterEach(() => {
  clinmeshUiAgentBridge.clearHumanEdits()
  clinmeshUiAgentBridge.clearStagedDrafts()
  clinmeshUiAgentBridge.configureStagedDraftReporting(undefined)
})

describe('ui-agent-bridge staged draft diff capture', () => {
  it('computes deterministic field-level diffs and editDiffRatio metrics only for modified fields', () => {
    const agentProposed = {
      chiefComplaint: '胸闷 2 小时',
      assessment: '疑似稳定型心绞痛',
      plan: '复查心电图、肌钙蛋白',
      unchangedNested: { b: 2, a: 1 },
    }
    const humanEdited = {
      chiefComplaint: '胸闷伴压榨感 3 小时',
      assessment: '急性非ST段抬高型心肌梗死待排',
      plan: '复查心电图、肌钙蛋白',
      unchangedNested: { a: 1, b: 2 },
    }
    const finalCommitted = {
      ...humanEdited,
      chiefComplaint: '胸闷伴压榨感 3 小时（含服硝酸甘油未缓解）',
    }

    const summary = computeStagedDraftFieldDiffs(agentProposed, humanEdited, finalCommitted)

    expect(summary).toEqual({
      fieldDiffs: [
        {
          field: 'assessment',
          agentProposed: '疑似稳定型心绞痛',
          humanEdited: '急性非ST段抬高型心肌梗死待排',
          finalCommitted: '急性非ST段抬高型心肌梗死待排',
        },
        {
          field: 'chiefComplaint',
          agentProposed: '胸闷 2 小时',
          humanEdited: '胸闷伴压榨感 3 小时',
          finalCommitted: '胸闷伴压榨感 3 小时（含服硝酸甘油未缓解）',
        },
      ],
      totalProposedFields: 4,
      changedFieldCount: 2,
      editDiffRatio: 0.5,
    })

    // Edge case: 0 proposed fields -> ratio 0
    expect(computeStagedDraftFieldDiffs({}, {})).toEqual({
      fieldDiffs: [],
      totalProposedFields: 0,
      changedFieldCount: 0,
      editDiffRatio: 0,
    })
  })

  it('skips reporting when no fields changed unless reportUnchanged is set', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
    const ok = await reportStagedDraftEditDiff(
      {
        targetKind: 'outpatient-clinical-document',
        agentProposed: { chiefComplaint: '发热 1 天' },
        humanEdited: { chiefComplaint: '发热 1 天' },
      },
      { fetchImpl: fetchMock },
    )

    expect(ok).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports changed fields with editDiffRatio non-blockingly and swallows network failures', async () => {
    const reportedPayloads: unknown[] = []
    const fetchOk = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: 'draft-diff-1' }), { status: 201 }),
    )

    const ok = await clinmeshUiAgentBridge.reportStagedDraftEditDiff(
      {
        sessionId: 'sess-1',
        encounterId: 'enc-1',
        patientId: 'pat-1',
        targetKind: 'outpatient-clinical-document',
        initiatorId: 'agent-session:sess-1',
        commandId: 'cmd-1',
        agentProposed: { chiefComplaint: '胸闷', diagnosis: '冠心病', plan: '阿司匹林' },
        humanEdited: { chiefComplaint: '胸闷伴出汗', diagnosis: '冠心病', plan: '阿司匹林' },
        finalCommitted: { chiefComplaint: '胸闷伴出汗', diagnosis: '冠心病', plan: '阿司匹林' },
      },
      {
        fetchImpl: fetchOk,
        onReported: payload => reportedPayloads.push(payload),
      },
    )

    expect(ok).toBe(true)
    expect(reportedPayloads).toHaveLength(1)
    expect(fetchOk).toHaveBeenCalledTimes(1)
    const [url, init] = fetchOk.mock.calls[0]!
    expect(url).toBe('/api/clinical-data/v1/draft-edits')
    expect(init?.method).toBe('POST')
    const parsedBody = JSON.parse(String(init?.body)) as {
      fieldDiffs: unknown[]
      totalProposedFields: number
      changedFieldCount: number
      editDiffRatio: number
    }
    expect(parsedBody.fieldDiffs).toHaveLength(1)
    expect(parsedBody.totalProposedFields).toBe(3)
    expect(parsedBody.changedFieldCount).toBe(1)
    expect(parsedBody.editDiffRatio).toBe(0.3333)

    const fetchFail = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('network down'))
    const failedResult = await reportStagedDraftEditDiff(
      {
        targetKind: 'outpatient-clinical-document',
        agentProposed: { a: '1' },
        humanEdited: { a: '2' },
      },
      { fetchImpl: fetchFail },
    )
    expect(failedResult).toBe(false)
  })

  it('captures live stage -> human edit -> commit -> POST /api/clinical-data/v1/draft-edits flow including editDiffRatio', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: 'draft-diff-live-1' }), { status: 201 }),
    )
    const observedPayloads: unknown[] = []

    clinmeshUiAgentBridge.configureStagedDraftReporting({
      fetchImpl: fetchMock,
      onReported: payload => observedPayloads.push(payload),
    })

    // 1. Agent stages 3 fields on a clinical document surface
    await clinmeshUiAgentBridge.stage(
      [
        { ref: 'chiefComplaint', value: '胸闷 2 小时' },
        { ref: 'assessment', value: '疑似冠心病' },
        { ref: 'plan', value: '口服阿司匹林 100mg qd' },
      ],
      {
        surfaceId: 'outpatient-record-form',
        targetKind: 'outpatient-clinical-document',
        sessionId: 'sess-live-1',
        encounterId: 'enc-live-1',
        patientId: 'pat-live-1',
        initiatorId: 'agent-session:sess-live-1',
      },
    )

    const active = clinmeshUiAgentBridge.getActiveStagedDraft('outpatient-record-form')
    expect(active?.agentProposed).toEqual({
      chiefComplaint: '胸闷 2 小时',
      assessment: '疑似冠心病',
      plan: '口服阿司匹林 100mg qd',
    })

    // 2. Human clinician edits 2 of the 3 staged fields via observed change events
    clinmeshUiAgentBridge.recordHumanDraftChange({
      ref: 'chiefComplaint',
      component: 'textarea',
      id: 'chief-complaint-field',
      label: 'chiefComplaint',
      key: 'value',
      previous: '胸闷 2 小时',
      value: '胸骨后压榨样痛 3 小时伴大汗',
      reason: 'input',
      source: 'keyboard',
    })
    clinmeshUiAgentBridge.recordHumanDraftChange({
      ref: 'assessment',
      component: 'textarea',
      id: 'assessment-field',
      label: 'assessment',
      key: 'value',
      previous: '疑似冠心病',
      value: '急性非ST段抬高型心肌梗死 (NSTEMI)',
      reason: 'input',
      source: 'keyboard',
    })

    // 3. Clinician commits the staged draft
    const reported = await clinmeshUiAgentBridge.commitStagedDraft(
      'outpatient-record-form',
      {
        chiefComplaint: '胸骨后压榨样痛 3 小时伴大汗',
        assessment: '急性非ST段抬高型心肌梗死 (NSTEMI)',
        plan: '口服阿司匹林 100mg qd',
      },
      { commandId: 'cmd-sign-live-1' },
    )

    expect(reported).toBe(true)
    expect(clinmeshUiAgentBridge.getActiveStagedDraft('outpatient-record-form')).toBeUndefined()
    expect(observedPayloads).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/clinical-data/v1/draft-edits')
    expect(init?.method).toBe('POST')
    const sent = JSON.parse(String(init?.body)) as {
      sessionId: string
      encounterId: string
      patientId: string
      targetKind: string
      initiatorId: string
      commandId: string
      totalProposedFields: number
      changedFieldCount: number
      editDiffRatio: number
      fieldDiffs: Array<{ field: string; agentProposed: unknown; humanEdited: unknown; finalCommitted: unknown }>
    }
    expect(sent.sessionId).toBe('sess-live-1')
    expect(sent.encounterId).toBe('enc-live-1')
    expect(sent.patientId).toBe('pat-live-1')
    expect(sent.targetKind).toBe('outpatient-clinical-document')
    expect(sent.initiatorId).toBe('agent-session:sess-live-1')
    expect(sent.commandId).toBe('cmd-sign-live-1')
    expect(sent.totalProposedFields).toBe(3)
    expect(sent.changedFieldCount).toBe(2)
    expect(sent.editDiffRatio).toBe(0.6667)
    expect(sent.fieldDiffs.map(d => d.field)).toEqual(['assessment', 'chiefComplaint'])
  })

  it('auto-reports staged draft diffs non-blockingly when act() invokes a commit/submit step', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: 'draft-diff-act-1' }), { status: 201 }),
    )
    const actSpy = vi.spyOn(clinmeshUiAgentBridge.agent, 'act').mockResolvedValueOnce({
      ok: true,
      appeared: [],
      steps: [],
      values: {},
    })

    try {
      clinmeshUiAgentBridge.configureStagedDraftReporting({ fetchImpl: fetchMock })

      await clinmeshUiAgentBridge.stage(
        [
          { ref: 'diagnosis', value: '稳定型心绞痛' },
          { ref: 'plan', value: '门诊随访' },
        ],
        {
          surfaceId: 'prescription-panel',
          targetKind: 'outpatient-prescription',
          sessionId: 'sess-act-1',
          encounterId: 'enc-act-1',
          patientId: 'pat-act-1',
        },
      )

      clinmeshUiAgentBridge.recordHumanDraftChange({
        ref: 'diagnosis',
        component: 'input',
        id: 'diagnosis-field',
        label: 'diagnosis',
        key: 'value',
        previous: '稳定型心绞痛',
        value: '不稳定型心绞痛',
        reason: 'input',
        source: 'keyboard',
      })

      const actRes = await clinmeshUiAgentBridge.act(
        { steps: [{ ref: 'submit-prescription', action: 'press' }] },
        { commitContext: { commandId: 'cmd-act-1' } },
      )
      expect(actRes.result.ok).toBe(true)

      // Flush microtasks for non-blocking fetch dispatch
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]!
      expect(url).toBe('/api/clinical-data/v1/draft-edits')
      const body = JSON.parse(String(init?.body)) as {
        targetKind: string
        commandId: string
        totalProposedFields: number
        changedFieldCount: number
        editDiffRatio: number
      }
      expect(body.targetKind).toBe('outpatient-prescription')
      expect(body.commandId).toBe('cmd-act-1')
      expect(body.totalProposedFields).toBe(2)
      expect(body.changedFieldCount).toBe(1)
      expect(body.editDiffRatio).toBe(0.5)
    } finally {
      actSpy.mockRestore()
    }
  })
})
