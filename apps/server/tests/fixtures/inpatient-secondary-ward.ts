import { z } from 'zod'
import { cp, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { createClinMeshRuntime } from '../../src/runtime.ts'
import { epochPackScope, HOSPITAL_CATALOG_PORT, loadHospitalPackFromDir, resolveHospitalPackDir } from '../../src/modules/hospital-catalog/index.ts'

/** 显式安排旧双病区环境；生产默认环境只包含一个住院科、一个病区。 */
export async function addSecondaryInpatientWard(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>): Promise<void> {
  const context = z.object({ workspaceId: z.string(), epoch: z.string() }).parse(runtime.database.driver.prepare(
    'SELECT workspace_id workspaceId, active_epoch epoch FROM workspace WHERE workspace_id=?').get('workspace-demo'))
  const { database, fhir } = runtime
  database.driver.exec('BEGIN IMMEDIATE')
  try {
    if (database.driver.prepare('SELECT 1 FROM inpatient_ward WHERE workspace_id=? AND epoch=? AND ward_id=?')
      .get(context.workspaceId, context.epoch, 'ward-surgery') === undefined) {
      fhir.create(context, { resourceType: 'Organization', id: 'organization-inpatient-surgery', active: true,
        name: '合成住院外科', partOf: { reference: 'Organization/organization-clinmesh' } })
      fhir.create(context, { resourceType: 'Location', id: 'ward-surgery', status: 'active', name: '外科病区',
        managingOrganization: { reference: 'Organization/organization-inpatient-surgery' },
        form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'wa' }] } })
      database.driver.prepare('INSERT INTO inpatient_ward VALUES (?, ?, ?, ?, ?)')
        .run(context.workspaceId, context.epoch, 'ward-surgery', 'organization-inpatient-surgery', '外科病区')
      fhir.create(context, { resourceType: 'Location', id: 'room-surgery-101', status: 'active', name: '外科病区101室',
        partOf: { reference: 'Location/ward-surgery' }, managingOrganization: { reference: 'Organization/organization-inpatient-surgery' },
        form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'ro' }] } })
      for (const number of [1, 2, 3]) {
        const bedId = `bed-surgery-${number}`
        fhir.create(context, { resourceType: 'Location', id: bedId, status: 'active', name: `外科病区${number}床`,
          partOf: { reference: 'Location/room-surgery-101' }, managingOrganization: { reference: 'Organization/organization-inpatient-surgery' },
          form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'bd' }] } })
        database.driver.prepare('INSERT INTO inpatient_bed VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(context.workspaceId, context.epoch, bedId, 'ward-surgery', 'room-surgery-101', `${number}床`, 5000)
      }
      for (const roleCode of ['inpatient-doctor', 'ward-nurse']) fhir.create(context, {
        resourceType: 'PractitionerRole', id: `practitioner-role-${roleCode}-surgery`, active: true,
        practitioner: { reference: `Practitioner/practitioner-${roleCode}` },
        organization: { reference: 'Organization/organization-inpatient-surgery' }, code: [{ text: roleCode }],
        location: [{ reference: 'Location/ward-surgery' }],
      })
    }
    for (const roleCode of ['inpatient-doctor', 'ward-nurse']) {
      const roleId = `practitioner-role-${roleCode}-surgery`
      database.driver.prepare(`INSERT OR IGNORE INTO practitioner_role_binding
        (workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active)
        VALUES (?, ?, ?, ?, 'organization-inpatient-surgery', 'ward-surgery', 1)`)
        .run(context.workspaceId, roleId, `practitioner-${roleCode}`, roleCode)
      for (const membership of [`membership-${roleCode}`, 'membership-administrator']) database.driver.prepare(
        'INSERT OR IGNORE INTO membership_practitioner_role VALUES (?, ?, ?)').run(membership, context.workspaceId, roleId)
    }
    database.driver.exec('COMMIT')
  } catch (error) {
    database.driver.exec('ROLLBACK')
    throw error
  }
  const catalog = runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)
  const pack = catalog.getEpochBoundPack(context.workspaceId, context.epoch)
  if (pack === undefined) throw new Error('旧双病区夹具需要当前 Epoch 医院配置')
  if (!pack.organization.wards.some(ward => ward.id === 'ward-surgery')) {
    const directory = await mkdtemp(join(runtime.dataGovernance.runtimeDataDir, 'legacy-hospital-'))
    await cp(resolveHospitalPackDir(pack.packId), directory, { recursive: true })
    await writeFile(join(directory, 'pack.json'), JSON.stringify({ ...pack.raw, version: `${pack.version}-legacy-${context.epoch}`,
      organization: { ...pack.organization, wards: [...pack.organization.wards, {
        id: 'ward-surgery', name: '外科病区', department: 'surgery',
        organizationId: 'organization-inpatient-surgery', organizationName: '合成住院外科',
        rooms: [{ id: 'room-surgery-101', bedNumbers: [1, 2, 3], bedPriceFen: 5000 }],
      }] },
    }))
    const legacy = loadHospitalPackFromDir(directory)
    catalog.registerCompiledPack(legacy)
    runtime.dataGovernance.catalog.registerAsset({
      schemaVersion: 'clinmesh.asset.v1', id: legacy.packId, version: legacy.version,
      category: 'hospital', packKind: 'hospital-config-pack', title: '合成旧双病区配置',
      classification: 'synthetic', origin: 'authored-synthetic',
      source: { publisher: 'ClinMesh', sourceId: legacy.packId },
      license: { id: 'CC0-1.0', redistribution: true },
      storage: { format: 'clinmesh.hospital-pack.v1', uri: directory, sha256: legacy.contentHash },
      createdAt: '2026-08-24T00:00:00.000Z',
    })
    runtime.dataGovernance.catalog.switchPack({
      scope: epochPackScope(context.workspaceId, context.epoch), packKind: 'hospital-config-pack',
      packId: legacy.packId, version: legacy.version, activatedBy: 'synthetic-legacy-fixture', notes: '仅安排原 Epoch 的历史病区配置',
    })
  }
}
