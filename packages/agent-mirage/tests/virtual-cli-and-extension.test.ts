import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { describe, expect, it, vi } from 'vitest'
import {
  computeMirageOperationPayloadDigest,
  createClinMeshVirtualCli,
  deriveMirageIdempotencyKey,
  validateSafePathParam,
  type MirageAuthContext,
  type MirageOperationAttemptEvent,
  type MirageOperationClient,
} from '../src/cli.ts'
import { createClinMeshMiragePiBridge } from '../src/extension.ts'
import { createClinMeshMirageWorkspace } from '../src/vfs.ts'

const TEST_AUTH: MirageAuthContext = {
  origin: 'http://localhost:3000',
  actorId: 'actor-doctor-1',
  roleCode: 'outpatient-doctor',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  sessionId: 'session-test-1',
  cookie: 'better-auth.session_token=trusted-cookie-token',
}

describe('Controlled virtual clinmesh CLI and pi-durable Mirage bridge', () => {
  it('lists and describes cataloged operations while excluding hard-blacklisted operations', async () => {
    const dispatch = vi.fn<MirageOperationClient['dispatch']>()
    const cli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
    })
    const workspace = createClinMeshMirageWorkspace({ cli })

    try {
      const listAll = await workspace.shell('clinmesh ops list')
      expect(listAll.exitCode).toBe(0)
      const parsedAll = JSON.parse(listAll.stdoutText) as {
        total: number
        items: Array<{ id: string; risk: string; requiresConfirmation: boolean }>
      }
      expect(parsedAll.total).toBeGreaterThan(20)
      expect(parsedAll.items.some(op => op.id.startsWith('auth.') || op.id.startsWith('agent.'))).toBe(false)

      const listHighRisk = await workspace.shell('clinmesh ops list --category encounter --risk high-risk-write')
      expect(listHighRisk.exitCode).toBe(0)
      const parsedHigh = JSON.parse(listHighRisk.stdoutText) as {
        total: number
        items: Array<{ id: string; risk: string; requiresConfirmation: boolean }>
      }
      expect(parsedHigh.total).toBeGreaterThan(0)
      expect(parsedHigh.items.every(op => op.risk === 'high-risk-write' && op.requiresConfirmation === true)).toBe(true)
      expect(parsedHigh.items.some(op => op.id === 'encounter.diagnosis.confirm')).toBe(true)

      const badRisk = await workspace.shell('clinmesh ops list --risk super-admin')
      expect(badRisk.exitCode).toBe(1)
      expect(badRisk.stderrText).toContain('INVALID_RISK_FILTER')

      const descRead = await workspace.shell('clinmesh ops describe doctor.case.get')
      expect(descRead.exitCode).toBe(0)
      expect(JSON.parse(descRead.stdoutText)).toMatchObject({
        id: 'doctor.case.get',
        method: 'GET',
        path: '/api/his/v1/doctor/cases/:caseId',
        risk: 'read',
        requiresConfirmation: false,
        supportsIdempotency: false,
      })

      const descHigh = await workspace.shell('clinmesh ops describe encounter.complete')
      expect(descHigh.exitCode).toBe(0)
      expect(JSON.parse(descHigh.stdoutText)).toMatchObject({
        id: 'encounter.complete',
        method: 'POST',
        risk: 'high-risk-write',
        requiresConfirmation: true,
        supportsIdempotency: true,
      })

      const descBlacklisted = await workspace.shell('clinmesh ops describe auth.sign-in')
      expect(descBlacklisted.exitCode).toBe(1)
      expect(descBlacklisted.stderrText).toContain('OPERATION_BLACKLISTED')

      const descUnknown = await workspace.shell('clinmesh ops describe nonexistent.op')
      expect(descUnknown.exitCode).toBe(1)
      expect(descUnknown.stderrText).toContain('UNKNOWN_OPERATION')

      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await workspace.close()
    }
  })

  it('rejects unknown, blacklisted, invalid JSON, and unsafe path traversal params before dispatching', async () => {
    expect(validateSafePathParam('caseId', '../admin').ok).toBe(false)
    expect(validateSafePathParam('caseId', 'a/b').ok).toBe(false)
    expect(validateSafePathParam('caseId', 'a%2fb').ok).toBe(false)
    expect(validateSafePathParam('caseId', 'a%2Eb').ok).toBe(false)
    expect(validateSafePathParam('caseId', 'a\0b').ok).toBe(false)
    expect(validateSafePathParam('caseId', 'case-123').ok).toBe(true)

    const dispatch = vi.fn<MirageOperationClient['dispatch']>()
    const cli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
    })
    const workspace = createClinMeshMirageWorkspace({ cli })

    try {
      const blacklisted = await workspace.shell('clinmesh ops run agent.session.create')
      expect(blacklisted.exitCode).toBe(1)
      expect(blacklisted.stderrText).toContain('OPERATION_BLACKLISTED')

      const unknown = await workspace.shell('clinmesh ops run arbitrary.sql.exec')
      expect(unknown.exitCode).toBe(1)
      expect(unknown.stderrText).toContain('UNKNOWN_OPERATION')

      const badJson = await workspace.shell("clinmesh ops run doctor.case.get --params '{bad-json}'")
      expect(badJson.exitCode).toBe(1)
      expect(badJson.stderrText).toContain('INVALID_JSON_ARGUMENT')

      const arrayJson = await workspace.shell("clinmesh ops run doctor.case.get --params '[\"case-1\"]'")
      expect(arrayJson.exitCode).toBe(1)
      expect(arrayJson.stderrText).toContain('INVALID_JSON_ARGUMENT')

      for (const dangerous of ['../secrets', 'foo/bar', 'foo%2fbar', 'foo%2ebar']) {
        const traversal = await workspace.shell(
          `clinmesh ops run doctor.case.get --params '${JSON.stringify({ caseId: dangerous })}'`,
        )
        expect(traversal.exitCode).toBe(1)
        expect(traversal.stderrText).toContain('INVALID_PATH_PARAM')
      }

      const shortKey = await workspace.shell(
        `clinmesh ops run encounter.diagnosis.draft.set --params '{"encounterId":"enc-1"}' --idempotency-key short`,
      )
      expect(shortKey.exitCode).toBe(1)
      expect(shortKey.stderrText).toContain('INVALID_IDEMPOTENCY_KEY')

      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await workspace.close()
    }
  })

  it('dispatches reads and regular writes through OperationClient with trusted auth headers and deterministic idempotency keys', async () => {
    const recordedRequests: Request[] = []
    const recordedBodies: string[] = []
    const dispatch = vi.fn<MirageOperationClient['dispatch']>(async (request) => {
      recordedRequests.push(request)
      recordedBodies.push(request.method === 'GET' ? '' : await request.clone().text())
      return Response.json({ ok: true, echoedMethod: request.method, echoedPath: new URL(request.url).pathname })
    })

    const cli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
    })
    const workspace = createClinMeshMirageWorkspace({ cli })

    try {
      // 1. Read operation with path param
      const readRes = await workspace.shell(
        `clinmesh ops run doctor.case.get --params '{"caseId":"case-001"}'`,
      )
      expect(readRes.exitCode).toBe(0)
      const readPayload = JSON.parse(readRes.stdoutText) as {
        ok: boolean
        operationId: string
        data: { echoedMethod: string; echoedPath: string }
      }
      expect(readPayload).toMatchObject({
        ok: true,
        operationId: 'doctor.case.get',
        data: {
          echoedMethod: 'GET',
          echoedPath: '/api/his/v1/doctor/cases/case-001',
        },
      })
      expect(recordedRequests[0]?.headers.get('cookie')).toBe(TEST_AUTH.cookie)
      expect(recordedRequests[0]?.headers.get('idempotency-key')).toBeNull()

      // 2. Non-high-risk write operation (`encounter.diagnosis.draft.set`)
      const draftBody = {
        encounterVersion: '1',
        expectedDraftVersion: 0,
        entries: [{ catalogItemId: 'diag-j06-9', role: 'primary', verificationStatus: 'provisional' }],
      }
      const writeCmd = `clinmesh ops run encounter.diagnosis.draft.set --params '{"encounterId":"enc-9"}' --body '${JSON.stringify(draftBody)}'`

      const writeRes1 = await workspace.shell(writeCmd)
      expect(writeRes1.exitCode).toBe(0)
      const writeRes2 = await workspace.shell(writeCmd)
      expect(writeRes2.exitCode).toBe(0)

      const key1 = recordedRequests[1]?.headers.get('idempotency-key')
      const key2 = recordedRequests[2]?.headers.get('idempotency-key')
      expect(key1).toBeTruthy()
      expect(key1).toBe(key2)
      expect(key1).toBe(
        deriveMirageIdempotencyKey({
          auth: TEST_AUTH,
          operationId: 'encounter.diagnosis.draft.set',
          params: { encounterId: 'enc-9' },
          query: {},
          body: draftBody,
        }),
      )
      expect(recordedRequests[1]?.headers.get('origin')).toBe('http://localhost:3000')
      expect(recordedRequests[1]?.headers.get('cookie')).toBe(TEST_AUTH.cookie)
      expect(JSON.parse(recordedBodies[1]!)).toEqual({
        expectedVersions: { 'Encounter/enc-9': '1' },
        input: {
          entries: [{ catalogItemId: 'diag-j06-9', role: 'primary', verificationStatus: 'provisional' }],
          expectedDraftVersion: 0,
        },
      })

      // 3. Explicit --idempotency-key overrides deterministic key
      const explicitRes = await workspace.shell(
        `${writeCmd} --idempotency-key custom-key-12345678`,
      )
      expect(explicitRes.exitCode).toBe(0)
      expect(recordedRequests[3]?.headers.get('idempotency-key')).toBe('custom-key-12345678')
    } finally {
      await workspace.close()
    }
  })

  it('strictly blocks high-risk-write operations without explicit host/clinician approval and dispatches only when approved', async () => {
    const dispatch = vi.fn<MirageOperationClient['dispatch']>(async () => Response.json({ confirmed: true }))

    // (a) No approval callback or allowlist -> blocked even if `--approved` flag is typed in shell
    const unapprovedCli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
    })
    const wsUnapproved = createClinMeshMirageWorkspace({ cli: unapprovedCli })

    const confirmBody = {
      encounterVersion: '1',
      expectedDraftVersion: 1,
    }
    const confirmCmd = `clinmesh ops run encounter.diagnosis.confirm --params '{"encounterId":"enc-9"}' --body '${JSON.stringify(confirmBody)}'`

    try {
      const blocked1 = await wsUnapproved.shell(confirmCmd)
      expect(blocked1.exitCode).toBe(1)
      expect(blocked1.stderrText).toContain('APPROVAL_REQUIRED')

      const blocked2 = await wsUnapproved.shell(`${confirmCmd} --approved`)
      expect(blocked2.exitCode).toBe(1)
      expect(blocked2.stderrText).toContain('APPROVAL_DENIED')

      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await wsUnapproved.close()
    }

    // (b) Explicit approval callback denies -> never dispatches
    const denyCallback = vi.fn(async () => ({
      approved: false as const,
      code: 'APPROVAL_DENIED' as const,
      reason: 'Clinician rejected confirmation card',
    }))
    const deniedCli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
      approveHighRiskWrite: denyCallback,
    })
    const wsDenied = createClinMeshMirageWorkspace({ cli: deniedCli })

    try {
      const res = await wsDenied.shell(`${confirmCmd} --approved`)
      expect(res.exitCode).toBe(1)
      expect(res.stderrText).toContain('Clinician rejected confirmation card')
      expect(denyCallback).toHaveBeenCalledTimes(1)
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await wsDenied.close()
    }

    // (c) Explicit approval callback approves -> dispatches cleanly with Idempotency-Key & emits approvalId in audit hook
    const attempts: MirageOperationAttemptEvent[] = []
    const approveCallback = vi.fn(async () => ({ approved: true as const, approvalId: 'appr-42' }))
    const approvedCli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
      approveHighRiskWrite: approveCallback,
      onOperationAttempt: event => attempts.push(event),
    })
    const wsApproved = createClinMeshMirageWorkspace({ cli: approvedCli })

    try {
      const res = await wsApproved.shell(`${confirmCmd} --approved`)
      expect(res.exitCode).toBe(0)
      expect(JSON.parse(res.stdoutText)).toMatchObject({
        ok: true,
        operationId: 'encounter.diagnosis.confirm',
        data: { confirmed: true },
      })
      expect(approveCallback).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(attempts).toEqual([
        expect.objectContaining({
          operationId: 'encounter.diagnosis.confirm',
          risk: 'high-risk-write',
          outcome: 'executed',
          status: 200,
          approvalId: 'appr-42',
        }),
      ])
    } finally {
      await wsApproved.close()
    }
  })

  it('computes deterministic code-unit sorted payload digests, rejects conflicting path params, and validates GET encodeQuery inputs', async () => {
    // 1. Deterministic code-unit canonicalJson digest (independent of object key order)
    const digestA = computeMirageOperationPayloadDigest({
      operationId: 'encounter.diagnosis.confirm',
      params: { encounterId: 'enc-1' },
      query: { z: '1', A: '2', a: '3' },
      body: { expectedDraftVersion: 1, encounterVersion: '2' },
    })
    const digestB = computeMirageOperationPayloadDigest({
      operationId: 'encounter.diagnosis.confirm',
      params: { encounterId: 'enc-1' },
      query: { a: '3', z: '1', A: '2' },
      body: { encounterVersion: '2', expectedDraftVersion: 1 },
    })
    const digestTampered = computeMirageOperationPayloadDigest({
      operationId: 'encounter.diagnosis.confirm',
      params: { encounterId: 'enc-2' },
      query: { a: '3', z: '1', A: '2' },
      body: { encounterVersion: '2', expectedDraftVersion: 1 },
    })
    expect(digestA).toBe(digestB)
    expect(digestA).not.toBe(digestTampered)

    const dispatch = vi.fn<MirageOperationClient['dispatch']>(async () => Response.json({ ok: true }))
    const cli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
    })
    const workspace = createClinMeshMirageWorkspace({ cli })

    try {
      // 2. Reject conflicting path-param key in --body when it disagrees with --params
      const conflictBody = await workspace.shell(
        `clinmesh ops run encounter.diagnosis.draft.set --params '{"encounterId":"enc-1"}' --body '{"encounterId":"enc-999","encounterVersion":"1","expectedDraftVersion":0,"entries":[]}'`,
      )
      expect(conflictBody.exitCode).toBe(1)
      expect(conflictBody.stderrText).toContain('CONFLICTING_PATH_PARAM')

      // 3. Reject conflicting path-param key in --query when it disagrees with --params
      const conflictQuery = await workspace.shell(
        `clinmesh ops run doctor.case.get --params '{"caseId":"case-1"}' --query '{"caseId":"case-2"}'`,
      )
      expect(conflictQuery.exitCode).toBe(1)
      expect(conflictQuery.stderrText).toContain('CONFLICTING_PATH_PARAM')

      // 4. Reject invalid query on GET operation with encodeQuery instead of falling back to unvalidated query
      const invalidGetQuery = await workspace.shell(
        `clinmesh ops run fhir.resource.search --params '{"resourceType":"Patient"}' --query '{"count":-5,"invalidField":"nope"}'`,
      )
      expect(invalidGetQuery.exitCode).toBe(1)
      expect(invalidGetQuery.stderrText).toContain('INVALID_OPERATION_INPUT')

      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await workspace.close()
    }
  })

  it('blocks all clinmesh ops run calls (reads and writes) while keeping ops list/describe usable when allowOpsRun is false', async () => {
    const dispatch = vi.fn<MirageOperationClient['dispatch']>()
    const attempts: Array<{ operationId: string; risk: string; outcome: string }> = []
    const cli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
      allowOpsRun: false,
      onOperationAttempt: event => attempts.push({
        operationId: event.operationId,
        risk: event.risk,
        outcome: event.outcome,
      }),
    })
    const workspace = createClinMeshMirageWorkspace({ cli })

    try {
      const listRes = await workspace.shell('clinmesh ops list --category doctor')
      expect(listRes.exitCode).toBe(0)
      expect(listRes.stdoutText).toContain('doctor.case.get')

      const describeRes = await workspace.shell('clinmesh ops describe doctor.case.get')
      expect(describeRes.exitCode).toBe(0)
      expect(JSON.parse(describeRes.stdoutText)).toMatchObject({ id: 'doctor.case.get', risk: 'read' })

      const crossPatientRead = await workspace.shell('clinmesh ops run doctor.queue.list')
      expect(crossPatientRead.exitCode).toBe(1)
      expect(crossPatientRead.stderrText).toContain('READ_ONLY_EXPLORATION_MODE')

      const writeOp = await workspace.shell(
        `clinmesh ops run encounter.diagnosis.draft.set --params '{"encounterId":"enc-9"}' --body '{"encounterVersion":"1","expectedDraftVersion":0,"entries":[]}'`,
      )
      expect(writeOp.exitCode).toBe(1)
      expect(writeOp.stderrText).toContain('READ_ONLY_EXPLORATION_MODE')

      const blacklisted = await workspace.shell('clinmesh ops run auth.sign-in')
      expect(blacklisted.exitCode).toBe(1)
      expect(blacklisted.stderrText).toContain('OPERATION_BLACKLISTED')

      expect(dispatch).not.toHaveBeenCalled()
      expect(attempts).toEqual([
        { operationId: 'doctor.queue.list', risk: 'read', outcome: 'read-only-blocked' },
        { operationId: 'encounter.diagnosis.draft.set', risk: 'write', outcome: 'read-only-blocked' },
        { operationId: 'auth.sign-in', risk: 'unknown', outcome: 'blacklisted' },
      ])
    } finally {
      await workspace.close()
    }
  })

  it('builds a pi-durable bridge with MirageExecutionEnv, mirageExtension, and mount-aware systemPrompt', async () => {
    const dispatch = vi.fn<MirageOperationClient['dispatch']>()
    const cli = createClinMeshVirtualCli({
      operationClient: { dispatch },
      auth: TEST_AUTH,
    })
    const workspace = createClinMeshMirageWorkspace({
      cli,
      extraCasesFiles: {
        '/case-1/truth.json': '{"hidden":"SECRET"}',
      },
      clinicalReadView: {
        readSummary: () => '- 患者：李合成\n- 主诉：咳嗽',
        readLabs: () => '无',
        readImaging: () => '无',
        readMedications: () => '无',
        readVitals: () => '体温 37.2°C',
        listMentions: () => [],
      },
    })

    try {
      const bridge = await createClinMeshMiragePiBridge(workspace, {
        extraInstructions: 'Always cite /clinical/read-view/summary.md.',
      })
      expect(bridge.extension.name).toBe('mirage')
      expect(bridge.systemPrompt).toContain('/data/catalog')
      expect(bridge.systemPrompt).toContain('/clinical/read-view')
      expect(bridge.systemPrompt).toContain('ClinMesh Mirage Workspace Rules')
      expect(bridge.systemPrompt).toContain('Always cite /clinical/read-view/summary.md.')

      const ctx = BACKGROUND_CONTEXT
      const readSummary = await bridge.env.readTextFile('/clinical/read-view/summary.md', ctx)
      expect(readSummary.ok).toBe(true)
      if (readSummary.ok) {
        expect(readSummary.value).toContain('李合成')
      }

      const readHidden = await bridge.env.readTextFile('/data/cases/case-1/truth.json', ctx)
      expect(readHidden.ok).toBe(false)

      const writeAttempt = await bridge.env.writeFile('/clinical/read-view/evil.md', 'bad', ctx)
      expect(writeAttempt.ok).toBe(false)

      await bridge.env.cleanup(ctx)
    } finally {
      await workspace.close()
    }
  })
})
