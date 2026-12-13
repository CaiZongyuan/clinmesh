import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { SQL_TRUE, type ActorContext, type FhirAccessPredicatePort } from '../src/kernel/index.ts'

describe('FHIR Resource Store', () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true })))
  })

  it('keeps current and history isolated by Workspace and Epoch across restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')
    const firstDatabase = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
    applyMigrations(firstDatabase)
    const firstRepository = new FhirRepository(firstDatabase, {
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    const workspaceA = { epoch: 'epoch-a1', workspaceId: 'workspace-a' }
    const workspaceB = { epoch: 'epoch-b1', workspaceId: 'workspace-b' }
    const workspaces = new WorkspaceRepository(firstDatabase)
    workspaces.install({
      ...workspaceA,
      scenarioId: 'repository-contract',
      scenarioRunId: 'run-a1',
      workspaceName: '合成工作区 A',
    })
    workspaces.install({
      ...workspaceB,
      scenarioId: 'repository-contract',
      scenarioRunId: 'run-b1',
      workspaceName: '合成工作区 B',
    })

    firstRepository.create(workspaceA, {
      resourceType: 'Patient',
      id: 'patient-shared-id',
      active: true,
      name: [{ text: '合成患者甲' }],
    })
    firstRepository.update(
      workspaceA,
      {
        resourceType: 'Patient',
        id: 'patient-shared-id',
        active: true,
        name: [{ text: '合成患者甲（已核验）' }],
      },
      '1',
    )
    firstRepository.create(workspaceB, {
      resourceType: 'Patient',
      id: 'patient-shared-id',
      active: true,
      name: [{ text: '合成患者乙' }],
    })
    for (const [context, id, name] of [
      [workspaceA, 'patient-a-002', '合成患者甲二'],
      [workspaceA, 'patient-a-003', '合成患者甲三'],
      [workspaceB, 'patient-b-002', '合成患者乙二'],
    ] as const) {
      firstRepository.create(context, {
        resourceType: 'Patient',
        id,
        active: true,
        name: [{ text: name }],
      })
    }
    firstDatabase.close()

    const reopenedDatabase = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
    applyMigrations(reopenedDatabase)
    const repository = new FhirRepository(reopenedDatabase, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      now: () => new Date('2026-08-24T01:01:00.000Z'),
    })

    expect(repository.read(workspaceA, 'Patient', 'patient-shared-id')).toMatchObject({
      meta: { versionId: '2' },
      name: [{ text: '合成患者甲（已核验）' }],
    })
    expect(repository.vread(workspaceA, 'Patient', 'patient-shared-id', '1')).toMatchObject({
      meta: { versionId: '1' },
      name: [{ text: '合成患者甲' }],
    })
    expect(repository.history(workspaceA, 'Patient', 'patient-shared-id').map(resource => resource.meta?.versionId)).toEqual([
      '2',
      '1',
    ])
    expect(repository.read(workspaceB, 'Patient', 'patient-shared-id')).toMatchObject({
      meta: { versionId: '1' },
      name: [{ text: '合成患者乙' }],
    })
    const firstPage = repository.search(
      workspaceA,
      'Patient',
      new URLSearchParams('_count=2&_total=accurate'),
    )
    expect(firstPage).toMatchObject({ resources: expect.any(Array), total: 3 })
    expect(firstPage.resources).toHaveLength(2)
    expect(firstPage.nextCursor).toEqual(expect.any(String))
    const secondPage = repository.search(
      workspaceA,
      'Patient',
      new URLSearchParams(`_count=2&_total=accurate&_cursor=${firstPage.nextCursor}`),
    )
    expect(secondPage).toMatchObject({ total: 3 })
    expect(secondPage.resources).toHaveLength(1)
    expect(repository.search(
      workspaceB,
      'Patient',
      new URLSearchParams('_count=2&_total=accurate'),
    )).toMatchObject({ resources: expect.any(Array), total: 2 })
    expect(() => repository.search(
      workspaceB,
      'Patient',
      new URLSearchParams(`_count=2&_total=accurate&_cursor=${firstPage.nextCursor}`),
    )).toThrow('Search cursor does not match the active context')

    const [encodedPayload] = firstPage.nextCursor?.split('.') ?? []
    const payload = JSON.parse(Buffer.from(encodedPayload ?? '', 'base64url').toString('utf8')) as Record<string, unknown>
    expect(payload.expiresAt).toBe(Date.parse('2026-08-24T01:06:00.000Z'))
    payload.expiresAt = Date.now() + 300_000
    payload.lastUpdated = { invalid: true }
    const malformedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const malformedSignature = createHmac(
      'sha256',
      'test-cursor-secret-with-at-least-32-characters',
    ).update(malformedPayload).digest('base64url')
    expect(() => repository.search(
      workspaceA,
      'Patient',
      new URLSearchParams(`_count=2&_total=accurate&_cursor=${malformedPayload}.${malformedSignature}`),
    )).toThrow('Search cursor payload is invalid')
    reopenedDatabase.close()
  })

  it('按类型与编号批量读取当前资源，隔离工作区、世代、删除与同号类型', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-batch-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({ databasePath: join(directory, 'clinmesh.sqlite'), busyTimeoutMs: 5_000 })
    try {
      applyMigrations(database)
      const repository = new FhirRepository(database)
      const current = { workspaceId: 'batch-a', epoch: 'epoch-1' }
      const otherWorkspace = { workspaceId: 'batch-b', epoch: 'epoch-1' }
      const otherEpoch = { workspaceId: 'batch-a', epoch: 'epoch-2' }
      const workspaces = new WorkspaceRepository(database)
      for (const context of [current, otherWorkspace, otherEpoch]) {
        workspaces.install({ ...context, scenarioId: 'batch', scenarioRunId: `run-${context.workspaceId}-${context.epoch}`, workspaceName: '合成批量读取' })
        repository.create(context, { resourceType: 'Patient', id: 'shared', active: true, name: [{ text: context.workspaceId + context.epoch }] })
      }
      const patient = repository.read(current, 'Patient', 'shared')
      const encounter = repository.create(current, { resourceType: 'Encounter', id: 'shared', status: 'in-progress', subject: { reference: 'Patient/shared' } })
      repository.create(current, { resourceType: 'Patient', id: 'deleted', active: true })
      database.driver.prepare("UPDATE fhir_resource SET deleted = 1 WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient' AND resource_id = 'deleted'").run(current.workspaceId, current.epoch)
      expect(repository.readReferencesBatch(current, [
        { resourceType: 'Patient', id: 'shared' }, { resourceType: 'Encounter', id: 'shared' },
        { resourceType: 'Patient', id: 'shared' }, { resourceType: 'Patient', id: 'deleted' }, { resourceType: 'Patient', id: 'missing' },
      ])).toEqual(new Map([['Patient/shared', patient], ['Encounter/shared', encounter]]))
      expect(repository.readReferencesBatch(otherWorkspace, [{ resourceType: 'Patient', id: 'shared' }]).get('Patient/shared')).toMatchObject({ name: [{ text: 'batch-bepoch-1' }] })
      expect(repository.readReferencesBatch(otherEpoch, [{ resourceType: 'Patient', id: 'shared' }]).get('Patient/shared')).toMatchObject({ name: [{ text: 'batch-aepoch-2' }] })
      expect(repository.readReferencesBatch(current, [])).toEqual(new Map())
    } finally { database.close() }
  })

  it('keeps immutable resources and domain projections on distinct write paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-ownership-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'clinmesh.sqlite'),
      busyTimeoutMs: 5_000,
    })
    applyMigrations(database)
    const context = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'repository-ownership',
      scenarioRunId: 'run-001',
      workspaceName: '合成资源所有权工作区',
    })
    const repository = new FhirRepository(database, {
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    const composition = repository.createImmutable(context, {
      resourceType: 'Composition',
      id: 'composition-001',
      status: 'final',
      type: { text: 'Synthetic note' },
      date: '2026-08-24T09:00:00+08:00',
      author: [{ identifier: { value: 'synthetic-practitioner-001' } }],
      title: '合成病历',
    })
    expect(() => repository.update(context, {
      ...composition,
      title: '被覆盖的病历',
    }, '1')).toThrow('owned by fhir-native-immutable')
    expect(() => repository.create(context, {
      resourceType: 'InventoryItem',
      id: 'lot-001',
      status: 'active',
    })).toThrow('cannot be created through the fhir-native write path')

    repository.createProjection(context, {
      resourceType: 'InventoryItem',
      id: 'lot-001',
      status: 'active',
      netContent: { value: 10 },
    })
    const owners = database.driver.prepare(`
      SELECT resource_type, owner_kind FROM fhir_resource
      WHERE workspace_id = ? AND epoch = ?
      ORDER BY resource_type
    `).all(context.workspaceId, context.epoch)
    expect(owners).toEqual([
      { owner_kind: 'fhir-native-immutable', resource_type: 'Composition' },
      { owner_kind: 'domain-projection', resource_type: 'InventoryItem' },
    ])
    database.close()
  })

  it('rolls back current, history, and search when an index constraint fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-atomicity-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'clinmesh.sqlite'),
      busyTimeoutMs: 5_000,
    })
    applyMigrations(database)
    const context = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'repository-atomicity',
      scenarioRunId: 'run-001',
      workspaceName: '合成资源原子性工作区',
    })
    const repository = new FhirRepository(database)
    database.driver.exec(`
      CREATE TRIGGER reject_patient_search
      BEFORE INSERT ON fhir_sp_string
      WHEN NEW.resource_type = 'Patient'
      BEGIN
        SELECT RAISE(ABORT, 'injected search index failure');
      END
    `)
    const patient = {
      resourceType: 'Patient' as const,
      id: 'patient-atomicity',
      identifier: [{ value: 'CM-SYN-ATOMICITY' }],
      name: [{ text: '合成原子性患者' }],
    }

    expect(() => repository.create(context, patient)).toThrow('injected search index failure')
    expect(() => repository.read(context, 'Patient', patient.id)).toThrow('was not found')
    expect(repository.history(context, 'Patient', patient.id)).toEqual([])
    expect(repository.search(
      context,
      'Patient',
      new URLSearchParams('identifier=CM-SYN-ATOMICITY&_total=accurate'),
    )).toMatchObject({ resources: [], total: 0 })

    database.driver.exec('DROP TRIGGER reject_patient_search')
    expect(repository.create(context, patient)).toMatchObject({ meta: { versionId: '1' } })
    database.close()
  })

  it('rejects every local reference whose target is outside the active Workspace and Epoch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-reference-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'clinmesh.sqlite'),
      busyTimeoutMs: 5_000,
    })
    applyMigrations(database)
    const workspaceA = { epoch: 'epoch-a1', workspaceId: 'workspace-a' }
    const workspaceB = { epoch: 'epoch-b1', workspaceId: 'workspace-b' }
    const workspaces = new WorkspaceRepository(database)
    workspaces.install({
      ...workspaceA,
      scenarioId: 'reference-contract',
      scenarioRunId: 'run-a1',
      workspaceName: '合成引用工作区 A',
    })
    workspaces.install({
      ...workspaceB,
      scenarioId: 'reference-contract',
      scenarioRunId: 'run-b1',
      workspaceName: '合成引用工作区 B',
    })
    const repository = new FhirRepository(database)
    repository.create(workspaceB, {
      resourceType: 'Patient',
      id: 'patient-other-workspace',
      name: [{ text: '另一工作区合成患者' }],
    })

    expect(() => repository.create(workspaceA, {
      resourceType: 'Condition',
      id: 'condition-cross-workspace',
      code: { text: '不应写入的合成事实' },
      subject: { reference: 'Patient/patient-other-workspace' },
    })).toThrow('reference target was not found in the active context')
    expect(() => repository.read(
      workspaceA,
      'Condition',
      'condition-cross-workspace',
    )).toThrow('was not found')
    expect(repository.history(workspaceA, 'Condition', 'condition-cross-workspace')).toEqual([])
    expect(repository.search(
      workspaceA,
      'Condition',
      new URLSearchParams('patient=Patient%2Fpatient-other-workspace&_total=accurate'),
    )).toMatchObject({ resources: [], total: 0 })

    expect(() => repository.create(workspaceA, {
      resourceType: 'Encounter',
      id: 'encounter-cross-workspace',
      serviceProvider: { reference: 'Organization/organization-missing' },
      status: 'planned',
    })).toThrow('reference target was not found in the active context')
    expect(() => repository.read(
      workspaceA,
      'Encounter',
      'encounter-cross-workspace',
    )).toThrow('was not found')
    expect(repository.history(workspaceA, 'Encounter', 'encounter-cross-workspace')).toEqual([])
    database.close()
  })

  it('filters unsigned Compositions via parameterized SIGNED_COMPOSITION_FHIR_STATUSES and isolates cursor queryHash by excludeUnsignedCompositions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-comp-cursor-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'clinmesh.sqlite'),
      busyTimeoutMs: 5_000,
    })
    applyMigrations(database)
    const context = { epoch: 'epoch-comp', workspaceId: 'workspace-comp' }
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'composition-filter',
      scenarioRunId: 'run-comp',
      workspaceName: '病历过滤测试工作区',
    })
    let ts = Date.parse('2026-12-09T01:00:00.000Z')
    const repository = new FhirRepository(database, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      now: () => new Date(ts += 1_000),
    })
    repository.create(context, { resourceType: 'Patient', id: 'pat-1', name: [{ text: '测试患者' }] })
    repository.createImmutable(context, {
      resourceType: 'Composition',
      id: 'comp-final-1',
      status: 'final',
      type: { text: '门诊病历' },
      subject: [{ reference: 'Patient/pat-1' }],
      date: '2026-12-09T01:00:01Z',
      title: '已签署1',
    })
    repository.createImmutable(context, {
      resourceType: 'Composition',
      id: 'comp-prelim-1',
      status: 'preliminary',
      type: { text: '门诊病历' },
      subject: [{ reference: 'Patient/pat-1' }],
      date: '2026-12-09T01:00:02Z',
      title: '草稿1',
    })
    repository.createImmutable(context, {
      resourceType: 'Composition',
      id: 'comp-amended-1',
      status: 'amended',
      type: { text: '门诊病历' },
      subject: [{ reference: 'Patient/pat-1' }],
      date: '2026-12-09T01:00:03Z',
      title: '已修订1',
    })

    const signedPage1 = repository.search(
      context,
      'Composition',
      new URLSearchParams('_count=1&_total=accurate'),
      { excludeUnsignedCompositions: true },
    )
    expect(signedPage1.total).toBe(2)
    expect(signedPage1.resources.map(r => r.id)).toEqual(['comp-amended-1'])
    expect(signedPage1.nextCursor).toBeDefined()

    const signedPage2 = repository.search(
      context,
      'Composition',
      new URLSearchParams(`_count=1&_total=accurate&_cursor=${signedPage1.nextCursor}`),
      { excludeUnsignedCompositions: true },
    )
    expect(signedPage2.resources.map(r => r.id)).toEqual(['comp-final-1'])

    // Replaying a signed-only cursor against unfiltered search (or vice versa) MUST fail queryHash check.
    expect(() => repository.search(
      context,
      'Composition',
      new URLSearchParams(`_count=1&_total=accurate&_cursor=${signedPage1.nextCursor}`),
      { excludeUnsignedCompositions: false },
    )).toThrow('Search cursor does not match the active context')

    const unfilteredPage1 = repository.search(
      context,
      'Composition',
      new URLSearchParams('_count=1&_total=accurate'),
    )
    expect(unfilteredPage1.total).toBe(3)
    expect(unfilteredPage1.nextCursor).toBeDefined()
    expect(() => repository.search(
      context,
      'Composition',
      new URLSearchParams(`_count=1&_total=accurate&_cursor=${unfilteredPage1.nextCursor}`),
      { excludeUnsignedCompositions: true },
    )).toThrow('Search cursor does not match the active context')

    database.close()
  })

  it('guards non-array and non-object JSON elements in DocumentReference/Bundle/Provenance access predicates without SQLite errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-json-guard-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'clinmesh.sqlite'),
      busyTimeoutMs: 5_000,
    })
    applyMigrations(database)
    const context = { epoch: 'epoch-json', workspaceId: 'workspace-json' }
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'json-guard',
      scenarioRunId: 'run-json',
      workspaceName: 'JSON 类型守卫测试工作区',
    })
    const repository = new FhirRepository(database)
    repository.create(context, {
      resourceType: 'Patient',
      id: 'pat-json-1',
      name: [{ text: '守卫测试患者' }],
    })
    repository.create(context, {
      resourceType: 'DocumentReference',
      id: 'doc-scalar-context',
      status: 'current',
      subject: { reference: 'Patient/pat-json-1' },
      context: 'not-an-array',
    })
    repository.create(context, {
      resourceType: 'DocumentReference',
      id: 'doc-primitive-array-context',
      status: 'current',
      subject: { reference: 'Patient/pat-json-1' },
      context: ['not-an-object', 123],
    })
    repository.createImmutable(context, {
      resourceType: 'Bundle',
      id: 'bundle-primitive-entry',
      type: 'document',
      entry: ['not-an-object', 42],
    })
    repository.createImmutable(context, {
      resourceType: 'Provenance',
      id: 'prov-primitive-target',
      recorded: '2026-12-09T01:00:00Z',
      target: ['not-an-object'],
    })

    const doctorActor: ActorContext = {
      actorId: 'actor-doctor-json',
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      scenarioRunId: 'run-json',
      roleCode: 'outpatient-doctor',
      practitionerRoleId: 'role-doctor-json',
      organizationId: 'department-general-medicine',
      locationId: 'location-outpatient',
    }
    const allowAllPredicatePort: FhirAccessPredicatePort = {
      buildSubjectAccessPredicate: () => SQL_TRUE,
      buildPatientAccessPredicate: () => SQL_TRUE,
      cursorScopeKey: () => 'test-scope',
    }
    const accessFilter = { actor: doctorActor, predicatePort: allowAllPredicatePort }

    // DocumentReference with non-array or primitive-array $.context falls back cleanly to subject without SQLite error
    const docSearch = repository.search(
      context,
      'DocumentReference',
      new URLSearchParams('_total=accurate'),
      { accessFilter },
    )
    expect(docSearch.resources.map(r => r.id).toSorted()).toEqual([
      'doc-primitive-array-context',
      'doc-scalar-context',
    ])

    // Bundle with primitive entry elements fails closed cleanly without crashing SQLite
    const bundleSearch = repository.search(
      context,
      'Bundle',
      new URLSearchParams('_total=accurate'),
      { accessFilter },
    )
    expect(bundleSearch.resources).toEqual([])

    // Provenance with primitive target elements fails closed cleanly without crashing SQLite
    const provSearch = repository.search(
      context,
      'Provenance',
      new URLSearchParams('_total=accurate'),
      { accessFilter },
    )
    expect(provSearch.resources).toEqual([])

    database.close()
  })

  it('creates FHIR resources atomically via createBatch with reference validation and conflict checks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-batch-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({ databasePath: join(directory, 'clinmesh.sqlite'), busyTimeoutMs: 5_000 })
    applyMigrations(database)
    const workspaces = new WorkspaceRepository(database)
    const context = { epoch: 'epoch-batch', workspaceId: 'workspace-batch' }
    workspaces.install({
      ...context,
      scenarioId: 'batch-contract',
      scenarioRunId: 'run-batch',
      workspaceName: '合成批量工作区',
    })
    const repository = new FhirRepository(database, {
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })

    const created = repository.createBatch(context, [
      {
        resourceType: 'Organization',
        id: 'org-1',
        active: true,
        name: '合成医院',
      },
      {
        resourceType: 'Location',
        id: 'loc-1',
        status: 'active',
        name: '随访工作区',
        managingOrganization: { reference: 'Organization/org-1' },
      },
      {
        resourceType: 'Practitioner',
        id: 'prac-1',
        active: true,
        name: [{ text: '合成随访护士' }],
      },
      {
        resourceType: 'PractitionerRole',
        id: 'role-1',
        active: true,
        practitioner: { reference: 'Practitioner/prac-1' },
        organization: { reference: 'Organization/org-1' },
        location: [{ reference: 'Location/loc-1' }],
      },
      {
        resourceType: 'Patient',
        id: 'patient-batch-1',
        active: true,
        name: [{ text: '合成批量患者' }],
      },
    ])
    expect(created.map(item => `${item.resourceType}/${item.id}`)).toEqual([
      'Organization/org-1',
      'Location/loc-1',
      'Practitioner/prac-1',
      'PractitionerRole/role-1',
      'Patient/patient-batch-1',
    ])
    expect(repository.read(context, 'PractitionerRole', 'role-1')?.meta?.versionId).toBe('1')
    expect(repository.search(context, 'Patient', new URLSearchParams('name=合成批量患者')).resources.map(item => item.id)).toEqual([
      'patient-batch-1',
    ])

    // Duplicate ID inside existing DB fails with CONFLICT
    expect(() => repository.createBatch(context, [
      { resourceType: 'Organization', id: 'org-1', active: true, name: '重复医院' },
    ])).toThrow(/already exists/i)

    // Broken local reference rolls back the entire batch atomically
    expect(() => repository.createBatch(context, [
      { resourceType: 'Practitioner', id: 'prac-rollback', active: true, name: [{ text: '回滚测试' }] },
      {
        resourceType: 'PractitionerRole',
        id: 'role-broken',
        active: true,
        practitioner: { reference: 'Practitioner/missing-prac' },
      },
    ])).toThrow(/reference target was not found/i)
    expect(() => repository.read(context, 'Practitioner', 'prac-rollback')).toThrow(/was not found/i)

    database.close()
  })
})
