import { describe, expect, it } from 'vitest'
import {
  MEDICAL_SPATIAL_DEFAULT_CLINICAL_IDLE_GRACE_MS,
  buildMedicalSpatialCoreProxyBasePath,
  containsLocalFilesystemPath,
  containsMedicalSpatialSecret,
  isAllowedMedicalSpatialCoreProxyPath,
  isMedicalSpatialCoreExportPath,
  isMedicalSpatialCoreSsePath,
  isMedicalSpatialCoreWritePath,
  isMedicalSpatialLoopbackOrigin,
  isMedicalSpatialParentOrigin,
  medicalSpatialClinicalAiAdvisoryRequestSchema,
  medicalSpatialClinicalAiAdvisoryResponseSchema,
  medicalSpatialCreateSessionRequestSchema,
  medicalSpatialReleaseLeaseResponseSchema,
  medicalSpatialRenewLeaseResponseSchema,
  medicalSpatialRuntimeConfigSchema,
  medicalSpatialSessionResponseSchema,
  medicalSpatialStatusResponseSchema,
  medicalSpatialStudyResearchHandoffRequestSchema,
  medicalSpatialStudyResearchHandoffResponseSchema,
  medicalSpatialViewerPreferencesSchema,
  sanitizeMedicalSpatialPublicMessage,
} from '../src/medical-spatial.ts'
import { ASSEMBLY_PRESET_DEFINITIONS, CONTRACT_MODULE_IDS } from '../src/module-ids.ts'
import { HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS, getHisOperation } from '../src/his-operations.ts'

describe('medical-spatial contracts', () => {
  it('registers medical-spatial in CONTRACT_MODULE_IDS and keeps it OFF by default in every preset', () => {
    expect(CONTRACT_MODULE_IDS).toContain('medical-spatial')
    for (const [presetId, def] of Object.entries(ASSEMBLY_PRESET_DEFINITIONS)) {
      expect(def.defaultEnabledModules, `${presetId} must keep medical-spatial OFF by default`).not.toContain('medical-spatial')
    }
  })

  it('registers medical-spatial.study-session.create and study-research-handoff.create as human-only and excluded from all Agent Grants', () => {
    expect(HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS.has('medical-spatial.study-session.create')).toBe(true)
    const op = getHisOperation('medical-spatial.study-session.create')
    expect(op.ownerModule).toBe('medical-spatial')
    expect(op.identities).toEqual(['human'])
    expect(op.http).toMatchObject({
      method: 'POST',
      path: '/api/medical-spatial/v1/studies/:studyId/sessions',
    })

    expect(HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS.has('medical-spatial.study-research-handoff.create')).toBe(true)
    const handoffOp = getHisOperation('medical-spatial.study-research-handoff.create')
    expect(handoffOp.ownerModule).toBe('medical-spatial')
    expect(handoffOp.identities).toEqual(['human'])
    expect(handoffOp.http).toMatchObject({
      method: 'POST',
      path: '/api/medical-spatial/v1/studies/:studyId/research-handoff',
    })
    expect(MEDICAL_SPATIAL_DEFAULT_CLINICAL_IDLE_GRACE_MS).toBe(60_000)
    expect(medicalSpatialStudyResearchHandoffRequestSchema.parse({ title: '临床胸部 CT' })).toEqual({ title: '临床胸部 CT' })
    expect(medicalSpatialStudyResearchHandoffResponseSchema.parse({
      projectId: 'ct-1234567890ab',
      projectName: '临床胸部 CT',
      volumeRef: 'vol-001@1',
      title: '临床胸部 CT',
      alreadyImported: false,
    }).alreadyImported).toBe(false)

    expect(HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS.has('medical-spatial.study-ai-advisory.run')).toBe(true)
    const advisoryOp = getHisOperation('medical-spatial.study-ai-advisory.run')
    expect(advisoryOp.ownerModule).toBe('medical-spatial')
    expect(advisoryOp.identities).toEqual(['human'])
    expect(advisoryOp.http).toMatchObject({
      method: 'POST',
      path: '/api/medical-spatial/v1/studies/:studyId/ai-advisory',
    })
    expect(medicalSpatialClinicalAiAdvisoryRequestSchema.parse({ modelId: 'lung_nodules' })).toEqual({
      modelId: 'lung_nodules',
    })
    expect(medicalSpatialClinicalAiAdvisoryResponseSchema.parse({
      ready: false,
      cached: false,
      advisoryNotice: 'AI 辅助 3D 重建建议（仅供参考）',
      surfaces: [],
    }).ready).toBe(false)
  })

  it('validates loopback sidecar origins and exact parent origins while rejecting wildcards', () => {
    expect(isMedicalSpatialLoopbackOrigin('http://127.0.0.1:43123')).toBe(true)
    expect(isMedicalSpatialLoopbackOrigin('http://localhost:43123')).toBe(false)
    expect(isMedicalSpatialLoopbackOrigin('https://127.0.0.1:43123')).toBe(false)
    expect(isMedicalSpatialLoopbackOrigin('http://127.0.0.1:43123/path')).toBe(false)
    expect(isMedicalSpatialLoopbackOrigin('http://192.168.1.5:43123')).toBe(false)
    expect(isMedicalSpatialLoopbackOrigin('*')).toBe(false)

    expect(isMedicalSpatialParentOrigin('http://127.0.0.1:51888')).toBe(true)
    expect(isMedicalSpatialParentOrigin('https://his.example.org')).toBe(true)
    expect(isMedicalSpatialParentOrigin('*')).toBe(false)
    expect(isMedicalSpatialParentOrigin('http://*.localhost:51888')).toBe(false)
    expect(isMedicalSpatialParentOrigin('http://127.0.0.1:51888/app')).toBe(false)
  })

  it('detects and redacts local filesystem paths and bearer/session tokens from public messages', () => {
    expect(containsLocalFilesystemPath('ENOENT: C:\\Users\\dev\\secret.dcm')).toBe(true)
    expect(containsLocalFilesystemPath('Failed reading /Users/dev/study.dcm')).toBe(true)
    expect(containsLocalFilesystemPath('Missing .data/imaging-assets/sources/lidc-idri-0028')).toBe(true)
    expect(containsLocalFilesystemPath('file:///E:/Projects/file.nii')).toBe(true)
    expect(containsLocalFilesystemPath('Sidecar runtime is unavailable')).toBe(false)

    expect(containsMedicalSpatialSecret('Authorization: Bearer secret_token_123456')).toBe(true)
    expect(containsMedicalSpatialSecret('Token ms_browser_abc123def456 rejected')).toBe(true)
    expect(containsMedicalSpatialSecret('Token ms_tok_abc123def456 rejected')).toBe(true)
    expect(containsMedicalSpatialSecret('Study unavailable')).toBe(false)

    expect(sanitizeMedicalSpatialPublicMessage(new Error('ENOENT C:\\secret\\file.dcm'), 'Safe fallback')).toBe('Safe fallback')
    expect(sanitizeMedicalSpatialPublicMessage('ms_browser_secret999 failed', 'Safe fallback')).toBe('Safe fallback')
    expect(sanitizeMedicalSpatialPublicMessage('Python Spatial Worker is unavailable', 'Safe fallback')).toBe('Python Spatial Worker is unavailable')
  })

  it('validates runtime config, status, lease, and core proxy schemas', () => {
    expect(medicalSpatialRuntimeConfigSchema.parse({
      root: '/opt/medical-spatial',
      workerCommand: '/opt/venv/bin/python',
      workerArgs: ['-m', 'medical_spatial_engine.worker'],
      leaseTtlMs: 300_000,
    }).projectId).toBeUndefined()

    expect(medicalSpatialRuntimeConfigSchema.safeParse({
      workerArgs: ['-m', 'worker'],
    }).success).toBe(false)

    const status = medicalSpatialStatusResponseSchema.parse({
      enabled: true,
      state: 'degraded',
      available: true,
      clinicalBridgeAvailable: false,
      pythonWorkerAvailable: false,
      pythonWorkerStatus: 'missing',
      degradedReasonCode: 'PYTHON_WORKER_MISSING',
      degradedMessage: 'Python 3.12 Spatial Worker not configured',
      writeAllowed: true,
      exportAllowed: true,
      assistantEnabled: false,
      activeLeaseCount: 0,
      allowedEmbedOrigins: ['http://127.0.0.1:51888'],
      workspaceIsolation: 'zone-2-medical-spatial',
    })
    expect(status.assistantEnabled).toBe(false)

    expect(medicalSpatialCreateSessionRequestSchema.parse({})).toEqual({})

    const session = medicalSpatialSessionResponseSchema.parse({
      leaseId: 'lease-001',
      leaseExpiresAt: '2026-12-29T12:00:00.000Z',
      renewIntervalMs: 60_000,
      coreProxyBasePath: buildMedicalSpatialCoreProxyBasePath('lease-001'),
      workspaceId: 'ws-ms-1',
      projectId: 'clinical-study',
      readOnly: true,
      volumeRef: 'vol-ct-1@1',
      assistantEnabled: false,
      exportAllowed: false,
      pythonWorkerAvailable: true,
      degradedReasonCode: null,
      degradedMessage: null,
    })
    expect(session.readOnly).toBe(true)
    expect(session.coreProxyBasePath).toBe('/api/medical-spatial/v1/leases/lease-001/core')

    expect(isAllowedMedicalSpatialCoreProxyPath('GET', '/v1/health')).toBe(true)
    expect(isAllowedMedicalSpatialCoreProxyPath('GET', '/v1/assets/asset-01')).toBe(true)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/project.list')).toBe(true)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/spatial.register')).toBe(true)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/export.volumeNifti')).toBe(true)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/workspace.restore')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/project.import')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/workspace.backup')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/workspace.inspectBackup')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/exec.run')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/operations/probe.asyncCompute')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('POST', '/v1/admin/shutdown')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('DELETE', '/v1/assets/asset-01')).toBe(false)
    expect(isAllowedMedicalSpatialCoreProxyPath('GET', '/v1/assets/../../etc/passwd')).toBe(false)
    expect(isMedicalSpatialCoreExportPath('/v1/projects/p1/export')).toBe(true)
    expect(isMedicalSpatialCoreExportPath('/v1/operations/project.export')).toBe(true)
    expect(isMedicalSpatialCoreExportPath('/v1/operations/export.volumeNifti')).toBe(true)
    expect(isMedicalSpatialCoreExportPath('/v1/operations/project.list')).toBe(false)
    expect(isMedicalSpatialCoreSsePath('/v1/events')).toBe(true)
    expect(isMedicalSpatialCoreSsePath('/v1/runs/run-1/events')).toBe(true)
    expect(isMedicalSpatialCoreSsePath('/v1/health')).toBe(false)
    expect(isMedicalSpatialCoreWritePath('POST', '/v1/operations/project.list')).toBe(false)
    expect(isMedicalSpatialCoreWritePath('POST', '/v1/operations/project.create')).toBe(true)
    expect(isMedicalSpatialCoreWritePath('POST', '/v1/projects/import')).toBe(true)
    expect(isMedicalSpatialCoreWritePath('POST', '/v1/worker/recover')).toBe(false)
    expect(isMedicalSpatialCoreWritePath('GET', '/v1/assets/a1')).toBe(false)
    expect(medicalSpatialCreateSessionRequestSchema.parse({ forceReconnect: true })).toEqual({ forceReconnect: true })

    expect(medicalSpatialViewerPreferencesSchema.parse({})).toEqual({
      hangingLayout: '2x2',
      defaultCtWindowPreset: 'lung',
      maskOpacityPct: 45,
      contourOnly: false,
    })

    expect(medicalSpatialRenewLeaseResponseSchema.parse({
      leaseId: 'lease-001',
      renewed: true,
      leaseExpiresAt: '2026-12-29T12:05:00.000Z',
    }).renewed).toBe(true)

    expect(medicalSpatialReleaseLeaseResponseSchema.parse({
      leaseId: 'lease-001',
      released: true,
    }).released).toBe(true)
  })
})
