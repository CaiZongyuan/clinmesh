import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CAPABILITY_PORT_KEYS,
  NARROW_PORT_CATALOG,
  buildDeterministicIdempotencyKey,
  detectInboundSequenceGap,
  isInboundHeartbeatTimedOut,
  type CapabilityPortKey,
} from '@clinmesh/contracts/narrow-ports'
import { afterEach, describe, expect, it } from 'vitest'
import {
  NARROW_PORT_TOKENS,
  createReferenceChargeCaptureAdapter,
  createReferenceCriticalAlertStatusAdapter,
  createReferenceDiagnosticReportFeedAdapter,
  createReferenceExternalClinicalWriteAdapter,
  createReferenceExternalEvidenceSourceAdapter,
  createReferenceMedicationListAdapter,
  createReferenceNarrowPortAdapterSuite,
  createReferencePatientChannelAdapter,
  createReferencePatientEncounterFeedAdapter,
  createReferencePaymentGatePolicyAdapter,
  createReferenceServiceRequestFeedAdapter,
  createReferenceStaffIdentityAdapter,
} from '../src/adapters/index.ts'
import {
  CAPABILITY_PORT_TOKENS,
  CHARGE_CAPTURE_PORT,
  CRITICAL_ALERT_STATUS_PORT,
  DIAGNOSTIC_REPORT_FEED_PORT,
  EXTERNAL_CLINICAL_WRITE_PORT,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  MEDICATION_LIST_PORT,
  PATIENT_CHANNEL_PORT,
  PATIENT_ENCOUNTER_FEED_PORT,
  PAYMENT_GATE_POLICY_PORT,
  SERVICE_REQUEST_FEED_PORT,
  STAFF_IDENTITY_PORT,
  WorkspaceRepository,
  createUnconnectedChargeCaptureProvider,
  createUnconnectedCriticalAlertStatusProvider,
  createUnconnectedDiagnosticReportFeedProvider,
  createUnconnectedExternalClinicalWriteProvider,
  createUnconnectedExternalEvidenceSourceProvider,
  createUnconnectedMedicationListProvider,
  createUnconnectedPatientChannelProvider,
  createUnconnectedPatientEncounterFeedProvider,
  createUnconnectedPaymentGatePolicyProvider,
  createUnconnectedServiceRequestFeedProvider,
  createUnconnectedStaffIdentityProvider,
  getUnderlyingCapabilityPort,
  isCapabilityPortInstrumented,
  type PortToken,
} from '../src/kernel/index.ts'
import {
  createInternalChargeCaptureProvider,
  createInternalPaymentGatePolicyProvider,
} from '../src/modules/billing/index.ts'
import { DEFAULT_DEMO_PASSWORD } from '../src/modules/identity/index.ts'
import {
  createInternalExternalClinicalWriteProvider,
  createInternalPatientChannelProvider,
} from '../src/modules/outpatient/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

async function makeTempDbPath(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return join(dir, 'clinmesh.sqlite')
}

function baseRuntimeOptions(databasePath: string) {
  return {
    authBaseUrl: 'http://127.0.0.1:4312',
    authSecret: 'test-auth-secret-0123456789abcdef',
    cursorSecret: 'test-cursor-secret-0123456789abcdef',
    databasePath,
    demoPassword: DEFAULT_DEMO_PASSWORD,
    migrationMode: 'apply' as const,
    skipStartupExamVerification: true,
    trustedOrigins: ['http://127.0.0.1:4312'],
    dataGovernance: {
      syncOnBoot: false,
    },
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('W2-10: 11 narrow capability ports, built-in providers, and programmable reference adapters', () => {
  it('aligns all 11 kernel-owned capability port tokens 1:1 with CAPABILITY_PORT_KEYS and NARROW_PORT_CATALOG', () => {
    expect(NARROW_PORT_TOKENS).toBe(CAPABILITY_PORT_TOKENS)
    expect(Object.keys(CAPABILITY_PORT_TOKENS)).toEqual([...CAPABILITY_PORT_KEYS])
    expect(Object.keys(NARROW_PORT_CATALOG)).toEqual([...CAPABILITY_PORT_KEYS])

    for (const portKey of CAPABILITY_PORT_KEYS) {
      const token = CAPABILITY_PORT_TOKENS[portKey]
      const descriptor = NARROW_PORT_CATALOG[portKey]
      expect(token.id).toBe(portKey)
      expect(token.owner).toBe('kernel')
      expect(descriptor.internalProviderModule.length).toBeGreaterThan(0)
      expect(descriptor.consumerModules.length).toBeGreaterThan(0)
    }
  })

  it('enforces sync-query contracts across staff-identity, medication-list (strict 3-state), payment-gate-policy, and external-evidence-source', async () => {
    // 1. staff-identity
    const unconnectedStaff = createUnconnectedStaffIdentityProvider()
    expect(
      await unconnectedStaff.resolveStaffIdentity({
        workspaceId: 'ws-1',
        epoch: 'epoch-1',
        externalStaffId: 'DOC-001',
      }),
    ).toMatchObject({ status: 'unconnected', provider: 'unconnected' })

    const refStaff = createReferenceStaffIdentityAdapter({
      initialStaff: [
        {
          actorId: 'actor-no-email-first',
          practitionerId: 'prac-no-email-first',
          displayName: '王首条（无邮箱）',
          active: true,
          externalStaffId: 'EMP-0000',
          sourceSystem: 'hospital-iam',
          roles: [],
        },
        {
          actorId: 'actor-cardio-1',
          practitionerId: 'prac-cardio-1',
          displayName: '张心内',
          active: true,
          email: 'Cardio.Zhang@Hospital.Local',
          externalStaffId: 'EMP-8801',
          sourceSystem: 'hospital-iam',
          roles: [
            {
              practitionerRoleId: 'role-cardio-1',
              roleCode: 'outpatient-doctor',
              departmentId: 'dept-cardiology',
              active: true,
            },
          ],
        },
      ],
    })
    const staffReady = await refStaff.resolveStaffIdentity({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      externalStaffId: 'EMP-8801',
      timeoutMs: 2_000,
    })
    expect(staffReady.status).toBe('ready')
    if (staffReady.status === 'ready') {
      expect(staffReady.data.matched).toBe(true)
      expect(staffReady.data.staff?.active).toBe(true)
    }

    // Email-only lookup matches case-insensitively and NEVER returns a non-matching first record
    const staffByEmail = await refStaff.resolveStaffIdentity({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      email: '  cardio.zhang@hospital.local  ',
    })
    expect(staffByEmail.status).toBe('ready')
    if (staffByEmail.status === 'ready') {
      expect(staffByEmail.data.matched).toBe(true)
      expect(staffByEmail.data.staff?.actorId).toBe('actor-cardio-1')
    }

    const staffByUnknownEmail = await refStaff.resolveStaffIdentity({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      email: 'unknown@hospital.local',
    })
    expect(staffByUnknownEmail).toMatchObject({
      status: 'ready',
      provider: 'external-adapter',
      data: { matched: false, staff: null },
    })

    // Deactivation preserves audit history with active: false (never physically deletes)
    refStaff.deactivateStaff('EMP-8801')
    const staffDeactivated = await refStaff.resolveStaffIdentity({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      externalStaffId: 'EMP-8801',
    })
    expect(staffDeactivated.status).toBe('ready')
    if (staffDeactivated.status === 'ready') {
      expect(staffDeactivated.data.matched).toBe(true)
      expect(staffDeactivated.data.staff?.active).toBe(false)
    }

    // Timeout is retryable; revoked/unauthorized is strictly non-retryable
    refStaff.faults.enqueueFault('resolveStaffIdentity', { kind: 'timeout' })
    expect(await refStaff.resolveStaffIdentity({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      externalStaffId: 'EMP-8801',
    })).toMatchObject({ status: 'unknown', errorCode: 'timeout', retryable: true })

    refStaff.faults.enqueueFault('resolveStaffIdentity', { kind: 'revoked' })
    expect(await refStaff.resolveStaffIdentity({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      externalStaffId: 'EMP-8801',
    })).toMatchObject({ status: 'unknown', errorCode: 'revoked', retryable: false })

    // 2. medication-list: strictly 3-state (ready / unconnected / unknown), NEVER empty array on unconnected/failure
    const unconnectedMeds = createUnconnectedMedicationListProvider()
    const unconnectedMedResult = await unconnectedMeds.queryActiveMedications({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(unconnectedMedResult.status).toBe('unconnected')
    expect('data' in unconnectedMedResult).toBe(false)

    const refMeds = createReferenceMedicationListAdapter({
      initialByPatient: {
        'patient-1': [
          {
            medicationOrderId: 'rx-1',
            sourceSystem: 'his-rx',
            sourceOrigin: 'external-his',
            medicationCode: 'ASP-100',
            medicationDisplay: '阿司匹林 100mg',
            status: 'active',
          },
          {
            medicationOrderId: 'rx-2',
            sourceSystem: 'his-rx',
            sourceOrigin: 'external-his',
            medicationCode: 'WARF-3',
            medicationDisplay: '华法林 3mg',
            status: 'stopped',
          },
          {
            medicationOrderId: 'self-1',
            sourceSystem: 'patient-app',
            sourceOrigin: 'patient-supplied',
            medicationCode: 'MET-500',
            medicationDisplay: '二甲双胍 500mg（患者自报）',
            status: 'active',
          },
        ],
      },
    })

    const medReady = await refMeds.queryActiveMedications({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(medReady.status).toBe('ready')
    if (medReady.status === 'ready') {
      // Stopped medication is excluded by default; patient-supplied is tagged separately
      expect(medReady.data.medications.map(m => m.medicationOrderId)).toEqual(['rx-1', 'self-1'])
      expect(medReady.data.medications[1]?.sourceOrigin).toBe('patient-supplied')
    }

    // Timeout and upstream unavailable MUST return `unknown`, never `ready` with []
    refMeds.faults.enqueueFault('queryActiveMedications', { kind: 'timeout' })
    const medTimeout = await refMeds.queryActiveMedications({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(medTimeout).toMatchObject({ status: 'unknown', errorCode: 'timeout', retryable: true })
    expect('data' in medTimeout).toBe(false)

    refMeds.faults.enqueueFault('queryActiveMedications', { kind: 'unavailable' })
    const medUnavailable = await refMeds.queryActiveMedications({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(medUnavailable).toMatchObject({ status: 'unknown', errorCode: 'upstream-unavailable', retryable: true })

    // 3. payment-gate-policy: required / external / waived + fail-closed on unconnected/timeout
    const gateExternal = createInternalPaymentGatePolicyProvider({ defaultPolicy: 'external' })
    expect(await gateExternal.evaluatePaymentGate({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })).toMatchObject({
      status: 'ready',
      data: { policy: 'external', gateDecision: 'pass', requiresLocalPayment: false },
    })

    const gateWaived = createInternalPaymentGatePolicyProvider({ defaultPolicy: 'waived' })
    expect(await gateWaived.evaluatePaymentGate({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })).toMatchObject({
      status: 'ready',
      data: { policy: 'waived', gateDecision: 'pass', paymentStatus: 'exempted' },
    })

    // Required without billing repository fails closed (unconnected, never waived!)
    const gateRequiredNoBilling = createInternalPaymentGatePolicyProvider({ defaultPolicy: 'required' })
    expect(await gateRequiredNoBilling.evaluatePaymentGate({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })).toMatchObject({ status: 'unconnected', provider: 'unconnected' })

    const unconnectedGate = createUnconnectedPaymentGatePolicyProvider()
    expect(await unconnectedGate.evaluatePaymentGate({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })).toMatchObject({ status: 'unconnected', provider: 'unconnected' })

    const refGate = createReferencePaymentGatePolicyAdapter()
    refGate.setRequestDecision('req-paid-1', {
      policy: 'required',
      gateDecision: 'pass',
      paymentStatus: 'paid',
      requiresLocalPayment: true,
      chargeVersion: 'v3',
      reasonZh: '医院收费系统已确认缴费',
    })
    expect(await refGate.evaluatePaymentGate({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      requestId: 'req-paid-1',
    })).toMatchObject({ status: 'ready', data: { gateDecision: 'pass', paymentStatus: 'paid', chargeVersion: 'v3' } })

    refGate.faults.enqueueFault('evaluatePaymentGate', { kind: 'timeout' })
    expect(await refGate.evaluatePaymentGate({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      requestId: 'req-paid-1',
    })).toMatchObject({ status: 'unknown', errorCode: 'timeout' })

    // 4. external-evidence-source aligned with shared sync-query contract + strict Zod input validation
    const unconnectedEvidence = createUnconnectedExternalEvidenceSourceProvider()
    expect(unconnectedEvidence.queryPatientEvidence({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    })).toMatchObject({ status: 'unconnected', provider: 'unconnected' })
    expect(() => unconnectedEvidence.queryPatientEvidence({
      context: { workspaceId: '   ', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    })).toThrow()

    const refEvidence = createReferenceExternalEvidenceSourceAdapter()
    expect(() => refEvidence.queryPatientEvidence({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: '   ' },
    })).toThrow()
    refEvidence.enqueueQueryFault({ kind: 'timeout' })
    expect(refEvidence.queryPatientEvidence({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
      timeoutMs: 1_500,
    })).toMatchObject({ status: 'unknown', errorCode: 'timeout', retryable: true })
  })

  it('enforces inbound data-feed contracts across patient-encounter-feed, service-request-feed, and diagnostic-report-feed (duplicates, out-of-order, sequence gaps, backfill, heartbeat interruption, and post-final revisions/retractions)', async () => {
    // Unconnected providers never disguise missing feeds as empty ready batches AND enforce strict Zod input validation
    for (const unconnected of [
      createUnconnectedPatientEncounterFeedProvider(),
      createUnconnectedServiceRequestFeedProvider(),
      createUnconnectedDiagnosticReportFeedProvider(),
    ]) {
      expect(await unconnected.handshake({ sourceSystem: 'his-a' })).toMatchObject({ status: 'unconnected' })
      expect(await unconnected.pullEvents({ sourceSystem: 'his-a' })).toMatchObject({ status: 'unconnected' })
      expect(await unconnected.fetchById({ sourceSystem: 'his-a', sourceId: 'id-1' })).toMatchObject({ status: 'unconnected' })
      await expect(unconnected.handshake({ sourceSystem: '   ' })).rejects.toThrow()
      await expect(unconnected.pullEvents({ sourceSystem: 'his-a', fromSequence: 5, toSequence: 2 })).rejects.toThrow()
      await expect(unconnected.fetchById({ sourceSystem: 'his-a', sourceId: '' })).rejects.toThrow()
    }

    // 1. patient-encounter-feed: merge + cancel + sequence gap + backfill
    const encounterFeed = createReferencePatientEncounterFeedAdapter({
      defaultSourceSystem: 'empi-his',
      heartbeatIntervalMs: 30_000,
      now: () => new Date('2026-12-08T10:00:00Z'),
    })
    const hs = await encounterFeed.handshake({ sourceSystem: 'empi-his' })
    expect(hs).toMatchObject({ status: 'ready', subscriptionStatus: 'active', supportsSequenceBackfill: true })

    const hospitalEnrollment = { sourceRecordId: 'synthetic-enrollment', sourceVersion: 2, effectiveAt: '2026-12-08T09:00:00Z', status: 'active' as const, tag: 'cad-chronic-management' }
    encounterFeed.emitEvent({
      sourceId: 'ENC-1',
      payload: {
        eventType: 'encounter-admitted',
        sourceSystem: 'empi-his',
        externalPatientId: 'EXT-P1',
        externalEncounterId: 'ENC-1',
        hospitalEnrollment,
        encounterClass: 'outpatient',
        encounterStatus: 'in-progress',
      },
    })
    encounterFeed.emitEvent({
      sourceId: 'EXT-P1',
      payload: {
        eventType: 'patient-merged',
        sourceSystem: 'empi-his',
        externalPatientId: 'EXT-P1',
        mergedFromExternalPatientId: 'EXT-TEMP-9',
      },
    })
    encounterFeed.emitEvent({
      sourceId: 'ENC-1',
      payload: {
        eventType: 'encounter-cancelled',
        sourceSystem: 'empi-his',
        externalPatientId: 'EXT-P1',
        externalEncounterId: 'ENC-1',
        encounterStatus: 'cancelled',
      },
    })

    // Simulate sequence gap (sequence 2 dropped from live pull)
    encounterFeed.hideSequencesFromLivePull([2])
    const liveWithGap = await encounterFeed.pullEvents({ sourceSystem: 'empi-his' })
    expect(liveWithGap.status).toBe('ready')
    if (liveWithGap.status === 'ready') {
      expect(liveWithGap.events.map(e => e.sequence)).toEqual([1, 3])
      expect(liveWithGap.events[0]).toMatchObject({ eventKind: 'event', payload: { hospitalEnrollment } })
      expect(detectInboundSequenceGap(1, 3)).toEqual({
        kind: 'gap',
        gapFromSequence: 2,
        gapToSequence: 2,
      })
    }

    // Backfill by explicit sequence range recovers sequence 2 cleanly
    const backfill = await encounterFeed.pullEvents({
      sourceSystem: 'empi-his',
      fromSequence: 2,
      toSequence: 2,
    })
    expect(backfill.status).toBe('ready')
    if (backfill.status === 'ready') {
      expect(backfill.events).toHaveLength(1)
      expect(backfill.events[0]?.eventKind).toBe('event')
      if (backfill.events[0]?.eventKind === 'event') {
        expect(backfill.events[0].payload.eventType).toBe('patient-merged')
        expect(backfill.events[0].payload.mergedFromExternalPatientId).toBe('EXT-TEMP-9')
      }
    }

    // 2. service-request-feed: duplicate delivery + authoritative fetchById + fault injection
    const srFeed = createReferenceServiceRequestFeedAdapter({ defaultSourceSystem: 'his-orders' })
    srFeed.emitEvent({
      sourceId: 'ORD-100',
      payload: {
        sourceSystem: 'his-orders',
        placerOrderNo: 'ORD-100',
        externalPatientId: 'EXT-P1',
        category: 'laboratory',
        status: 'active',
        serviceCode: 'CBC',
        serviceDisplay: '血常规',
        authoredOn: '2026-12-08T10:01:00Z',
      },
    })
    srFeed.injectDuplicateSequence(1)
    const srBatch = await srFeed.pullEvents({ sourceSystem: 'his-orders' })
    expect(srBatch.status).toBe('ready')
    if (srBatch.status === 'ready') {
      expect(srBatch.events).toHaveLength(2)
      expect(srBatch.events[0]?.messageId).toBe(srBatch.events[1]?.messageId)
      expect(detectInboundSequenceGap(srBatch.events[0]!.sequence, srBatch.events[1]!.sequence)).toEqual({
        kind: 'duplicate-or-stale',
      })
    }
    srFeed.faults.enqueueFault('fetchById', { kind: 'unavailable' })
    expect(await srFeed.fetchById({ sourceSystem: 'his-orders', sourceId: 'ORD-100' })).toMatchObject({
      status: 'unknown',
      errorCode: 'upstream-unavailable',
    })
    expect(await srFeed.fetchById({ sourceSystem: 'his-orders', sourceId: 'ORD-100' })).toMatchObject({
      status: 'found',
      sourceId: 'ORD-100',
    })

    // 3. diagnostic-report-feed: final -> amended -> corrected -> entered-in-error + out-of-order + heartbeat interruption
    const reportFeed = createReferenceDiagnosticReportFeedAdapter({
      defaultSourceSystem: 'lis-main',
      heartbeatIntervalMs: 30_000,
      now: () => new Date('2026-12-08T10:00:00Z'),
    })
    const v1 = reportFeed.emitReportRevision({
      action: 'create',
      sourceRevision: 'rev-1',
      payload: {
        sourceSystem: 'lis-main',
        fillerReportNo: 'RPT-2026-01',
        externalPatientId: 'EXT-P1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-08T10:00:00Z',
        observations: [
          { code: 'K', display: '血钾', valueQuantity: { value: 4.2, unit: 'mmol/L' }, status: 'final' },
        ],
      },
    })
    reportFeed.emitReportRevision({
      action: 'correct',
      sourceRevision: 'rev-2',
      supersedesSourceRevision: 'rev-1',
      payload: {
        sourceSystem: 'lis-main',
        fillerReportNo: 'RPT-2026-01',
        externalPatientId: 'EXT-P1',
        category: 'laboratory',
        reportStatus: 'corrected',
        issuedAt: '2026-12-08T10:05:00Z',
        observations: [
          { code: 'K', display: '血钾', valueQuantity: { value: 6.4, unit: 'mmol/L' }, status: 'corrected' },
        ],
      },
    })
    reportFeed.emitReportRevision({
      action: 'retract',
      sourceRevision: 'rev-3',
      supersedesSourceRevision: 'rev-2',
      payload: {
        sourceSystem: 'lis-main',
        fillerReportNo: 'RPT-2026-01',
        externalPatientId: 'EXT-P1',
        category: 'laboratory',
        reportStatus: 'entered-in-error',
        issuedAt: '2026-12-08T10:08:00Z',
        observations: [
          { code: 'K', display: '血钾', valueQuantity: { value: 6.4, unit: 'mmol/L' }, status: 'entered-in-error' },
        ],
      },
    })
    // Simulate out-of-order late arrival of rev-1 after rev-3
    reportFeed.appendRawEnvelope(v1)

    const history = reportFeed.getAuthoritativeHistory('RPT-2026-01')
    expect(history.map(h => h.sourceRevision)).toEqual(['rev-1', 'rev-2', 'rev-3'])
    expect(history[1]?.revision?.postFinalRevision).toBe(true)
    expect(history[2]?.revision?.action).toBe('retract')

    const authoritative = await reportFeed.fetchById({ sourceSystem: 'lis-main', sourceId: 'RPT-2026-01' })
    expect(authoritative).toMatchObject({
      status: 'found',
      sourceRevision: 'rev-3',
      payload: { reportStatus: 'entered-in-error' },
    })

    // Multi-source isolation: another source system reusing the SAME `sourceId` ('RPT-2026-01') MUST NOT overwrite or mix history
    reportFeed.emitReportRevision({
      sourceSystem: 'lis-branch-b',
      action: 'create',
      sourceRevision: 'b-rev-1',
      payload: {
        sourceSystem: 'lis-branch-b',
        fillerReportNo: 'RPT-2026-01',
        externalPatientId: 'EXT-P2',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-08T10:09:00Z',
        observations: [],
      },
    })
    expect(await reportFeed.fetchById({ sourceSystem: 'lis-main', sourceId: 'RPT-2026-01' })).toMatchObject({
      status: 'found',
      sourceSystem: 'lis-main',
      sourceRevision: 'rev-3',
      payload: { externalPatientId: 'EXT-P1', reportStatus: 'entered-in-error' },
    })
    expect(await reportFeed.fetchById({ sourceSystem: 'lis-branch-b', sourceId: 'RPT-2026-01' })).toMatchObject({
      status: 'found',
      sourceSystem: 'lis-branch-b',
      sourceRevision: 'b-rev-1',
      payload: { externalPatientId: 'EXT-P2', reportStatus: 'final' },
    })
    expect(reportFeed.getAuthoritativeHistory('RPT-2026-01', 'lis-main').map(h => h.sourceRevision)).toEqual([
      'rev-1',
      'rev-2',
      'rev-3',
    ])
    expect(reportFeed.getAuthoritativeHistory('RPT-2026-01', 'lis-branch-b').map(h => h.sourceRevision)).toEqual([
      'b-rev-1',
    ])

    // Heartbeat interruption simulation
    reportFeed.emitHeartbeat({ occurredAt: '2026-12-08T10:00:00Z' })
    expect(isInboundHeartbeatTimedOut({
      lastHeartbeatAt: reportFeed.getLastHeartbeatAt(),
      now: '2026-12-08T10:00:40Z',
      heartbeatIntervalMs: 30_000,
    })).toBe(false)
    reportFeed.setHeartbeatInterrupted(true)
    reportFeed.emitHeartbeat({ occurredAt: '2026-12-08T10:05:00Z' })
    expect(isInboundHeartbeatTimedOut({
      lastHeartbeatAt: reportFeed.getLastHeartbeatAt(),
      now: '2026-12-08T10:05:00Z',
      heartbeatIntervalMs: 30_000,
    })).toBe(true)
  })

  it('enforces inbound status-stream monotonicity and heartbeat interruption on critical-alert-status', async () => {
    const unconnected = createUnconnectedCriticalAlertStatusProvider()
    expect(await unconnected.handshake({ sourceSystem: 'lis-alerts' })).toMatchObject({ status: 'unconnected' })
    expect(await unconnected.pollStatusUpdates({ sourceSystem: 'lis-alerts' })).toMatchObject({ status: 'unconnected' })
    expect(await unconnected.queryCurrentStatus({ workspaceId: 'ws-1', epoch: 'epoch-1' })).toMatchObject({
      status: 'unconnected',
    })
    await expect(unconnected.handshake({ sourceSystem: '   ' })).rejects.toThrow()
    await expect(unconnected.pollStatusUpdates({ sourceSystem: 'lis-alerts', fromSequence: 10, toSequence: 3 })).rejects.toThrow()

    let currentNow = new Date('2026-12-08T10:00:00Z')
    const refAlerts = createReferenceCriticalAlertStatusAdapter({
      sourceSystem: 'lis-alerts',
      heartbeatIntervalMs: 30_000,
      now: () => currentNow,
    })

    const first = refAlerts.emitStatusUpdate({
      sourceSystem: 'lis-alerts',
      alertId: 'ALERT-1',
      patientId: 'patient-1',
      diagnosticReportId: 'RPT-1',
      diagnosticReportVersion: 1,
      state: 'raised',
      stateSequence: 1,
      severity: 'critical',
      summaryZh: '血钾 6.8 mmol/L',
      readOnly: true,
    })
    expect(first.applied).toBe('advance')

    const second = refAlerts.emitStatusUpdate({
      sourceSystem: 'lis-alerts',
      alertId: 'ALERT-1',
      patientId: 'patient-1',
      diagnosticReportId: 'RPT-1',
      diagnosticReportVersion: 1,
      state: 'acknowledged',
      stateSequence: 2,
      severity: 'critical',
      summaryZh: '血钾 6.8 mmol/L（医生已签收）',
      acknowledgedByStaffId: 'DOC-1',
      acknowledgedAt: '2026-12-08T10:00:05Z',
      readOnly: true,
    })
    expect(second.applied).toBe('advance')

    // Duplicate stateSequence 2 and regressed stateSequence 1 MUST NOT roll back state
    const dup = refAlerts.emitStatusUpdate({ ...second.envelope.eventKind === 'status' ? second.envelope.payload : first.envelope.eventKind === 'status' ? first.envelope.payload : (() => { throw new Error('unreachable') })() })
    expect(dup.applied).toBe('duplicate')

    const regressed = refAlerts.emitStatusUpdate({
      sourceSystem: 'lis-alerts',
      alertId: 'ALERT-1',
      patientId: 'patient-1',
      diagnosticReportId: 'RPT-1',
      diagnosticReportVersion: 1,
      state: 'raised',
      stateSequence: 1,
      severity: 'critical',
      summaryZh: '迟到旧态',
      readOnly: true,
    })
    expect(regressed.applied).toBe('regressed')

    const okStatus = await refAlerts.queryCurrentStatus({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(okStatus.status).toBe('ready')
    if (okStatus.status === 'ready') {
      expect(okStatus.data.syncStatus).toBe('ok')
      expect(okStatus.data.alerts).toHaveLength(1)
      expect(okStatus.data.alerts[0]?.state).toBe('acknowledged')
      expect(okStatus.data.alerts[0]?.stateSequence).toBe(2)
    }

    // Multi-source isolation: another sourceSystem reusing alertId 'ALERT-1' preserves independent stateSequence & snapshot
    const otherSourceAlert = refAlerts.emitStatusUpdate({
      sourceSystem: 'lis-branch-b',
      alertId: 'ALERT-1',
      patientId: 'patient-2',
      diagnosticReportId: 'RPT-B1',
      diagnosticReportVersion: 1,
      state: 'raised',
      stateSequence: 1,
      severity: 'critical',
      summaryZh: '分院血钾 6.6 mmol/L',
      readOnly: true,
    })
    expect(otherSourceAlert.applied).toBe('advance')
    const mainOnly = await refAlerts.queryCurrentStatus({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      sourceSystem: 'lis-alerts',
    })
    expect(mainOnly.status).toBe('ready')
    if (mainOnly.status === 'ready') {
      expect(mainOnly.data.alerts).toHaveLength(1)
      expect(mainOnly.data.alerts[0]?.patientId).toBe('patient-1')
      expect(mainOnly.data.alerts[0]?.state).toBe('acknowledged')
    }

    // Heartbeat stops -> syncStatus transitions to `interrupted`
    refAlerts.setHeartbeatInterrupted(true)
    currentNow = new Date('2026-12-08T10:02:00Z')
    const interruptedStatus = await refAlerts.queryCurrentStatus({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(interruptedStatus.status).toBe('ready')
    if (interruptedStatus.status === 'ready') {
      expect(interruptedStatus.data.syncStatus).toBe('interrupted')
    }
  })

  it('enforces outbound write contracts: charge-capture sends nothing by default; external-clinical-write covers capabilities, 4-state submit, deterministic idempotency key, and original-key receipt lookup', async () => {
    const sampleCharge = {
      idempotencyKey: buildDeterministicIdempotencyKey(['charge', 'enc-1', 'item-1', 'v1']),
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      encounterId: 'enc-1',
      action: 'charge' as const,
      items: [
        {
          sourceItemId: 'item-1',
          itemCode: 'LAB-CBC',
          itemName: '血常规',
          quantity: 1,
          unitPriceFen: 2500,
          amountFen: 2500,
        },
      ],
      occurredAt: '2026-12-08T10:00:00Z',
    }

    // charge-capture sends NOTHING by default across internal, unconnected, and reference adapters
    const internalCharge = createInternalChargeCaptureProvider()
    expect(internalCharge.isEmissionEnabled()).toBe(false)
    expect(await internalCharge.submitCharge(sampleCharge)).toMatchObject({
      status: 'unsupported',
      provider: 'internal',
    })

    const unconnectedCharge = createUnconnectedChargeCaptureProvider()
    expect(unconnectedCharge.isEmissionEnabled()).toBe(false)
    expect(await unconnectedCharge.submitCharge(sampleCharge)).toMatchObject({
      status: 'unsupported',
      provider: 'unconnected',
    })

    const refCharge = createReferenceChargeCaptureAdapter()
    expect(refCharge.isEmissionEnabled()).toBe(false)
    expect(await refCharge.submitCharge(sampleCharge)).toMatchObject({
      status: 'unsupported',
      provider: 'external-adapter',
    })
    expect(refCharge.listSubmittedCharges()).toHaveLength(0)

    // Explicitly enabled reference charge-capture: ambiguous timeout -> reconciliation-frozen -> lookupReceipt by original key
    refCharge.setEmissionEnabled(true)
    refCharge.faults.enqueueFault('submitCharge', { kind: 'ambiguous-write-committed' })
    const ambiguousCharge = await refCharge.submitCharge(sampleCharge)
    expect(ambiguousCharge).toMatchObject({
      status: 'unknown',
      idempotencyKey: sampleCharge.idempotencyKey,
      reconciliationState: 'reconciliation-frozen',
      mustLookupByOriginalKey: true,
    })
    const reconciledCharge = await refCharge.lookupReceipt({ idempotencyKey: sampleCharge.idempotencyKey })
    expect(reconciledCharge).toMatchObject({
      status: 'found',
      idempotencyKey: sampleCharge.idempotencyKey,
      submitStatus: 'submitted',
      reconciliationState: 'reconciled',
    })

    // Settling a pending charge as `submitted` without explicit receipt ID assigns one, lists it, and replays cleanly on retry
    const pendingCharge = {
      ...sampleCharge,
      idempotencyKey: buildDeterministicIdempotencyKey(['charge', 'enc-1', 'item-2', 'v1']),
    }
    refCharge.faults.enqueueFault('submitCharge', { kind: 'ambiguous-write-pending' })
    expect(await refCharge.submitCharge(pendingCharge)).toMatchObject({
      status: 'unknown',
      reconciliationState: 'reconciliation-frozen',
    })
    refCharge.settlePendingReceipt(pendingCharge.idempotencyKey, { submitStatus: 'submitted' })
    const settledChargeReceipt = await refCharge.lookupReceipt({ idempotencyKey: pendingCharge.idempotencyKey })
    expect(settledChargeReceipt.status).toBe('found')
    if (settledChargeReceipt.status === 'found') {
      expect(settledChargeReceipt.externalReceiptId).toMatch(/^ext-charge-settled-\d+$/)
      expect(refCharge.listSubmittedCharges().some(c => c.idempotencyKey === pendingCharge.idempotencyKey)).toBe(true)
      expect(await refCharge.submitCharge(pendingCharge)).toMatchObject({
        status: 'submitted',
        externalReceiptId: settledChargeReceipt.externalReceiptId,
        replayed: true,
      })
    }

    // external-clinical-write: capabilities, 4-state submit (submitted / rejected / unknown / unsupported), receipt lookup with downstream status, and monotonic status-stream push + handshake
    const unconnectedWrite = createUnconnectedExternalClinicalWriteProvider()
    expect(await unconnectedWrite.getCapabilities()).toMatchObject({
      provider: 'unconnected',
      supportedWriteKinds: [],
      supportsStatusPush: false,
      readOnly: true,
    })
    expect(await unconnectedWrite.handshake({ sourceSystem: 'hospital-his' })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })
    expect(await unconnectedWrite.pollStatusUpdates({ sourceSystem: 'hospital-his' })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })
    await expect(unconnectedWrite.handshake({ sourceSystem: '   ' })).rejects.toThrow()
    await expect(unconnectedWrite.pollStatusUpdates({ sourceSystem: 'hospital-his', fromSequence: 9, toSequence: 2 })).rejects.toThrow()

    // Built-in `internal` helper defaults `supportsStatusPush` to `false`: handshake & pollStatusUpdates return `unconnected`
    const internalWriteNoPush = createInternalExternalClinicalWriteProvider({
      supportedWriteKinds: ['clinical-note-draft'],
      now: () => new Date('2026-12-08T10:05:00Z'),
    })
    expect(await internalWriteNoPush.getCapabilities()).toMatchObject({
      provider: 'internal',
      supportedWriteKinds: ['clinical-note-draft'],
      supportsReceiptLookup: true,
      supportsStatusPush: false,
    })
    const internalWriteKey = buildDeterministicIdempotencyKey(['internal-cs', 'cs-0', 'step', '0'])
    expect(await internalWriteNoPush.submitCommand({
      idempotencyKey: internalWriteKey,
      changesetId: 'cs-0',
      stepIndex: 0,
      writeKind: 'clinical-note-draft',
      patientId: 'patient-1',
      expectedVersion: 1,
      approvedByActorId: 'actor-doc-1',
      approvedAt: '2026-12-08T10:05:00Z',
      payload: { note: '门诊初诊病历草稿' },
    })).toMatchObject({ status: 'submitted', provider: 'internal' })
    // Enforces expectedVersion concurrency when supportsExpectedVersion is advertised (1 -> 2)
    const internalWriteStaleKey = buildDeterministicIdempotencyKey(['internal-cs', 'cs-0', 'step', '1-stale'])
    expect(await internalWriteNoPush.submitCommand({
      idempotencyKey: internalWriteStaleKey,
      changesetId: 'cs-0',
      stepIndex: 1,
      writeKind: 'clinical-note-draft',
      patientId: 'patient-1',
      expectedVersion: 1,
      approvedByActorId: 'actor-doc-1',
      approvedAt: '2026-12-08T10:05:30Z',
      payload: { note: '并发陈旧版本病历草稿' },
    })).toMatchObject({ status: 'rejected', provider: 'internal', rejectionCode: 'EXPECTED_VERSION_MISMATCH' })
    const internalWriteFreshKey = buildDeterministicIdempotencyKey(['internal-cs', 'cs-0', 'step', '1-fresh'])
    expect(await internalWriteNoPush.submitCommand({
      idempotencyKey: internalWriteFreshKey,
      changesetId: 'cs-0',
      stepIndex: 1,
      writeKind: 'clinical-note-draft',
      patientId: 'patient-1',
      expectedVersion: 2,
      approvedByActorId: 'actor-doc-1',
      approvedAt: '2026-12-08T10:05:45Z',
      payload: { note: '最新期望版本病历草稿' },
    })).toMatchObject({ status: 'submitted', provider: 'internal' })
    expect(await internalWriteNoPush.lookupReceipt({ idempotencyKey: internalWriteKey })).toMatchObject({
      status: 'found',
      provider: 'internal',
      submitStatus: 'submitted',
      downstreamStatus: { status: 'accepted', stateSequence: 1 },
    })
    expect(await internalWriteNoPush.handshake({ sourceSystem: 'clinmesh-internal' })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })
    expect(await internalWriteNoPush.pollStatusUpdates({ sourceSystem: 'clinmesh-internal' })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })

    // Built-in `internal` helper with `supportsStatusPush: true` supports handshake & filters events strictly by `sourceSystem`
    const internalWriteWithPush = createInternalExternalClinicalWriteProvider({
      supportedWriteKinds: ['clinical-note-draft'],
      supportsStatusPush: true,
      now: () => new Date('2026-12-08T10:05:00Z'),
    })
    expect(await internalWriteWithPush.submitCommand({
      idempotencyKey: internalWriteKey,
      changesetId: 'cs-0',
      stepIndex: 0,
      writeKind: 'clinical-note-draft',
      patientId: 'patient-1',
      approvedByActorId: 'actor-doc-1',
      approvedAt: '2026-12-08T10:05:00Z',
      payload: { note: '门诊初诊病历草稿' },
    })).toMatchObject({ status: 'submitted', provider: 'internal' })
    expect(await internalWriteWithPush.handshake({ sourceSystem: 'clinmesh-internal' })).toMatchObject({
      status: 'ready',
      provider: 'internal',
      sourceSystem: 'clinmesh-internal',
      subscriptionStatus: 'active',
      latestSequence: 1,
    })
    const internalPolled = await internalWriteWithPush.pollStatusUpdates({ sourceSystem: 'clinmesh-internal' })
    expect(internalPolled.status).toBe('ready')
    if (internalPolled.status === 'ready') {
      expect(internalPolled.events).toHaveLength(1)
      expect(internalPolled.events[0]?.eventKind).toBe('status')
    }
    const internalPolledWrongSource = await internalWriteWithPush.pollStatusUpdates({ sourceSystem: 'other-his' })
    expect(internalPolledWrongSource).toMatchObject({
      status: 'ready',
      provider: 'internal',
      sourceSystem: 'other-his',
      events: [],
      hasMore: false,
    })

    const refWrite = createReferenceExternalClinicalWriteAdapter({
      sourceSystem: 'hospital-his-write',
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft'],
      supportsRevision: false,
      supportsStatusPush: true,
      now: () => new Date('2026-12-08T10:10:00Z'),
    })
    expect(await refWrite.getCapabilities()).toMatchObject({
      provider: 'external-adapter',
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft'],
      supportsRevision: false,
      supportsReceiptLookup: true,
      supportsStatusPush: true,
    })
    expect(await refWrite.handshake({ sourceSystem: 'hospital-his-write', cursorToken: 'seq:0' })).toMatchObject({
      status: 'ready',
      provider: 'external-adapter',
      sourceSystem: 'hospital-his-write',
      subscriptionStatus: 'active',
      supportsFetchById: false,
      supportsSequenceBackfill: true,
      cursorToken: 'seq:0',
    })
    await expect(refWrite.handshake({ sourceSystem: '' })).rejects.toThrow()
    refWrite.faults.enqueueFault('handshake', { kind: 'timeout' })
    expect(await refWrite.handshake({ sourceSystem: 'hospital-his-write' })).toMatchObject({
      status: 'unknown',
      errorCode: 'timeout',
      retryable: true,
    })
    refWrite.setHeartbeatInterrupted(true)
    expect(await refWrite.handshake({ sourceSystem: 'hospital-his-write' })).toMatchObject({
      status: 'ready',
      subscriptionStatus: 'suspended',
    })
    refWrite.setHeartbeatInterrupted(false)
    refWrite.setCapabilities({ supportsStatusPush: false })
    expect(await refWrite.handshake({ sourceSystem: 'hospital-his-write' })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })
    expect(await refWrite.pollStatusUpdates({ sourceSystem: 'hospital-his-write' })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })
    refWrite.setCapabilities({ supportsStatusPush: true })

    const key1 = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '0'])
    const baseCmd = {
      idempotencyKey: key1,
      changesetId: 'cs-1',
      stepIndex: 0,
      writeKind: 'medication-order-draft' as const,
      patientId: 'patient-1',
      expectedVersion: 1,
      approvedByActorId: 'actor-doc-1',
      approvedAt: '2026-12-08T10:10:00Z',
      payload: { drugCode: 'ASP-100', dose: '100mg qd' },
    }
    refWrite.setExpectedVersionForPatient('patient-1', 1)

    // State 1: submitted + idempotent replay + initial downstreamStatus = accepted
    const submitted = await refWrite.submitCommand(baseCmd)
    expect(submitted).toMatchObject({ status: 'submitted', idempotencyKey: key1 })
    const replayed = await refWrite.submitCommand(baseCmd)
    expect(replayed).toMatchObject({ status: 'submitted', idempotencyKey: key1, replayed: true })
    expect(await refWrite.lookupReceipt({ idempotencyKey: key1 })).toMatchObject({
      status: 'found',
      submitStatus: 'submitted',
      downstreamStatus: { status: 'accepted', stateSequence: 1 },
    })

    // Post-submission downstream status: hospital pharmacist returns prescription with reason, actor & timestamp
    const returnedTransition = refWrite.returnSubmission(key1, {
      returnReason: '处方剂量超出肾功能不全安全上限，请调整后重开',
      returnedBy: '审方药师（门诊西药房）',
      returnedByKind: 'role',
      returnedAt: '2026-12-08T10:15:00Z',
    })
    expect(returnedTransition.applied).toBe('advance')
    expect(await refWrite.lookupReceipt({ idempotencyKey: key1 })).toMatchObject({
      status: 'found',
      idempotencyKey: key1,
      submitStatus: 'submitted',
      downstreamStatus: {
        status: 'returned',
        stateSequence: 2,
        returnReason: '处方剂量超出肾功能不全安全上限，请调整后重开',
        returnedBy: '审方药师（门诊西药房）',
        returnedByKind: 'role',
        returnedAt: '2026-12-08T10:15:00Z',
      },
    })

    // Monotonic status-stream semantics: duplicate or regressed lower stateSequence NEVER rolls back downstreamStatus
    const duplicateReturned = refWrite.transitionDownstreamStatus(key1, {
      status: 'returned',
      stateSequence: 2,
      updatedAt: '2026-12-08T10:15:30Z',
      returnReason: '重复推送',
      returnedBy: '审方药师（门诊西药房）',
      returnedAt: '2026-12-08T10:15:30Z',
    })
    expect(duplicateReturned.applied).toBe('duplicate')

    const regressedAccepted = refWrite.transitionDownstreamStatus(key1, {
      status: 'accepted',
      stateSequence: 1,
      updatedAt: '2026-12-08T10:10:00Z',
    })
    expect(regressedAccepted.applied).toBe('regressed')

    const receiptAfterRegressed = await refWrite.lookupReceipt({ idempotencyKey: key1 })
    expect(receiptAfterRegressed).toMatchObject({
      status: 'found',
      downstreamStatus: {
        status: 'returned',
        stateSequence: 2,
        returnReason: '处方剂量超出肾功能不全安全上限，请调整后重开',
      },
    })

    // Executing department can also cancel or complete downstream with higher stateSequence
    const completedTransition = refWrite.transitionDownstreamStatus(key1, {
      status: 'completed',
      stateSequence: 3,
      updatedAt: '2026-12-08T10:30:00Z',
      detail: '调整后已完成发药执行',
    })
    expect(completedTransition.applied).toBe('advance')
    expect(await refWrite.lookupReceipt({ idempotencyKey: key1 })).toMatchObject({
      status: 'found',
      downstreamStatus: {
        status: 'completed',
        stateSequence: 3,
        detail: '调整后已完成发药执行',
      },
    })

    // Status push stream (`pollStatusUpdates`) delivers monotonic status envelopes and supports heartbeat
    refWrite.emitStatusHeartbeat('2026-12-08T10:31:00Z')
    const statusStreamPage = await refWrite.pollStatusUpdates({ sourceSystem: 'hospital-his-write' })
    expect(statusStreamPage.status).toBe('ready')
    if (statusStreamPage.status === 'ready') {
      expect(statusStreamPage.events.filter(e => e.eventKind === 'status').map(e => e.stateSequence)).toEqual([
        1, 2, 2, 1, 3,
      ])
      expect(statusStreamPage.events.some(e => e.eventKind === 'heartbeat')).toBe(true)
    }

    // State 2: rejected (same idempotency key with mutated payload OR stale expectedVersion)
    const keyConflict = await refWrite.submitCommand({
      ...baseCmd,
      payload: { drugCode: 'CLOP-75', dose: '75mg qd' },
    })
    expect(keyConflict).toMatchObject({
      status: 'rejected',
      rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
      retryable: false,
    })

    const keyVersionConflict = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '1'])
    const versionConflict = await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyVersionConflict,
      stepIndex: 1,
      expectedVersion: 1, // current version advanced to 2 after key1 succeeded
    })
    expect(versionConflict).toMatchObject({
      status: 'rejected',
      rejectionCode: 'EXPECTED_VERSION_MISMATCH',
    })

    // State 3: unknown (timeout -> reconciliation-frozen -> lookupReceipt by ORIGINAL key -> later returned by executing department)
    const keyAmbiguous = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '2'])
    refWrite.faults.enqueueFault('submitCommand', { kind: 'ambiguous-write-pending' })
    const unknownSubmit = await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyAmbiguous,
      stepIndex: 2,
      writeKind: 'diagnostic-request-draft',
      expectedVersion: 2,
    })
    expect(unknownSubmit).toMatchObject({
      status: 'unknown',
      idempotencyKey: keyAmbiguous,
      reconciliationState: 'reconciliation-frozen',
      mustLookupByOriginalKey: true,
    })
    expect(await refWrite.lookupReceipt({ idempotencyKey: keyAmbiguous })).toMatchObject({
      status: 'pending',
      reconciliationState: 'reconciliation-frozen',
    })
    refWrite.settlePendingReceipt(keyAmbiguous, {
      submitStatus: 'submitted',
      externalReceiptId: 'HIS-REQ-777',
    })
    // Settling the pending write advanced patient-1's version from 2 -> 3: stale v2 is rejected, fresh v3 succeeds!
    const keyStaleAfterSettle = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '2b'])
    expect(await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyStaleAfterSettle,
      stepIndex: 21,
      expectedVersion: 2,
    })).toMatchObject({ status: 'rejected', rejectionCode: 'EXPECTED_VERSION_MISMATCH' })

    // `ambiguous-write-committed` ALSO advances tracked version immediately (3 -> 4)
    const keyAmbiguousCommitted = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '2c'])
    refWrite.faults.enqueueFault('submitCommand', { kind: 'ambiguous-write-committed' })
    expect(await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyAmbiguousCommitted,
      stepIndex: 22,
      expectedVersion: 3,
    })).toMatchObject({ status: 'unknown', reconciliationState: 'reconciliation-frozen' })
    expect(await refWrite.lookupReceipt({ idempotencyKey: keyAmbiguousCommitted })).toMatchObject({
      status: 'found',
      submitStatus: 'submitted',
    })
    const keyAfterCommitted = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '2d'])
    expect(await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyAfterCommitted,
      stepIndex: 23,
      expectedVersion: 3, // stale now that ambiguous-write-committed advanced 3 -> 4
    })).toMatchObject({ status: 'rejected', rejectionCode: 'EXPECTED_VERSION_MISMATCH' })
    const keyAfterCommittedValid = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '2e'])
    expect(await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyAfterCommittedValid,
      stepIndex: 24,
      expectedVersion: 4,
    })).toMatchObject({ status: 'submitted' })
    expect(await refWrite.lookupReceipt({ idempotencyKey: keyAmbiguous })).toMatchObject({
      status: 'found',
      submitStatus: 'submitted',
      externalReceiptId: 'HIS-REQ-777',
      reconciliationState: 'reconciled',
      downstreamStatus: { status: 'accepted', stateSequence: 1 },
    })
    // Executing department refuses the submitted diagnostic request -> returned with system attribution
    refWrite.returnSubmission(keyAmbiguous, {
      returnReason: '放射科退单：患者肾功能不全禁忌增强 CT 造影剂',
      returnedBy: 'RIS-EXEC-DEPT',
      returnedByKind: 'system',
      returnedAt: '2026-12-08T10:40:00Z',
    })
    expect(await refWrite.lookupReceipt({ idempotencyKey: keyAmbiguous })).toMatchObject({
      status: 'found',
      submitStatus: 'submitted',
      externalReceiptId: 'HIS-REQ-777',
      downstreamStatus: {
        status: 'returned',
        stateSequence: 2,
        returnReason: '放射科退单：患者肾功能不全禁忌增强 CT 造影剂',
        returnedBy: 'RIS-EXEC-DEPT',
        returnedByKind: 'system',
        returnedAt: '2026-12-08T10:40:00Z',
      },
    })
    // And cancelled downstream status is also supported
    refWrite.transitionDownstreamStatus(keyAmbiguous, {
      status: 'cancelled',
      stateSequence: 3,
      updatedAt: '2026-12-08T10:45:00Z',
      reason: '临床医生已撤回申请单',
    })
    expect(await refWrite.lookupReceipt({ idempotencyKey: keyAmbiguous })).toMatchObject({
      status: 'found',
      downstreamStatus: {
        status: 'cancelled',
        stateSequence: 3,
        reason: '临床医生已撤回申请单',
      },
    })

    // State 4: unsupported (writeKind not supported or revision requested when supportsRevision=false)
    const keyUnsupported = buildDeterministicIdempotencyKey(['changeset', 'cs-1', 'step', '3'])
    expect(await refWrite.submitCommand({
      ...baseCmd,
      idempotencyKey: keyUnsupported,
      stepIndex: 3,
      writeKind: 'clinical-note-draft',
      expectedVersion: 2,
    })).toMatchObject({ status: 'unsupported', idempotencyKey: keyUnsupported })
  })

  it('enforces outbound-notification contracts on patient-channel (idempotent dispatch, outbound calls, asymmetric callback signing/rotation, and signature failure rejection)', async () => {
    const unconnected = createUnconnectedPatientChannelProvider()
    expect(await unconnected.sendNotification({
      notificationId: 'n-1',
      idempotencyKey: 'outbox:evt-1',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      channel: 'sms',
      templateCode: 'FOLLOWUP_REMINDER',
      title: '复诊提醒',
      bodySummary: '请按期复查血常规',
    })).toMatchObject({ status: 'unconnected' })

    const internalChannel = createInternalPatientChannelProvider({
      callbackHmacSecret: 'internal-secret',
      now: () => new Date('2026-12-08T10:00:00Z'),
    })
    const internalAccepted = await internalChannel.sendNotification({
      notificationId: 'n-1',
      idempotencyKey: 'outbox:evt-1',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      channel: 'internal-inbox',
      templateCode: 'FOLLOWUP_REMINDER',
      title: '复诊提醒',
      bodySummary: '请按期复查血常规',
    })
    expect(internalAccepted).toMatchObject({ status: 'accepted', provider: 'internal' })

    let currentNow = new Date('2026-12-08T10:00:00Z')
    const refChannel = createReferencePatientChannelAdapter({ now: () => currentNow })

    // Outbound notification + outbound call idempotency & fault handling
    const notif = await refChannel.sendNotification({
      notificationId: 'n-2',
      idempotencyKey: 'outbox:evt-2',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      templateCode: 'RESULT_READY',
      title: '报告已出',
      bodySummary: '您的检验报告已发布',
    })
    expect(notif).toMatchObject({ status: 'accepted', provider: 'external-adapter', deliveryState: 'queued' })
    const notifReplay = await refChannel.sendNotification({
      notificationId: 'n-2',
      idempotencyKey: 'outbox:evt-2',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      templateCode: 'RESULT_READY',
      title: '报告已出',
      bodySummary: '您的检验报告已发布',
    })
    expect(notifReplay).toMatchObject({
      status: 'accepted',
      provider: 'external-adapter',
      deliveryState: 'queued',
      replayed: true,
    })
    refChannel.setDeliveryState('outbox:evt-2', 'delivered')
    const notifAfterDelivered = await refChannel.sendNotification({
      notificationId: 'n-2',
      idempotencyKey: 'outbox:evt-2',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      templateCode: 'RESULT_READY',
      title: '报告已出',
      bodySummary: '您的检验报告已发布',
    })
    expect(notifAfterDelivered).toMatchObject({
      status: 'accepted',
      deliveryState: 'delivered',
      replayed: true,
    })
    refChannel.setDeliveryState('outbox:evt-2', 'failed')
    const notifAfterFailed = await refChannel.sendNotification({
      notificationId: 'n-2',
      idempotencyKey: 'outbox:evt-2',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      templateCode: 'RESULT_READY',
      title: '报告已出',
      bodySummary: '您的检验报告已发布',
    })
    expect(notifAfterFailed).toMatchObject({
      status: 'accepted',
      deliveryState: 'failed',
      replayed: true,
    })
    const call = await refChannel.initiateOutboundCall({
      callId: 'c-1',
      idempotencyKey: 'outbox:call-1',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      scriptCode: 'POST_DISCHARGE_DAY7',
    })
    expect(call).toMatchObject({ status: 'accepted', provider: 'external-adapter', deliveryState: 'queued' })
    expect(await refChannel.initiateOutboundCall({
      callId: 'c-1',
      idempotencyKey: 'outbox:call-1',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      scriptCode: 'POST_DISCHARGE_DAY7',
    })).toMatchObject({ status: 'accepted', deliveryState: 'queued', replayed: true })

    // Inbound callback signature verification (Ed25519 default + key rotation + tampering + expiry)
    const rawBody = JSON.stringify({
      sourceSystem: 'wechat-hospital',
      callbackId: 'cb-100',
      clientSubmissionId: 'sub:patient-1:bp-1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      callbackKind: 'questionnaire-submission',
      patientSupplied: true,
      sequence: 1,
      submittedAt: '2026-12-08T10:00:00Z',
      content: { systolicMmHg: 128, diastolicMmHg: 78 },
    })
    const timestampHeader = '2026-12-08T10:00:00Z'
    const validSig = refChannel.signCallback({ rawBody, timestampHeader })

    const verified = await refChannel.verifyInboundCallbackSignature({
      sourceSystem: 'wechat-hospital',
      rawBody,
      signatureHeader: validSig,
      timestampHeader,
      keyId: refChannel.defaultKeyId,
    })
    expect(verified).toMatchObject({ valid: true, algorithm: 'ed25519' })
    const parsed = refChannel.parseVerifiedCallback({
      sourceSystem: 'wechat-hospital',
      rawBody,
      verification: verified,
    })
    expect(parsed).toMatchObject({
      status: 'parsed',
      payload: { callbackId: 'cb-100', patientSupplied: true },
    })

    // Key rotation via new Ed25519 keyId
    const rotated = generateKeyPairSync('ed25519')
    refChannel.registerSigningKey({
      keyId: 'ref-ed25519-k2',
      algorithm: 'ed25519',
      publicKey: rotated.publicKey,
      privateKey: rotated.privateKey,
    })
    const rotatedSig = refChannel.signCallback({ rawBody, timestampHeader, keyId: 'ref-ed25519-k2' })
    expect(await refChannel.verifyInboundCallbackSignature({
      sourceSystem: 'wechat-hospital',
      rawBody,
      signatureHeader: rotatedSig,
      timestampHeader,
      keyId: 'ref-ed25519-k2',
    })).toMatchObject({ valid: true, keyId: 'ref-ed25519-k2' })

    // Tampered body -> signature-invalid -> parseVerifiedCallback rejects cleanly
    const invalidSig = await refChannel.verifyInboundCallbackSignature({
      sourceSystem: 'wechat-hospital',
      rawBody: `${rawBody} `,
      signatureHeader: validSig,
      timestampHeader,
      keyId: refChannel.defaultKeyId,
    })
    expect(invalidSig).toMatchObject({ valid: false, reasonCode: 'signature-invalid' })
    expect(refChannel.parseVerifiedCallback({
      sourceSystem: 'wechat-hospital',
      rawBody,
      verification: invalidSig,
    })).toMatchObject({ status: 'rejected', failureKind: 'signature-invalid' })

    // Unknown keyId and expired timestamp rejected
    expect(await refChannel.verifyInboundCallbackSignature({
      sourceSystem: 'wechat-hospital',
      rawBody,
      signatureHeader: validSig,
      timestampHeader,
      keyId: 'nonexistent-key',
    })).toMatchObject({ valid: false, reasonCode: 'unknown-key' })

    currentNow = new Date('2026-12-08T10:15:00Z')
    expect(await refChannel.verifyInboundCallbackSignature({
      sourceSystem: 'wechat-hospital',
      rawBody,
      signatureHeader: validSig,
      timestampHeader,
      keyId: refChannel.defaultKeyId,
      maxClockSkewSeconds: 60,
    })).toMatchObject({ valid: false, reasonCode: 'timestamp-expired' })
  })

  it('wires internal providers only from implementing modules, fills remaining ports via kernel post-link unconnected defaults, and gives slice-injected external adapters precedence', async () => {
    // Part A: specialist-lite slice WITHOUT pharmacy/diagnostics/billing -> NO cross-module fallbacks;
    // kernel fills disabled modules' capability ports with generic `unconnected` providers after `link()`.
    const sliceDbA = await makeTempDbPath('clinmesh-w2-10-slice-builtin-')
    const sliceA = await createClinMeshRuntime({
      ...baseRuntimeOptions(sliceDbA),
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'outpatient',
          'agent-runtime',
        ],
      },
    })
    cleanups.push(() => sliceA.close())

    const resolveAnyCapabilityPort = (
      slice: { resolvePort<T>(token: PortToken<T>): T },
      portKey: CapabilityPortKey,
    ): { readonly portKey: string; readonly provider: string } => {
      const token = CAPABILITY_PORT_TOKENS[portKey] as PortToken<{ readonly portKey: string; readonly provider: string }>
      return slice.resolvePort(token)
    }

    // All 11 narrow ports are registered and resolvable from the single kernel registry!
    for (const portKey of CAPABILITY_PORT_KEYS) {
      const resolved = resolveAnyCapabilityPort(sliceA, portKey)
      expect(resolved.portKey).toBe(portKey)
    }

    const registeredMetaA = new Map(
      sliceA.moduleHost.ports.listRegistered().map(entry => [entry.id, entry.providerModuleId]),
    )
    // Enabled implementing modules register ONLY their own real `internal` capabilities:
    expect(registeredMetaA.get('staff-identity')).toBe('identity')
    expect(registeredMetaA.get('external-evidence-source')).toBe('clinical-evidence')
    expect(registeredMetaA.get('patient-encounter-feed')).toBe('outpatient')
    // `external-clinical-write` and `patient-channel` are NOT auto-registered as RAM stubs by `outpatient`
    // and fall through cleanly to kernel `unconnected` defaults unless externally bound;
    // disabled implementing modules (pharmacy, diagnostics, billing) also resolve via kernel post-link `unconnected` defaults:
    expect(registeredMetaA.get('external-clinical-write')).toBe('kernel')
    expect(registeredMetaA.get('patient-channel')).toBe('kernel')
    expect(sliceA.resolvePort(EXTERNAL_CLINICAL_WRITE_PORT).provider).toBe('unconnected')
    expect(sliceA.resolvePort(PATIENT_CHANNEL_PORT).provider).toBe('unconnected')
    expect(registeredMetaA.get('medication-list')).toBe('kernel')
    expect(registeredMetaA.get('service-request-feed')).toBe('kernel')
    expect(registeredMetaA.get('diagnostic-report-feed')).toBe('kernel')
    expect(registeredMetaA.get('critical-alert-status')).toBe('kernel')
    expect(registeredMetaA.get('payment-gate-policy')).toBe('kernel')
    expect(registeredMetaA.get('charge-capture')).toBe('kernel')

    // With pharmacy disabled, medication-list MUST return `unconnected`, NEVER `[]`
    const medPortA = sliceA.resolvePort(MEDICATION_LIST_PORT)
    expect(medPortA.provider).toBe('unconnected')
    const medResA = await medPortA.queryActiveMedications({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })
    expect(medResA.status).toBe('unconnected')

    // With billing disabled and no injected external adapter, payment-gate-policy & charge-capture are kernel `unconnected`
    const gatePortA = sliceA.resolvePort(PAYMENT_GATE_POLICY_PORT)
    expect(gatePortA.provider).toBe('unconnected')
    expect(await gatePortA.evaluatePaymentGate({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })).toMatchObject({ status: 'unconnected', provider: 'unconnected' })
    expect(sliceA.resolvePort(CHARGE_CAPTURE_PORT).provider).toBe('unconnected')
    expect(sliceA.resolvePort(CHARGE_CAPTURE_PORT).isEmissionEnabled()).toBe(false)

    // staff-identity resolves seeded internal accounts
    const staffPortA = sliceA.resolvePort(STAFF_IDENTITY_PORT)
    expect(staffPortA.provider).toBe('internal')
    const staffResA = await staffPortA.resolveStaffIdentity({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      email: 'doctor@demo.clinmesh.local',
    })
    expect(staffResA.status).toBe('ready')
    if (staffResA.status === 'ready') {
      expect(staffResA.data.matched).toBe(true)
      expect(staffResA.data.staff?.active).toBe(true)
      expect(staffResA.data.staff?.actorId).toBe('actor-outpatient-doctor')
    }

    // Part A2: When billing, diagnostics, and pharmacy ARE enabled, each registers its own `internal` capabilities
    const sliceDbFull = await makeTempDbPath('clinmesh-w2-10-slice-implementers-')
    const sliceFull = await createClinMeshRuntime({
      ...baseRuntimeOptions(sliceDbFull),
      assembly: {
        capabilityScope: 'full-hospital',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'billing',
          'clinical-evidence',
          'cds',
          'diagnostics',
          'outpatient',
          'pharmacy',
        ],
      },
    })
    cleanups.push(() => sliceFull.close())

    const registeredMetaFull = new Map(
      sliceFull.moduleHost.ports.listRegistered().map(entry => [entry.id, entry.providerModuleId]),
    )
    expect(registeredMetaFull.get('staff-identity')).toBe('identity')
    expect(registeredMetaFull.get('patient-encounter-feed')).toBe('outpatient')
    expect(registeredMetaFull.get('service-request-feed')).toBe('diagnostics')
    expect(registeredMetaFull.get('diagnostic-report-feed')).toBe('diagnostics')
    expect(registeredMetaFull.get('critical-alert-status')).toBe('diagnostics')
    expect(registeredMetaFull.get('medication-list')).toBe('pharmacy')
    expect(registeredMetaFull.get('payment-gate-policy')).toBe('billing')
    expect(registeredMetaFull.get('charge-capture')).toBe('billing')
    expect(registeredMetaFull.get('external-evidence-source')).toBe('clinical-evidence')
    // Even with `outpatient` enabled, `external-clinical-write` and `patient-channel` resolve to kernel `unconnected` by default
    expect(registeredMetaFull.get('external-clinical-write')).toBe('kernel')
    expect(registeredMetaFull.get('patient-channel')).toBe('kernel')

    for (const portKey of CAPABILITY_PORT_KEYS) {
      const resolved = resolveAnyCapabilityPort(sliceFull, portKey)
      const expectedProvider =
        portKey === 'external-clinical-write' || portKey === 'patient-channel'
          ? 'unconnected'
          : 'internal'
      expect(resolved.provider, portKey).toBe(expectedProvider)
    }
    expect(await sliceFull.resolvePort(PAYMENT_GATE_POLICY_PORT).evaluatePaymentGate({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-1',
    })).toMatchObject({
      status: 'ready',
      provider: 'internal',
      data: { policy: 'external', gateDecision: 'pass', requiresLocalPayment: false },
    })
    expect(sliceFull.resolvePort(CHARGE_CAPTURE_PORT).isEmissionEnabled()).toBe(false)

    // Explicit `unconnected` capabilityBinding suppresses internal registration so kernel provides generic `unconnected`
    const sliceDbUnconnected = await makeTempDbPath('clinmesh-w2-10-slice-unconnected-binding-')
    const sliceUnconnected = await createClinMeshRuntime({
      ...baseRuntimeOptions(sliceDbUnconnected),
      assembly: {
        capabilityScope: 'specialist-lite',
        capabilityBindings: {
          'external-evidence-source': {
            provider: 'unconnected',
            accessLevel: 'L0.5-upload',
            sourceLabelZh: '未接入',
          },
          'staff-identity': {
            provider: 'unconnected',
            accessLevel: 'L0.5-upload',
            sourceLabelZh: '未接入',
          },
        },
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'cds', 'agent-runtime'],
      },
    })
    cleanups.push(() => sliceUnconnected.close())
    const registeredMetaUnconnected = new Map(
      sliceUnconnected.moduleHost.ports.listRegistered().map(entry => [entry.id, entry.providerModuleId]),
    )
    expect(sliceUnconnected.resolvePort(EXTERNAL_EVIDENCE_SOURCE_PORT).provider).toBe('unconnected')
    expect(registeredMetaUnconnected.get('external-evidence-source')).toBe('kernel')
    expect(sliceUnconnected.resolvePort(STAFF_IDENTITY_PORT).provider).toBe('unconnected')
    expect(registeredMetaUnconnected.get('staff-identity')).toBe('kernel')

    // Part B: P-02 minimal slice (no outpatient/inpatient/pharmacy/diagnostics/billing) -> all 11 ports still resolve cleanly via kernel post-link defaults
    const sliceDbP02 = await makeTempDbPath('clinmesh-w2-10-slice-p02-')
    const sliceP02 = await createClinMeshRuntime({
      ...baseRuntimeOptions(sliceDbP02),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'cds', 'agent-runtime'],
      },
    })
    cleanups.push(() => sliceP02.close())
    const registeredMetaP02 = new Map(
      sliceP02.moduleHost.ports.listRegistered().map(entry => [entry.id, entry.providerModuleId]),
    )
    for (const portKey of CAPABILITY_PORT_KEYS) {
      const resolved = resolveAnyCapabilityPort(sliceP02, portKey)
      expect(resolved.portKey).toBe(portKey)
    }
    expect(registeredMetaP02.get('staff-identity')).toBe('identity')
    expect(registeredMetaP02.get('external-evidence-source')).toBe('clinical-evidence')
    for (const kernelFilledKey of [
      'patient-encounter-feed',
      'service-request-feed',
      'diagnostic-report-feed',
      'critical-alert-status',
      'medication-list',
      'payment-gate-policy',
      'charge-capture',
      'external-clinical-write',
      'patient-channel',
    ] as const) {
      expect(registeredMetaP02.get(kernelFilledKey)).toBe('kernel')
      expect(resolveAnyCapabilityPort(sliceP02, kernelFilledKey).provider).toBe('unconnected')
    }

    // Part C: Inject ALL 11 programmable reference external adapters via slice overload `externalPorts` (takes precedence over internal & kernel defaults)
    const sliceDbExt = await makeTempDbPath('clinmesh-w2-10-slice-external-')
    const suite = createReferenceNarrowPortAdapterSuite()
    suite.medicationList.setPatientMedications('patient-99', [
      {
        medicationOrderId: 'ext-rx-99',
        sourceSystem: 'hospital-pharmacy',
        sourceOrigin: 'external-his',
        medicationCode: 'ATORV-20',
        medicationDisplay: '阿托伐他汀 20mg',
        status: 'active',
      },
    ])

    const sliceExt = await createClinMeshRuntime({
      ...baseRuntimeOptions(sliceDbExt),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'outpatient',
          'agent-runtime',
        ],
        externalPorts: suite.bindings,
      },
    })
    cleanups.push(() => sliceExt.close())

    for (const [token, expectedAdapter] of [
      [STAFF_IDENTITY_PORT, suite.staffIdentity],
      [PATIENT_ENCOUNTER_FEED_PORT, suite.patientEncounterFeed],
      [SERVICE_REQUEST_FEED_PORT, suite.serviceRequestFeed],
      [DIAGNOSTIC_REPORT_FEED_PORT, suite.diagnosticReportFeed],
      [CRITICAL_ALERT_STATUS_PORT, suite.criticalAlertStatus],
      [MEDICATION_LIST_PORT, suite.medicationList],
      [PAYMENT_GATE_POLICY_PORT, suite.paymentGatePolicy],
      [CHARGE_CAPTURE_PORT, suite.chargeCapture],
      [EXTERNAL_CLINICAL_WRITE_PORT, suite.externalClinicalWrite],
      [EXTERNAL_EVIDENCE_SOURCE_PORT, suite.externalEvidenceSource],
      [PATIENT_CHANNEL_PORT, suite.patientChannel],
    ] as const) {
      const resolved = sliceExt.resolvePort(token as PortToken<object>)
      expect(isCapabilityPortInstrumented(resolved), token.id).toBe(true)
      expect(getUnderlyingCapabilityPort(resolved), token.id).toBe(expectedAdapter)
    }

    const injectedMeds = await sliceExt.resolvePort(MEDICATION_LIST_PORT).queryActiveMedications({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-99',
    })
    expect(injectedMeds.status).toBe('ready')
    if (injectedMeds.status === 'ready') {
      expect(injectedMeds.provider).toBe('external-adapter')
      expect(injectedMeds.data.medications).toHaveLength(1)
      expect(injectedMeds.data.medications[0]?.medicationOrderId).toBe('ext-rx-99')
    }
  }, 45_000)

  it('uses stable monotonic change sequences across all internal feed/status providers so creations and amendments are never missed after checkpointing', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-10-monotonic-feeds-')
    const runtime = await createClinMeshRuntime(baseRuntimeOptions(dbPath))
    cleanups.push(() => runtime.close())

    const active = new WorkspaceRepository(runtime.database).listActiveWorkspaceEpochs()[0]!
    const scope = { workspaceId: active.workspaceId, epoch: active.epoch }
    const patient = runtime.fhir.create(scope, {
      resourceType: 'Patient',
      id: 'pat-seq-test',
      active: true,
      name: [{ text: '序列号测试患者' }],
    })
    const enc1 = runtime.fhir.create(scope, {
      resourceType: 'Encounter',
      id: 'enc-seq-1',
      status: 'in-progress',
      subject: { reference: `Patient/${patient.id}` },
    })
    const sr1 = runtime.fhir.create(scope, {
      resourceType: 'ServiceRequest',
      id: 'sr-seq-1',
      status: 'active',
      intent: 'order',
      code: { concept: { coding: [{ code: 'CBC', display: '血常规' }], text: '血常规' } },
      subject: { reference: `Patient/${patient.id}` },
      encounter: { reference: `Encounter/${enc1.id}` },
      authoredOn: '2026-12-08T08:00:00.000Z',
    })
    const rep1 = runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-seq-1',
      status: 'final',
      code: { coding: [{ code: 'LAB-CRIT', display: '心肌酶' }], text: '心肌酶' },
      subject: { reference: `Patient/${patient.id}` },
      encounter: { reference: `Encounter/${enc1.id}` },
      basedOn: [{ reference: `ServiceRequest/${sr1.id}` }],
      issued: '2026-12-08T08:10:00.000Z',
      conclusion: '危急值：肌钙蛋白 I 明显升高',
    })

    const encounterPort = runtime.moduleHost.ports.resolve(PATIENT_ENCOUNTER_FEED_PORT)
    const srPort = runtime.moduleHost.ports.resolve(SERVICE_REQUEST_FEED_PORT)
    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    const criticalPort = runtime.moduleHost.ports.resolve(CRITICAL_ALERT_STATUS_PORT)

    const encInitial = await encounterPort.pullEvents({ sourceSystem: 'internal-his' })
    const srInitial = await srPort.pullEvents({ sourceSystem: 'internal-lis' })
    const repInitial = await reportPort.pullEvents({ sourceSystem: 'internal-lis' })
    const critInitial = await criticalPort.pollStatusUpdates({ sourceSystem: 'internal-lis' })

    expect(encInitial.status).toBe('ready')
    expect(srInitial.status).toBe('ready')
    expect(repInitial.status).toBe('ready')
    expect(critInitial.status).toBe('ready')
    if (
      encInitial.status !== 'ready'
      || srInitial.status !== 'ready'
      || repInitial.status !== 'ready'
      || critInitial.status !== 'ready'
    ) {
      throw new Error('Expected all internal feed/status providers to be ready')
    }

    const encCheckpoint = encInitial.latestSequence!
    const srCheckpoint = srInitial.latestSequence!
    const repCheckpoint = repInitial.latestSequence!
    const critCheckpoint = critInitial.latestSequence!

    // Now create new records AND amend the previously consumed records (v1 -> v2)
    runtime.fhir.create(scope, {
      resourceType: 'Encounter',
      id: 'enc-seq-2',
      status: 'in-progress',
      subject: { reference: `Patient/${patient.id}` },
    })
    runtime.fhir.update(scope, {
      ...enc1,
      status: 'completed',
    }, '1')

    runtime.fhir.create(scope, {
      resourceType: 'ServiceRequest',
      id: 'sr-seq-2',
      status: 'active',
      intent: 'order',
      code: { concept: { coding: [{ code: 'BMP', display: '电解质' }], text: '电解质' } },
      subject: { reference: `Patient/${patient.id}` },
      encounter: { reference: `Encounter/${enc1.id}` },
      authoredOn: '2026-12-08T08:20:00.000Z',
    })
    runtime.fhir.update(scope, {
      ...sr1,
      status: 'completed',
    }, '1')

    runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-seq-2',
      status: 'final',
      code: { coding: [{ code: 'LAB-K', display: '血钾' }], text: '血钾' },
      subject: { reference: `Patient/${patient.id}` },
      encounter: { reference: `Encounter/${enc1.id}` },
      issued: '2026-12-08T08:25:00.000Z',
      conclusion: '危急值：血清钾 6.8 mmol/L',
    })
    runtime.fhir.update(scope, {
      ...rep1,
      status: 'amended',
      issued: '2026-12-08T08:30:00.000Z',
      conclusion: '危急值修订：复查肌钙蛋白 I 仍显著升高',
    }, '1')

    // Resume from checkpoints: MUST deliver both the new creations and v2 amendments with strictly higher sequences, never re-delivering prior items
    const encDelta = await encounterPort.pullEvents({ sourceSystem: 'internal-his', afterSequence: encCheckpoint })
    const srDelta = await srPort.pullEvents({ sourceSystem: 'internal-lis', afterSequence: srCheckpoint })
    const repDelta = await reportPort.pullEvents({ sourceSystem: 'internal-lis', afterSequence: repCheckpoint })
    const critDelta = await criticalPort.pollStatusUpdates({ sourceSystem: 'internal-lis', afterSequence: critCheckpoint })

    expect(encDelta.status).toBe('ready')
    expect(srDelta.status).toBe('ready')
    expect(repDelta.status).toBe('ready')
    expect(critDelta.status).toBe('ready')
    if (
      encDelta.status !== 'ready'
      || srDelta.status !== 'ready'
      || repDelta.status !== 'ready'
      || critDelta.status !== 'ready'
    ) {
      throw new Error('Expected delta pulls to be ready')
    }

    const encEventItems = encDelta.events.filter(e => e.eventKind === 'event')
    expect(encEventItems.map(e => `${e.payload.externalEncounterId}:v${e.revision?.sourceRevision}`)).toEqual([
      'enc-seq-2:v1',
      'enc-seq-1:v2',
    ])
    // Feed-local sequences are dense and gap-free even when other resource types were written in between
    expect(encEventItems.map(e => e.sequence)).toEqual([encCheckpoint + 1, encCheckpoint + 2])
    expect(detectInboundSequenceGap(encCheckpoint, encEventItems[0]!.sequence)).toEqual({ kind: 'contiguous' })
    expect(detectInboundSequenceGap(encEventItems[0]!.sequence, encEventItems[1]!.sequence)).toEqual({ kind: 'contiguous' })

    const srEventItems = srDelta.events.filter(e => e.eventKind === 'event')
    expect(srEventItems.map(e => `${e.payload.placerOrderNo}:v${e.revision?.sourceRevision}`)).toEqual([
      'sr-seq-2:v1',
      'sr-seq-1:v2',
    ])
    expect(srEventItems.map(e => e.sequence)).toEqual([srCheckpoint + 1, srCheckpoint + 2])
    expect(detectInboundSequenceGap(srCheckpoint, srEventItems[0]!.sequence)).toEqual({ kind: 'contiguous' })

    const repEventItems = repDelta.events.filter(e => e.eventKind === 'event')
    expect(repEventItems.map(e => `${e.payload.fillerReportNo}:v${e.revision?.sourceRevision}:${e.payload.reportStatus}`)).toEqual([
      'rep-seq-2:v1:final',
      'rep-seq-1:v2:amended',
    ])
    expect(repEventItems.map(e => e.sequence)).toEqual([repCheckpoint + 1, repCheckpoint + 2])
    expect(detectInboundSequenceGap(repCheckpoint, repEventItems[0]!.sequence)).toEqual({ kind: 'contiguous' })
    expect(repEventItems[1]?.revision?.postFinalRevision).toBe(true)

    const critStatusItems = critDelta.events.filter(e => e.eventKind === 'status')
    expect(critStatusItems.map(e => `${e.payload.diagnosticReportId}:v${e.stateSequence}`)).toEqual([
      'rep-seq-2:v1',
      'rep-seq-1:v2',
    ])
    expect(critStatusItems.map(e => e.streamSequence)).toEqual([critCheckpoint + 1, critCheckpoint + 2])
    expect(detectInboundSequenceGap(critCheckpoint, critStatusItems[0]!.streamSequence)).toEqual({ kind: 'contiguous' })

    // Backfill by [fromSequence, toSequence] returns the exact immutable historical snapshot
    const rep1V1Seq = repInitial.events.find(e => e.eventKind === 'event' && e.payload.fillerReportNo === 'rep-seq-1')!.sequence
    const backfill = await reportPort.pullEvents({
      sourceSystem: 'internal-lis',
      fromSequence: rep1V1Seq,
      toSequence: rep1V1Seq,
    })
    expect(backfill.status).toBe('ready')
    if (backfill.status === 'ready') {
      const backfillEvent = backfill.events[0]
      expect(backfill.events).toHaveLength(1)
      expect(backfillEvent?.eventKind).toBe('event')
      if (backfillEvent?.eventKind === 'event') {
        expect(backfillEvent.payload.fillerReportNo).toBe('rep-seq-1')
        expect(backfillEvent.revision?.sourceRevision).toBe('1')
        expect(backfillEvent.payload.reportStatus).toBe('final')
      }
    }

    // Preserve real diagnostic categories (imaging, pathology, examination) in both ServiceRequest & DiagnosticReport feeds
    const catCheckpointSr = srDelta.latestSequence!
    const catCheckpointRep = repDelta.latestSequence!
    runtime.fhir.create(scope, {
      resourceType: 'ServiceRequest',
      id: 'sr-cat-img',
      status: 'active',
      intent: 'order',
      category: [{ coding: [{ code: '363679005', display: 'Imaging', system: 'http://snomed.info/sct' }] }],
      code: { concept: { coding: [{ code: 'CT-CHEST', display: '胸部 CT', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] } },
      subject: { reference: `Patient/${patient.id}` },
      authoredOn: '2026-12-08T09:00:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'ServiceRequest',
      id: 'sr-cat-path',
      status: 'active',
      intent: 'order',
      category: [{ coding: [{ code: 'SP', display: 'Surgical Pathology', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { concept: { coding: [{ code: 'PATH-BIOPSY', display: '活检病理', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/pathology-service' }] } },
      subject: { reference: `Patient/${patient.id}` },
      authoredOn: '2026-12-08T09:01:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'ServiceRequest',
      id: 'sr-cat-exam',
      status: 'active',
      intent: 'order',
      category: [{ coding: [{ code: '363679005', display: 'Examination', system: 'http://snomed.info/sct' }] }],
      code: { concept: { coding: [{ code: 'ECG-12', display: '十二导联心电图', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/examination-service' }] } },
      subject: { reference: `Patient/${patient.id}` },
      authoredOn: '2026-12-08T09:02:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-cat-img',
      status: 'final',
      category: [{ coding: [{ code: 'RAD', display: 'Radiology', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'CT-CHEST', display: '胸部 CT', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T09:10:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-cat-path',
      status: 'final',
      category: [{ coding: [{ code: 'SP', display: 'Surgical Pathology', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'PATH-BIOPSY', display: '活检病理', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/pathology-service' }] },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T09:11:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-cat-exam',
      status: 'final',
      code: { coding: [{ code: 'ECG-12', display: '十二导联心电图', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/examination-service' }] },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T09:12:00.000Z',
    })

    const srCatPull = await srPort.pullEvents({ sourceSystem: 'internal-ris', afterSequence: catCheckpointSr })
    const repCatPull = await reportPort.pullEvents({ sourceSystem: 'internal-ris', afterSequence: catCheckpointRep })
    expect(srCatPull.status).toBe('ready')
    expect(repCatPull.status).toBe('ready')
    if (srCatPull.status === 'ready' && repCatPull.status === 'ready') {
      const srCats = srCatPull.events.filter(e => e.eventKind === 'event').map(e => `${e.payload.placerOrderNo}:${e.payload.category}`)
      expect(srCats).toEqual(['sr-cat-img:imaging', 'sr-cat-path:pathology', 'sr-cat-exam:examination'])
      const repCats = repCatPull.events.filter(e => e.eventKind === 'event').map(e => `${e.payload.fillerReportNo}:${e.payload.category}`)
      expect(repCats).toEqual(['rep-cat-img:imaging', 'rep-cat-path:pathology', 'rep-cat-exam:examination'])
    }

    // Populate structured observations from DiagnosticReport.result references in both pullEvents() and fetchById()
    const obsCheckpoint = repCatPull.status === 'ready' ? repCatPull.latestSequence! : catCheckpointRep
    const obsTroponin = runtime.fhir.create(scope, {
      resourceType: 'Observation',
      id: 'obs-trop-1',
      status: 'final',
      code: {
        coding: [{ system: 'http://loinc.org', code: '49563-0', display: '高敏肌钙蛋白 I' }],
        text: '高敏肌钙蛋白 I',
      },
      subject: { reference: `Patient/${patient.id}` },
      valueQuantity: { value: 148.5, unit: 'ng/L' },
      interpretation: [{ coding: [{ code: 'HH', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
      referenceRange: [{ low: { value: 0, unit: 'ng/L' }, high: { value: 19.8, unit: 'ng/L' }, text: '0-19.8 ng/L' }],
    })
    const obsNote = runtime.fhir.create(scope, {
      resourceType: 'Observation',
      id: 'obs-qual-1',
      status: 'final',
      code: {
        coding: [{ system: 'http://loinc.org', code: 'QUAL-1', display: '标本外观' }],
        text: '标本外观',
      },
      subject: { reference: `Patient/${patient.id}` },
      valueString: '清亮无溶血',
    })
    runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-with-obs',
      status: 'final',
      category: [{ coding: [{ code: 'LAB', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'LAB-TROP', display: '心肌损伤标志物' }], text: '心肌损伤标志物' },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T09:20:00.000Z',
      result: [
        { reference: `Observation/${obsTroponin.id}` },
        { reference: `Observation/${obsNote.id}` },
      ],
    })

    const obsPull = await reportPort.pullEvents({ sourceSystem: 'internal-lis', afterSequence: obsCheckpoint })
    expect(obsPull.status).toBe('ready')
    if (obsPull.status === 'ready') {
      const ev = obsPull.events.find(e => e.eventKind === 'event' && e.payload.fillerReportNo === 'rep-with-obs')
      expect(ev?.eventKind).toBe('event')
      if (ev?.eventKind === 'event') {
        expect(ev.payload.observations).toEqual([
          {
            observationId: 'obs-trop-1',
            codeSystem: 'http://loinc.org',
            code: '49563-0',
            display: '高敏肌钙蛋白 I',
            valueQuantity: { value: 148.5, unit: 'ng/L' },
            interpretation: 'HH',
            referenceRangeText: '0-19.8 ng/L',
            status: 'final',
          },
          {
            observationId: 'obs-qual-1',
            codeSystem: 'http://loinc.org',
            code: 'QUAL-1',
            display: '标本外观',
            valueString: '清亮无溶血',
            status: 'final',
          },
        ])
      }
    }

    const obsFetch = await reportPort.fetchById({ sourceSystem: 'internal-lis', sourceId: 'rep-with-obs' })
    expect(obsFetch.status).toBe('found')
    if (obsFetch.status === 'found') {
      expect(obsFetch.payload.observations).toHaveLength(2)
      expect(obsFetch.payload.observations[0]).toMatchObject({
        observationId: 'obs-trop-1',
        code: '49563-0',
        valueQuantity: { value: 148.5, unit: 'ng/L' },
        interpretation: 'HH',
        referenceRangeText: '0-19.8 ng/L',
      })
    }

    // Cursor-based continuation (`cursorToken` without `afterSequence`) advances through pages across internal & reference feeds
    const page1 = await reportPort.pullEvents({ sourceSystem: 'internal-lis', limit: 2 })
    expect(page1.status).toBe('ready')
    if (page1.status === 'ready') {
      expect(page1.events).toHaveLength(2)
      expect(page1.hasMore).toBe(true)
      expect(page1.nextCursorToken).toMatch(/^seq:\d+$/)
      const page2 = await reportPort.pullEvents({
        sourceSystem: 'internal-lis',
        cursorToken: page1.nextCursorToken,
        limit: 2,
      })
      expect(page2.status).toBe('ready')
      if (page2.status === 'ready') {
        expect(page2.events.length).toBeGreaterThan(0)
        expect(page2.events[0]!.sequence).toBe(page1.events[1]!.sequence + 1)
      }
    }
    await expect(reportPort.pullEvents({
      sourceSystem: 'internal-lis',
      cursorToken: 'not-a-valid-cursor',
    })).rejects.toThrow(/cursorToken/)

    // Reference adapter cursor continuation
    const refReport = createReferenceDiagnosticReportFeedAdapter({
      defaultSourceSystem: 'his-lis',
    })
    refReport.emitReportRevision({
      action: 'create',
      sourceRevision: 'rev-1',
      payload: {
        sourceSystem: 'his-lis',
        fillerReportNo: 'R-CUR-1',
        externalPatientId: 'P-1',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
    })
    refReport.emitReportRevision({
      action: 'create',
      sourceRevision: 'rev-1',
      payload: {
        sourceSystem: 'his-lis',
        fillerReportNo: 'R-CUR-2',
        externalPatientId: 'P-1',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
    })
    const refPage1 = await refReport.pullEvents({ sourceSystem: 'his-lis', limit: 1 })
    expect(refPage1.status).toBe('ready')
    if (refPage1.status === 'ready') {
      expect(refPage1.hasMore).toBe(true)
      const refPage2 = await refReport.pullEvents({
        sourceSystem: 'his-lis',
        cursorToken: refPage1.nextCursorToken,
        limit: 1,
      })
      expect(refPage2.status).toBe('ready')
      if (refPage2.status === 'ready') {
        expect(refPage2.hasMore).toBe(false)
        expect(refPage2.events).toHaveLength(1)
        expect(refPage2.events[0]?.eventKind).toBe('event')
        if (refPage2.events[0]?.eventKind === 'event') {
          expect(refPage2.events[0].payload.fillerReportNo).toBe('R-CUR-2')
        }
      }
    }
  }, 30_000)

  it('reads all FHIR records beyond the 100-item page cap and resolves referenced Medication identities', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-10-full-pagination-')
    const runtime = await createClinMeshRuntime(baseRuntimeOptions(dbPath))
    cleanups.push(() => runtime.close())

    const active = new WorkspaceRepository(runtime.database).listActiveWorkspaceEpochs()[0]!
    const scope = { workspaceId: active.workspaceId, epoch: active.epoch }
    const patient = runtime.fhir.create(scope, {
      resourceType: 'Patient',
      id: 'pat-many-meds',
      active: true,
      name: [{ text: '多条医嘱分页测试患者' }],
    })

    // 1 older active MedicationRequest using medication.reference (same shape as OutpatientPrescriptionService / InpatientOrders)
    runtime.fhir.create(scope, {
      resourceType: 'Medication',
      id: 'med-ref-aspirin',
      status: 'active',
      code: {
        coding: [{ code: 'DRUG-ASPIRIN-100', display: '阿司匹林肠溶片 100mg' }],
        text: '阿司匹林肠溶片 100mg',
      },
    })
    runtime.fhir.create(scope, {
      resourceType: 'MedicationRequest',
      id: 'med-older-active',
      status: 'active',
      intent: 'order',
      subject: { reference: `Patient/${patient.id}` },
      medication: {
        reference: {
          reference: 'Medication/med-ref-aspirin',
          display: '阿司匹林肠溶片 100mg',
        },
      },
      authoredOn: '2026-12-01T08:00:00.000Z',
    })
    for (let i = 1; i <= 105; i += 1) {
      runtime.fhir.create(scope, {
        resourceType: 'MedicationRequest',
        id: `med-stopped-${String(i).padStart(3, '0')}`,
        status: 'stopped',
        intent: 'order',
        subject: { reference: `Patient/${patient.id}` },
        medication: { concept: { coding: [{ code: `STOP-${i}`, display: `历史停用药物 ${i}` }] } },
        authoredOn: '2026-12-08T08:00:00.000Z',
      })
    }

    // Completed temporary inpatient medication order & unsigned draft prescription MUST be excluded from active default snapshot
    runtime.fhir.create(scope, {
      resourceType: 'MedicationRequest',
      id: 'med-completed-temp',
      status: 'completed',
      intent: 'order',
      subject: { reference: `Patient/${patient.id}` },
      medication: { concept: { coding: [{ code: 'TEMP-DONE', display: '已执行临时医嘱' }] } },
      authoredOn: '2026-12-08T09:00:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'MedicationRequest',
      id: 'med-unsigned-draft',
      status: 'draft',
      intent: 'order',
      subject: { reference: `Patient/${patient.id}` },
      medication: { concept: { coding: [{ code: 'DRAFT-RX', display: '未签发处方草稿' }] } },
      authoredOn: '2026-12-08T09:05:00.000Z',
    })
    runtime.fhir.create(scope, {
      resourceType: 'MedicationRequest',
      id: 'med-ended-order',
      status: 'ended',
      intent: 'order',
      subject: { reference: `Patient/${patient.id}` },
      medication: { concept: { coding: [{ code: 'ENDED-RX', display: '已结束长期医嘱' }] } },
      authoredOn: '2026-12-08T09:10:00.000Z',
    })

    const medPort = runtime.moduleHost.ports.resolve(MEDICATION_LIST_PORT)
    const activeOnly = await medPort.queryActiveMedications({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: patient.id,
      includeStopped: false,
    })
    expect(activeOnly.status).toBe('ready')
    if (activeOnly.status === 'ready') {
      expect(activeOnly.data.medications).toHaveLength(1)
      expect(activeOnly.data.medications[0]).toMatchObject({
        medicationOrderId: 'med-older-active',
        medicationCode: 'DRUG-ASPIRIN-100',
        medicationDisplay: '阿司匹林肠溶片 100mg',
      })
    }

    const withStopped = await medPort.queryActiveMedications({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: patient.id,
      includeStopped: true,
    })
    expect(withStopped.status).toBe('ready')
    if (withStopped.status === 'ready') {
      // 1 active + 105 stopped + 1 completed + 1 ended (mapped to completed) = 108; unsigned draft is ALWAYS excluded
      expect(withStopped.data.medications).toHaveLength(108)
      expect(withStopped.data.medications.some(m => m.medicationOrderId === 'med-unsigned-draft')).toBe(false)
      expect(withStopped.data.medications.find(m => m.medicationOrderId === 'med-ended-order')?.status).toBe('completed')
    }

    // Internal provider explicitly rejects unsupported historical `asOf` queries rather than mislabeling current state
    expect(await medPort.queryActiveMedications({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: patient.id,
      asOf: '2026-12-02T00:00:00.000Z',
    })).toMatchObject({
      status: 'unknown',
      provider: 'internal',
      errorCode: 'invalid-response',
      retryable: false,
    })

    // Reference medication-list adapter honors `asOf` when timestamps exist and fails closed when timestamps are missing
    const refTimedMeds = createReferenceMedicationListAdapter({
      initialByPatient: {
        'pat-hist': [
          {
            medicationOrderId: 'rx-stopped-later',
            sourceSystem: 'his-rx',
            sourceOrigin: 'external-his',
            medicationCode: 'WARF-3',
            medicationDisplay: '华法林 3mg',
            status: 'stopped',
            authoredOn: '2026-12-01T08:00:00.000Z',
            stoppedAt: '2026-12-05T08:00:00.000Z',
          },
          {
            medicationOrderId: 'rx-completed-temp',
            sourceSystem: 'his-rx',
            sourceOrigin: 'external-his',
            medicationCode: 'FURO-20',
            medicationDisplay: '呋塞米注射液 20mg（临时已执行）',
            status: 'completed',
            authoredOn: '2026-12-01T09:00:00.000Z',
            stoppedAt: '2026-12-01T10:00:00.000Z',
          },
          {
            medicationOrderId: 'rx-created-later',
            sourceSystem: 'his-rx',
            sourceOrigin: 'external-his',
            medicationCode: 'ASP-100',
            medicationDisplay: '阿司匹林 100mg',
            status: 'active',
            authoredOn: '2026-12-06T08:00:00.000Z',
          },
        ],
      },
    })
    // Current default snapshot excludes completed temporary orders as well as stopped orders
    const refCurrentActive = await refTimedMeds.queryActiveMedications({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: 'pat-hist',
    })
    expect(refCurrentActive.status).toBe('ready')
    if (refCurrentActive.status === 'ready') {
      expect(refCurrentActive.data.medications.map(m => m.medicationOrderId)).toEqual(['rx-created-later'])
    }
    const histSnapshot = await refTimedMeds.queryActiveMedications({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: 'pat-hist',
      asOf: '2026-12-03T00:00:00.000Z',
    })
    expect(histSnapshot.status).toBe('ready')
    if (histSnapshot.status === 'ready') {
      expect(histSnapshot.data.authoritativeAsOf).toBe('2026-12-03T00:00:00.000Z')
      expect(histSnapshot.data.medications.map(m => `${m.medicationOrderId}:${m.status}`)).toEqual([
        'rx-stopped-later:active',
      ])
    }
    refTimedMeds.setPatientMedications('pat-hist-missing', [
      {
        medicationOrderId: 'rx-no-timestamps',
        sourceSystem: 'his-rx',
        sourceOrigin: 'external-his',
        medicationCode: 'MET-500',
        medicationDisplay: '二甲双胍 500mg',
        status: 'active',
      },
    ])
    expect(await refTimedMeds.queryActiveMedications({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: 'pat-hist-missing',
      asOf: '2026-12-03T00:00:00.000Z',
    })).toMatchObject({
      status: 'unknown',
      provider: 'external-adapter',
      errorCode: 'invalid-response',
      retryable: false,
    })

    // 1 older critical DiagnosticReport followed by 105 newer non-critical DiagnosticReports (106 total > 100)
    runtime.fhir.create(scope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-older-critical',
      status: 'final',
      code: { coding: [{ code: 'LAB-OLD-CRIT', display: '历史危急检验' }], text: '历史危急检验' },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-01T09:00:00.000Z',
      conclusion: '危急值：低血糖 1.9 mmol/L',
    })
    for (let i = 1; i <= 105; i += 1) {
      runtime.fhir.create(scope, {
        resourceType: 'DiagnosticReport',
        id: `rep-routine-${String(i).padStart(3, '0')}`,
        status: 'final',
        code: { coding: [{ code: `LAB-NORM-${i}`, display: '常规检验' }], text: '常规检验' },
        subject: { reference: `Patient/${patient.id}` },
        issued: '2026-12-08T09:00:00.000Z',
        conclusion: '未见明显异常',
      })
    }

    const criticalPort = runtime.moduleHost.ports.resolve(CRITICAL_ALERT_STATUS_PORT)
    const currentCritical = await criticalPort.queryCurrentStatus({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      patientId: patient.id,
    })
    expect(currentCritical.status).toBe('ready')
    if (currentCritical.status === 'ready') {
      expect(currentCritical.data.alerts.map(a => a.diagnosticReportId)).toEqual(['rep-older-critical'])
    }
  }, 30_000)

  it('derives structured lab critical alerts, projects application report-correction lineage, and binds multi-workspace feed scopes explicitly', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-10-critical-lineage-scope-')
    const runtime = await createClinMeshRuntime(baseRuntimeOptions(dbPath))
    cleanups.push(() => runtime.close())

    const workspaces = new WorkspaceRepository(runtime.database)
    const primary = workspaces.listActiveWorkspaceEpochs()[0]!
    const primaryScope = { workspaceId: primary.workspaceId, epoch: primary.epoch }

    // 1. Structured critical observation (`laboratory-critical-value` extension) with neutral conclusion
    const patient = runtime.fhir.create(primaryScope, {
      resourceType: 'Patient',
      id: 'pat-struct-crit',
      active: true,
      name: [{ text: '结构化危急值与修订测试患者' }],
    })
    const obsCritV1 = runtime.fhir.create(primaryScope, {
      resourceType: 'Observation',
      id: 'obs-k-crit-v1',
      status: 'final',
      code: {
        coding: [{ system: 'http://loinc.org', code: '2823-3', display: '血清钾' }],
        text: '血清钾',
      },
      subject: { reference: `Patient/${patient.id}` },
      valueQuantity: { value: 6.9, unit: 'mmol/L' },
      extension: [
        {
          url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/laboratory-critical-value',
          valueBoolean: true,
        },
      ],
    })
    const repRoot = runtime.fhir.create(primaryScope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-lineage-root',
      status: 'final',
      category: [{ coding: [{ code: 'LAB', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'BMP', display: '电解质' }], text: '电解质' },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T08:00:00.000Z',
      conclusion: '本报告为 ClinMesh 合成检验结果，仅用于仿真。',
      result: [{ reference: `Observation/${obsCritV1.id}` }],
    })

    const criticalPort = runtime.moduleHost.ports.resolve(CRITICAL_ALERT_STATUS_PORT)
    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    const srPort = runtime.moduleHost.ports.resolve(SERVICE_REQUEST_FEED_PORT)
    const encounterPort = runtime.moduleHost.ports.resolve(PATIENT_ENCOUNTER_FEED_PORT)

    const currentBeforeCorrection = await criticalPort.queryCurrentStatus({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
    })
    expect(currentBeforeCorrection.status).toBe('ready')
    if (currentBeforeCorrection.status === 'ready') {
      expect(currentBeforeCorrection.data.alerts).toHaveLength(1)
      expect(currentBeforeCorrection.data.alerts[0]).toMatchObject({
        alertId: `internal-alert:${repRoot.id}`,
        diagnosticReportId: repRoot.id,
        diagnosticReportVersion: 1,
        state: 'raised',
        severity: 'critical',
      })
      expect(currentBeforeCorrection.data.alerts[0]!.summaryZh).toContain('血清钾 6.9 mmol/L')
    }

    const pollBeforeCorrection = await criticalPort.pollStatusUpdates({ sourceSystem: 'internal-lis' })
    expect(pollBeforeCorrection.status).toBe('ready')
    if (pollBeforeCorrection.status === 'ready') {
      const matched = pollBeforeCorrection.events.find(
        e => e.eventKind === 'status' && e.payload.diagnosticReportId === repRoot.id,
      )
      expect(matched?.eventKind).toBe('status')
      if (matched?.eventKind === 'status') {
        expect(matched.payload.summaryZh).toContain('血清钾 6.9 mmol/L')
      }
    }

    // 2. Application-level report correction (`laboratory_report_revision` creates a new FHIR DiagnosticReport)
    const departmentRow = runtime.database.driver.prepare(
      'SELECT item_id FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? LIMIT 1',
    ).get(primaryScope.workspaceId, primaryScope.epoch) as { item_id: string } | undefined
    const scenarioRunRow = runtime.database.driver.prepare(
      'SELECT scenario_run_id FROM scenario_run WHERE workspace_id = ? AND epoch = ? LIMIT 1',
    ).get(primaryScope.workspaceId, primaryScope.epoch) as { scenario_run_id: string } | undefined
    expect(departmentRow).toBeDefined()
    expect(scenarioRunRow).toBeDefined()
    const lineageCaseId = 'case-lineage-1'
    runtime.database.driver.prepare(`
      INSERT INTO outpatient_case (
        workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id, encounter_id,
        account_id, department_id, location_id, initial_task_id, status, version, arrived_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'reg-lineage-1', 'enc-lineage-1', 'acc-lineage-1', ?, 'loc-lineage-1', 'task-init-lineage-1', 'first-visit', 1, '2026-12-08T08:00:00.000Z', '2026-12-08T08:00:00.000Z')
    `).run(
      primaryScope.workspaceId,
      primaryScope.epoch,
      lineageCaseId,
      scenarioRunRow!.scenario_run_id,
      patient.id,
      departmentRow!.item_id,
    )
    runtime.database.driver.prepare(`
      INSERT INTO clinical_request_context (
        workspace_id, epoch, case_id, outpatient_case_id, patient_id, encounter_id
      ) VALUES (?, ?, ?, ?, ?, 'enc-lineage-1')
    `).run(
      primaryScope.workspaceId,
      primaryScope.epoch,
      lineageCaseId,
      lineageCaseId,
      patient.id,
    )

    const obsCritV2 = runtime.fhir.create(primaryScope, {
      resourceType: 'Observation',
      id: 'obs-k-crit-v2',
      status: 'final',
      code: {
        coding: [{ system: 'http://loinc.org', code: '2823-3', display: '血清钾' }],
        text: '血清钾',
      },
      subject: { reference: `Patient/${patient.id}` },
      valueQuantity: { value: 7.2, unit: 'mmol/L' },
      interpretation: [
        { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', code: 'HH' }] },
      ],
    })
    const repCorrected = runtime.fhir.create(primaryScope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-lineage-v2',
      status: 'final',
      category: [{ coding: [{ code: 'LAB', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'BMP', display: '电解质' }], text: '电解质' },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T08:15:00.000Z',
      conclusion: '本报告为复测更正后的合成检验结果。',
      result: [{ reference: `Observation/${obsCritV2.id}` }],
    })
    runtime.database.driver.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, reference_json,
        indication_code, service_request_id, execution_task_id, diagnostic_report_id,
        status, version, authored_by, authored_at, reported_at
      ) VALUES (?, ?, ?, ?, 'laboratory', 'lab-bmp', '{}', 'routine', ?, ?, ?, 'reported', 2, 'actor-doc', '2026-12-08T08:00:00.000Z', '2026-12-08T08:15:00.000Z')
    `).run(
      primaryScope.workspaceId,
      primaryScope.epoch,
      'lab-req-lineage-1',
      lineageCaseId,
      'sr-lineage-1',
      'task-lineage-1',
      repCorrected.id,
    )
    runtime.database.driver.prepare(`
      INSERT INTO laboratory_report_revision (
        workspace_id, epoch, revision_id, request_id, diagnostic_report_id,
        revision_of_diagnostic_report_id, provenance_id, reason, corrected_by, corrected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      primaryScope.workspaceId,
      primaryScope.epoch,
      'rev-lineage-1',
      'lab-req-lineage-1',
      repCorrected.id,
      repRoot.id,
      'prov-lineage-1',
      '标本复测更正血钾浓度',
      'actor-lab',
      '2026-12-08T08:15:00.000Z',
    )

    const lineagePull = await reportPort.pullEvents({ sourceSystem: 'internal-lis', limit: 200 })
    expect(lineagePull.status).toBe('ready')
    if (lineagePull.status === 'ready') {
      const rootEvents = lineagePull.events.filter(
        e => e.eventKind === 'event' && e.payload.fillerReportNo === repRoot.id,
      )
      expect(rootEvents).toHaveLength(2)
      expect(rootEvents[0]?.eventKind === 'event' ? {
        sourceRevision: rootEvents[0].revision?.sourceRevision,
        reportStatus: rootEvents[0].payload.reportStatus,
        postFinalRevision: rootEvents[0].revision?.postFinalRevision,
      } : undefined).toEqual({
        sourceRevision: '1',
        reportStatus: 'final',
        postFinalRevision: false,
      })
      expect(rootEvents[1]?.eventKind === 'event' ? {
        action: rootEvents[1].revision?.action,
        sourceRevision: rootEvents[1].revision?.sourceRevision,
        supersedesSourceRevision: rootEvents[1].revision?.supersedesSourceRevision,
        reportStatus: rootEvents[1].payload.reportStatus,
        postFinalRevision: rootEvents[1].revision?.postFinalRevision,
        value: rootEvents[1].payload.observations[0]?.valueQuantity?.value,
      } : undefined).toEqual({
        action: 'correct',
        sourceRevision: '2',
        supersedesSourceRevision: '1',
        reportStatus: 'corrected',
        postFinalRevision: true,
        value: 7.2,
      })
    }

    const authoritativeFetch = await reportPort.fetchById({
      sourceSystem: 'internal-lis',
      sourceId: repRoot.id,
    })
    expect(authoritativeFetch.status).toBe('found')
    if (authoritativeFetch.status === 'found') {
      expect(authoritativeFetch.sourceRevision).toBe('2')
      expect(authoritativeFetch.revision?.supersedesSourceRevision).toBe('1')
      expect(authoritativeFetch.revision?.postFinalRevision).toBe(true)
      expect(authoritativeFetch.payload.fillerReportNo).toBe(repRoot.id)
      expect(authoritativeFetch.payload.reportStatus).toBe('corrected')
      expect(authoritativeFetch.payload.observations[0]?.valueQuantity?.value).toBe(7.2)
    }

    // Current critical status keeps the SAME stable alertId across revisions so alertId-filtered queries resolve v2
    const currentAfterCorrection = await criticalPort.queryCurrentStatus({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
      alertId: `internal-alert:${repRoot.id}`,
    })
    expect(currentAfterCorrection.status).toBe('ready')
    if (currentAfterCorrection.status === 'ready') {
      expect(currentAfterCorrection.data.alerts).toHaveLength(1)
      expect(currentAfterCorrection.data.alerts[0]).toMatchObject({
        alertId: `internal-alert:${repRoot.id}`,
        diagnosticReportId: repRoot.id,
        diagnosticReportVersion: 2,
        stateSequence: 2,
      })
      expect(currentAfterCorrection.data.alerts[0]!.summaryZh).toContain('7.2 mmol/L')
    }

    // 2b. Correct report a second time (v3) to a NORMAL value -> stream emits terminal `cancelled` update and current status clears
    const obsNormalV3 = runtime.fhir.create(primaryScope, {
      resourceType: 'Observation',
      id: 'obs-k-normal-v3',
      status: 'final',
      code: {
        coding: [{ system: 'http://loinc.org', code: '2823-3', display: '血清钾' }],
        text: '血清钾',
      },
      subject: { reference: `Patient/${patient.id}` },
      valueQuantity: { value: 4.1, unit: 'mmol/L' },
    })
    const repNormalV3 = runtime.fhir.create(primaryScope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-lineage-v3',
      status: 'final',
      category: [{ coding: [{ code: 'LAB', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'BMP', display: '电解质' }], text: '电解质' },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T08:30:00.000Z',
      conclusion: '本报告为复测更正后的合成检验结果，指标在参考区间内。',
      result: [{ reference: `Observation/${obsNormalV3.id}` }],
    })
    runtime.database.driver.prepare(`
      INSERT INTO laboratory_report_revision (
        workspace_id, epoch, revision_id, request_id, diagnostic_report_id,
        revision_of_diagnostic_report_id, provenance_id, reason, corrected_by, corrected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      primaryScope.workspaceId,
      primaryScope.epoch,
      'rev-lineage-2',
      'lab-req-lineage-1',
      repNormalV3.id,
      repCorrected.id,
      'prov-lineage-2',
      '标本溶血复采后复测血钾恢复正常',
      'actor-lab',
      '2026-12-08T08:30:00.000Z',
    )

    const pollAfterNormalCorrection = await criticalPort.pollStatusUpdates({ sourceSystem: 'internal-lis', limit: 200 })
    expect(pollAfterNormalCorrection.status).toBe('ready')
    if (pollAfterNormalCorrection.status === 'ready') {
      const rootStream = pollAfterNormalCorrection.events
        .filter(e => e.eventKind === 'status')
        .filter(e => e.entityId === `internal-alert:${repRoot.id}`)
      expect(rootStream.map(e => `${e.payload.alertId}:${e.stateSequence}:${e.payload.state}`)).toEqual([
        `internal-alert:${repRoot.id}:1:raised`,
        `internal-alert:${repRoot.id}:2:raised`,
        `internal-alert:${repRoot.id}:3:cancelled`,
      ])
    }
    const currentAfterNormalCorrection = await criticalPort.queryCurrentStatus({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
    })
    expect(currentAfterNormalCorrection.status).toBe('ready')
    if (currentAfterNormalCorrection.status === 'ready') {
      expect(currentAfterNormalCorrection.data.alerts).toHaveLength(0)
    }

    // 2b-ii. Cancelling a critical DiagnosticReport while keeping its critical Observation reference maps to terminal `cancelled`
    const repToCancel = runtime.fhir.create(primaryScope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-crit-cancel',
      status: 'final',
      category: [{ coding: [{ code: 'LAB', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }] }],
      code: { coding: [{ code: 'BMP', display: '电解质' }], text: '电解质' },
      subject: { reference: `Patient/${patient.id}` },
      issued: '2026-12-08T08:40:00.000Z',
      conclusion: '本报告为 ClinMesh 合成检验结果，仅用于仿真。',
      result: [{ reference: `Observation/${obsCritV1.id}` }],
    })
    runtime.fhir.update(primaryScope, {
      ...repToCancel,
      status: 'cancelled',
      issued: '2026-12-08T08:45:00.000Z',
    }, '1')
    const pollAfterCancel = await criticalPort.pollStatusUpdates({ sourceSystem: 'internal-lis', limit: 200 })
    expect(pollAfterCancel.status).toBe('ready')
    if (pollAfterCancel.status === 'ready') {
      const cancelStream = pollAfterCancel.events
        .filter(e => e.eventKind === 'status')
        .filter(e => e.entityId === `internal-alert:${repToCancel.id}`)
      expect(cancelStream.map(e => `${e.stateSequence}:${e.payload.state}`)).toEqual([
        '1:raised',
        '2:cancelled',
      ])
    }
    const currentAfterCancel = await criticalPort.queryCurrentStatus({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
      alertId: `internal-alert:${repToCancel.id}`,
    })
    expect(currentAfterCancel.status).toBe('ready')
    if (currentAfterCancel.status === 'ready') {
      expect(currentAfterCancel.data.alerts).toHaveLength(1)
      expect(currentAfterCancel.data.alerts[0]).toMatchObject({
        alertId: `internal-alert:${repToCancel.id}`,
        state: 'cancelled',
        stateSequence: 2,
      })
    }

    // 2c. Payment gate revalidates cancellation & financial adjustment even when historical `released_at` remains populated
    const paymentGatePort = runtime.moduleHost.ports.resolve(PAYMENT_GATE_POLICY_PORT)
    const seedReleasedRequest = (reqId: string, reqStatus: string, chargeItemId: string, adjustFull: boolean) => {
      runtime.database.driver.prepare(`
        INSERT INTO laboratory_request (
          workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, reference_json,
          indication_code, service_request_id, execution_task_id,
          status, version, authored_by, authored_at
        ) VALUES (?, ?, ?, ?, 'laboratory', ?, '{}', 'routine', ?, ?, ?, 1, 'actor-doc', '2026-12-08T08:00:00.000Z')
      `).run(
        primaryScope.workspaceId,
        primaryScope.epoch,
        reqId,
        lineageCaseId,
        `lab-cat-${reqId}`,
        `sr-${reqId}`,
        `task-${reqId}`,
        reqStatus,
      )
      runtime.database.driver.prepare(`
        INSERT INTO charge_record (
          workspace_id, epoch, charge_id, case_id, account_id, charge_item_id,
          category, source_reference, description_zh, description_en,
          quantity, unit_price_fen, total_fen, status, version, created_at
        ) VALUES (?, ?, ?, ?, 'acc-lineage-1', ?, 'laboratory', ?, '电解质', 'BMP', 1, 5000, 5000, 'paid', 1, '2026-12-08T08:00:00.000Z')
      `).run(
        primaryScope.workspaceId,
        primaryScope.epoch,
        `chg-${reqId}`,
        lineageCaseId,
        chargeItemId,
        `ServiceRequest/sr-${reqId}`,
      )
      runtime.database.driver.prepare(`
        INSERT INTO outpatient_investigation_billing (
          workspace_id, epoch, request_id, case_id, payment_policy, charge_item_id,
          price_json, released_at, release_json
        ) VALUES (?, ?, ?, ?, 'prepaid-v1', ?, '{"unitPriceFen":5000}', '2026-12-08T08:05:00.000Z', ?)
      `).run(
        primaryScope.workspaceId,
        primaryScope.epoch,
        reqId,
        lineageCaseId,
        chargeItemId,
        JSON.stringify({ chargeItemId, chargeVersion: 1, paidFen: 0, insuranceFen: 0, amountFen: 5000 }),
      )
      if (adjustFull) {
        runtime.database.driver.prepare(
          'INSERT INTO financial_charge_adjustment VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          primaryScope.workspaceId,
          primaryScope.epoch,
          `adj-${reqId}`,
          chargeItemId,
          5000,
          '取消检查冲减全额费用',
          '{}',
          '2026-12-08T08:10:00.000Z',
        )
      }
    }

    seedReleasedRequest('lab-req-active-paid', 'accepted', 'ci-active-paid', false)
    seedReleasedRequest('lab-req-cancelled-released', 'cancelled', 'ci-cancelled-released', false)
    seedReleasedRequest('lab-req-adjusted-released', 'generation-failed', 'ci-adjusted-released', true)

    expect(await paymentGatePort.evaluatePaymentGate({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
      requestId: 'lab-req-active-paid',
    })).toMatchObject({
      status: 'ready',
      data: { policy: 'required', gateDecision: 'pass', paymentStatus: 'paid' },
    })

    expect(await paymentGatePort.evaluatePaymentGate({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
      requestId: 'lab-req-cancelled-released',
    })).toMatchObject({
      status: 'ready',
      data: { policy: 'required', gateDecision: 'block', paymentStatus: 'refunded' },
    })

    expect(await paymentGatePort.evaluatePaymentGate({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      patientId: patient.id,
      requestId: 'lab-req-adjusted-released',
    })).toMatchObject({
      status: 'ready',
      data: { policy: 'required', gateDecision: 'block', paymentStatus: 'refunded' },
    })

    // 2d. Staff identity resolves clinician ownership separately from delegated administrator role grants
    const staffPort = runtime.moduleHost.ports.resolve(STAFF_IDENTITY_PORT)
    const clinicianRow = runtime.database.driver.prepare(`
      SELECT membership.actor_id, role.practitioner_id, u.name AS user_name
      FROM workspace_membership AS membership
      JOIN user AS u ON u.id = membership.user_id
      JOIN membership_practitioner_role AS granted
        ON granted.workspace_id = membership.workspace_id
       AND granted.membership_id = membership.membership_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
      WHERE membership.workspace_id = ?
        AND membership.membership_id != 'membership-administrator'
        AND role.role_code = 'outpatient-doctor'
      LIMIT 1
    `).get(primaryScope.workspaceId) as { actor_id: string; practitioner_id: string; user_name: string } | undefined
    expect(clinicianRow).toBeDefined()

    const byPractitioner = await staffPort.resolveStaffIdentity({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      practitionerId: clinicianRow!.practitioner_id,
    })
    expect(byPractitioner.status).toBe('ready')
    if (byPractitioner.status === 'ready') {
      expect(byPractitioner.data.matched).toBe(true)
      expect(byPractitioner.data.staff?.actorId).toBe(clinicianRow!.actor_id)
      expect(byPractitioner.data.staff?.displayName).toBe(clinicianRow!.user_name)
    }

    const byExternalId = await staffPort.resolveStaffIdentity({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      externalStaffId: clinicianRow!.practitioner_id,
    })
    expect(byExternalId.status).toBe('ready')
    if (byExternalId.status === 'ready') {
      expect(byExternalId.data.matched).toBe(true)
      expect(byExternalId.data.staff?.actorId).toBe(clinicianRow!.actor_id)
    }

    // Explicit administrator lookup resolves the administrator's own practitioner identity first
    const adminRow = runtime.database.driver.prepare(`
      SELECT membership.actor_id, role.practitioner_id
      FROM workspace_membership AS membership
      JOIN membership_practitioner_role AS granted
        ON granted.workspace_id = membership.workspace_id
       AND granted.membership_id = membership.membership_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
      WHERE membership.workspace_id = ?
        AND role.role_code = 'administrator'
      LIMIT 1
    `).get(primaryScope.workspaceId) as { actor_id: string; practitioner_id: string } | undefined
    expect(adminRow).toBeDefined()
    const byAdminActor = await staffPort.resolveStaffIdentity({
      workspaceId: primaryScope.workspaceId,
      epoch: primaryScope.epoch,
      actorId: adminRow!.actor_id,
    })
    expect(byAdminActor.status).toBe('ready')
    if (byAdminActor.status === 'ready') {
      expect(byAdminActor.data.staff?.actorId).toBe(adminRow!.actor_id)
      expect(byAdminActor.data.staff?.practitionerId).toBe(adminRow!.practitioner_id)
    }

    // 3. Multi-workspace database: omitting workspaceId fails closed with `unknown`; explicit workspaceId/epoch isolates each workspace
    const secondScope = { workspaceId: 'workspace-second-branch', epoch: 'epoch-branch-1' }
    workspaces.install({
      workspaceId: secondScope.workspaceId,
      workspaceName: '分院测试工作区',
      epoch: secondScope.epoch,
      scenarioId: 'live-branch',
      scenarioRunId: 'run-branch-1',
      worldMode: 'live',
    })
    const secondPatient = runtime.fhir.create(secondScope, {
      resourceType: 'Patient',
      id: 'pat-branch-b',
      active: true,
      name: [{ text: '分院患者' }],
    })
    runtime.fhir.create(secondScope, {
      resourceType: 'Encounter',
      id: 'enc-branch-b',
      status: 'in-progress',
      subject: { reference: `Patient/${secondPatient.id}` },
    })
    runtime.fhir.create(secondScope, {
      resourceType: 'ServiceRequest',
      id: 'sr-branch-b',
      status: 'active',
      intent: 'order',
      code: { concept: { coding: [{ code: 'CBC', display: '血常规' }], text: '血常规' } },
      subject: { reference: `Patient/${secondPatient.id}` },
      authoredOn: '2026-12-08T10:00:00.000Z',
    })
    const secondObs = runtime.fhir.create(secondScope, {
      resourceType: 'Observation',
      id: 'obs-branch-b',
      status: 'final',
      code: { coding: [{ code: '2345-7', display: '血糖' }], text: '血糖' },
      subject: { reference: `Patient/${secondPatient.id}` },
      valueQuantity: { value: 1.8, unit: 'mmol/L' },
      extension: [
        {
          url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/laboratory-critical-value',
          valueBoolean: true,
        },
      ],
    })
    runtime.fhir.create(secondScope, {
      resourceType: 'DiagnosticReport',
      id: 'rep-branch-b',
      status: 'final',
      code: { coding: [{ code: 'GLU', display: '血糖' }], text: '血糖' },
      subject: { reference: `Patient/${secondPatient.id}` },
      issued: '2026-12-08T10:05:00.000Z',
      conclusion: '本报告为 ClinMesh 合成检验结果，仅用于仿真。',
      result: [{ reference: `Observation/${secondObs.id}` }],
    })

    // Ambiguous scope without explicit workspaceId MUST fail closed across all 4 internal feed/status providers
    for (const res of [
      await encounterPort.handshake({ sourceSystem: 'internal-his' }),
      await encounterPort.pullEvents({ sourceSystem: 'internal-his' }),
      await encounterPort.fetchById({ sourceSystem: 'internal-his', sourceId: 'enc-branch-b' }),
      await srPort.handshake({ sourceSystem: 'internal-lis' }),
      await srPort.pullEvents({ sourceSystem: 'internal-lis' }),
      await srPort.fetchById({ sourceSystem: 'internal-lis', sourceId: 'sr-branch-b' }),
      await reportPort.handshake({ sourceSystem: 'internal-lis' }),
      await reportPort.pullEvents({ sourceSystem: 'internal-lis' }),
      await reportPort.fetchById({ sourceSystem: 'internal-lis', sourceId: 'rep-branch-b' }),
      await criticalPort.handshake({ sourceSystem: 'internal-lis' }),
      await criticalPort.pollStatusUpdates({ sourceSystem: 'internal-lis' }),
    ]) {
      expect(res).toMatchObject({
        status: 'unknown',
        provider: 'internal',
        errorCode: 'invalid-response',
        retryable: false,
      })
    }

    // Nonexistent workspaceId fails closed with `unknown`
    expect(await reportPort.pullEvents({
      sourceSystem: 'internal-lis',
      workspaceId: 'workspace-does-not-exist',
    })).toMatchObject({ status: 'unknown', errorCode: 'invalid-response', retryable: false })

    // Explicit workspaceId targets the second workspace cleanly
    const encBranch = await encounterPort.pullEvents({
      sourceSystem: 'internal-his',
      workspaceId: secondScope.workspaceId,
    })
    expect(encBranch.status).toBe('ready')
    if (encBranch.status === 'ready') {
      expect(encBranch.events.filter(e => e.eventKind === 'event').map(e => e.payload.externalEncounterId)).toEqual([
        'enc-branch-b',
      ])
    }

    const srBranch = await srPort.pullEvents({
      sourceSystem: 'internal-lis',
      workspaceId: secondScope.workspaceId,
      epoch: secondScope.epoch,
    })
    expect(srBranch.status).toBe('ready')
    if (srBranch.status === 'ready') {
      expect(srBranch.events.filter(e => e.eventKind === 'event').map(e => e.payload.placerOrderNo)).toEqual([
        'sr-branch-b',
      ])
    }

    const repBranch = await reportPort.fetchById({
      sourceSystem: 'internal-lis',
      sourceId: 'rep-branch-b',
      workspaceId: secondScope.workspaceId,
    })
    expect(repBranch.status).toBe('found')
    if (repBranch.status === 'found') {
      expect(repBranch.payload.fillerReportNo).toBe('rep-branch-b')
    }

    const critBranch = await criticalPort.pollStatusUpdates({
      sourceSystem: 'internal-lis',
      workspaceId: secondScope.workspaceId,
    })
    expect(critBranch.status).toBe('ready')
    if (critBranch.status === 'ready') {
      const items = critBranch.events.filter(e => e.eventKind === 'status')
      expect(items.map(e => e.payload.diagnosticReportId)).toEqual(['rep-branch-b'])
      expect(items[0]!.payload.summaryZh).toContain('血糖 1.8 mmol/L')
    }
  }, 30_000)
})
