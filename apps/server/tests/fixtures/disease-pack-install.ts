import assert from 'node:assert/strict'
import { adminDiseasePackEnablementResponseSchema, adminDiseasePackInstallResponseSchema } from '@clinmesh/contracts/disease-pack'
import type { ClinMeshFullRuntime } from '../../src/runtime.ts'
import { encodeDiseasePackArchive, readDiseasePackDirectory, type LoadedDiseasePackArtifact } from '../../src/modules/clinical-evidence/index.ts'

export async function packInstallInput(artifact: LoadedDiseasePackArtifact | string) {
  const snapshot = typeof artifact === 'string' ? readDiseasePackDirectory(artifact) : artifact
  return { archiveBase64: Buffer.from(await encodeDiseasePackArchive(snapshot)).toString('base64') }
}

export async function installAndEnableFixturePack(runtime: Pick<ClinMeshFullRuntime, 'app' | 'identity'>, cookie: string, artifact: LoadedDiseasePackArtifact | string, expectedRevision = 0) {
  const snapshot = typeof artifact === 'string' ? readDiseasePackDirectory(artifact) : artifact
  const actor = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }
  const installResponse = await runtime.app.request('/api/his/v1/admin/disease-packs/install', {
    method: 'POST', headers: { ...headers, 'idempotency-key': `fixture-install-${snapshot.contentHash}` }, body: JSON.stringify(await packInstallInput(snapshot)),
  })
  assert.equal(installResponse.status, 200, await installResponse.clone().text())
  const installed = adminDiseasePackInstallResponseSchema.parse(await installResponse.json())
  const response = await runtime.app.request(`/api/his/v1/admin/disease-packs/${snapshot.manifest.id}/enable`, {
    method: 'POST', headers: { ...headers, 'idempotency-key': `fixture-enable-${snapshot.contentHash}` },
    body: JSON.stringify({ scope: { kind: 'hospital' }, packVersion: snapshot.manifest.version, expectedRevision, note: '合成夹具显式启用' }),
  })
  assert.equal(response.status, 200, await response.clone().text())
  return { installed, enabled: adminDiseasePackEnablementResponseSchema.parse(await response.json()) }
}
