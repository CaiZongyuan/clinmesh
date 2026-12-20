import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fhirBundleSchema,
  operationOutcomeSchema,
} from '@clinmesh/contracts/fhir'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { IdentityError } from '../src/modules/identity/index.ts'
import {
  applyMigrations,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'

describe('FHIR R5 HTTP contract', () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true })))
  })

  it('returns strict, isolated Patient search with signed keyset pagination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-http-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    let timestamp = Date.parse('2026-08-24T01:00:00.000Z')
    const repository = new FhirRepository(database, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      now: () => new Date(timestamp += 1_000),
    })
    const workspaceA = { epoch: 'epoch-a1', workspaceId: 'workspace-a' }
    const workspaceB = { epoch: 'epoch-b1', workspaceId: 'workspace-b' }
    const workspaces = new WorkspaceRepository(database)
    workspaces.install({
      ...workspaceA,
      scenarioId: 'fhir-http-contract',
      scenarioRunId: 'run-a1',
      workspaceName: '合成工作区 A',
    })
    workspaces.install({
      ...workspaceB,
      scenarioId: 'fhir-http-contract',
      scenarioRunId: 'run-b1',
      workspaceName: '合成工作区 B',
    })

    repository.create(workspaceA, {
      resourceType: 'Patient',
      id: 'patient-a1',
      identifier: [{ system: 'https://example.test/mrn', value: 'A-001' }],
      name: [{ text: '合成患者甲' }],
    })
    repository.create(workspaceA, {
      resourceType: 'Patient',
      id: 'patient-a2',
      identifier: [{ system: 'https://example.test/mrn', value: 'A-002' }],
      name: [{ text: '合成患者乙' }],
    })
    repository.create(workspaceA, {
      resourceType: 'Condition',
      id: 'condition-a1',
      code: { text: '合成既往事实' },
      subject: { reference: 'Patient/patient-a1' },
    })
    repository.create(workspaceB, {
      resourceType: 'Patient',
      id: 'patient-b1',
      name: [{ text: '合成患者丙' }],
    })

    const appA = createApp({
      fhir: { repository, resolveContext: () => workspaceA },
    })
    const firstResponse = await appA.request(
      '/fhir/R5/Patient?name=%E5%90%88%E6%88%90&_count=1&_total=accurate',
    )
    expect(firstResponse.status).toBe(200)
    expect(firstResponse.headers.get('content-type')).toContain('application/fhir+json')
    const firstPage = fhirBundleSchema.parse(await firstResponse.json())
    expect(firstPage.total).toBe(2)
    expect(firstPage.entry).toHaveLength(1)
    expect(firstPage.entry?.[0]?.resource.id).toBe('patient-a2')
    const nextLink = firstPage.link?.find(link => link.relation === 'next')?.url
    expect(nextLink).toBeDefined()

    const secondResponse = await appA.request(nextLink ?? '')
    const secondPage = fhirBundleSchema.parse(await secondResponse.json())
    expect(secondPage.entry?.map(entry => entry.resource.id)).toEqual(['patient-a1'])
    expect(secondPage.link?.some(link => link.relation === 'next')).toBe(false)

    const unknownResponse = await appA.request('/fhir/R5/Patient?unknown=value')
    expect(unknownResponse.status).toBe(400)
    expect(operationOutcomeSchema.parse(await unknownResponse.json()).issue[0]?.code).toBe('not-supported')

    const conditionResponse = await appA.request(
      '/fhir/R5/Condition?patient=Patient%2Fpatient-a1&_total=accurate',
    )
    expect(conditionResponse.status).toBe(200)
    const conditionBundle = fhirBundleSchema.parse(await conditionResponse.json())
    expect(conditionBundle.total).toBe(1)
    expect(conditionBundle.entry?.[0]?.resource.id).toBe('condition-a1')

    // Strict reference search parameter validation: reject leading '/', missing '/', and comma-separated values.
    for (const invalidReference of [
      '/Patient/patient-a1',
      'patient-a1',
      'Patient/patient-a1,Patient/patient-a2',
      'Patient/patient-a1/extra',
    ]) {
      const invalidRefResp = await appA.request(
        `/fhir/R5/Condition?patient=${encodeURIComponent(invalidReference)}`,
      )
      expect(invalidRefResp.status, `reference=${invalidReference} must be rejected`).toBe(400)
      expect(invalidRefResp.headers.get('content-type')).toContain('application/fhir+json')
      expect(operationOutcomeSchema.parse(await invalidRefResp.json()).issue[0]?.code).toBe('invalid')
    }

    const appB = createApp({
      fhir: { repository, resolveContext: () => workspaceB },
    })
    const replayResponse = await appB.request(nextLink ?? '')
    expect(replayResponse.status).toBe(400)
    expect(operationOutcomeSchema.parse(await replayResponse.json()).issue[0]?.code).toBe('invalid')
    database.close()
  })

  it('returns FHIR OperationOutcome for authentication and unsupported method failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-errors-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repository = new FhirRepository(database, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    })
    const authenticatedApp = createApp({
      fhir: {
        repository,
        resolveContext: () => ({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }),
      },
    })
    const unauthenticatedApp = createApp({
      fhir: {
        repository,
        resolveContext: () => {
          throw new IdentityError('AUTHENTICATION_REQUIRED', 'A valid session is required')
        },
      },
    })

    const authenticationResponse = await unauthenticatedApp.request('/fhir/R5/Patient')
    expect(authenticationResponse.status).toBe(401)
    expect(authenticationResponse.headers.get('content-type')).toContain('application/fhir+json')
    expect(operationOutcomeSchema.parse(await authenticationResponse.json()).issue[0]).toMatchObject({
      code: 'login',
      diagnostics: 'A valid session is required',
    })

    for (const method of ['DELETE', 'PATCH', 'POST', 'PUT'] as const) {
      const response = await authenticatedApp.request('/fhir/R5/Patient/patient-1', { method })
      expect(response.status).toBe(405)
      expect(response.headers.get('content-type')).toContain('application/fhir+json')
      expect(operationOutcomeSchema.parse(await response.json()).issue[0]?.code).toBe('not-supported')
    }

    const unauthPutResponse = await unauthenticatedApp.request('/fhir/R5/Patient/patient-1', {
      method: 'PUT',
      headers: { 'content-type': 'application/fhir+json' },
      body: JSON.stringify({ resourceType: 'Patient', id: 'patient-1' }),
    })
    expect(unauthPutResponse.status).toBe(401)
    expect(operationOutcomeSchema.parse(await unauthPutResponse.json()).issue[0]?.code).toBe('login')

    // 当 ActorContext 缺失访问裁决器（getAccessPredicatePort 返回 undefined）时必须失败关闭返回 403 forbidden
    const failClosedApp = createApp({
      fhir: {
        repository,
        resolveContext: () => ({
          actorId: 'actor-doctor-fail-closed',
          workspaceId: 'workspace-a',
          epoch: 'epoch-a1',
          scenarioRunId: 'run-a1',
          roleCode: 'outpatient-doctor',
          practitionerRoleId: 'role-doctor-1',
        }),
        getAccessPredicatePort: () => undefined,
      },
    })
    const failClosedSearch = await failClosedApp.request('/fhir/R5/Patient')
    expect(failClosedSearch.status).toBe(403)
    expect(operationOutcomeSchema.parse(await failClosedSearch.json()).issue[0]?.code).toBe('forbidden')

    const failClosedRead = await failClosedApp.request('/fhir/R5/Patient/patient-1')
    expect(failClosedRead.status).toBe(403)
    expect(operationOutcomeSchema.parse(await failClosedRead.json()).issue[0]?.code).toBe('forbidden')

    database.close()
  })
})
