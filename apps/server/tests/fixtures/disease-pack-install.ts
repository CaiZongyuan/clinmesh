import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { adminDiseasePackEnablementResponseSchema, adminDiseasePackInstallResponseSchema, DISEASE_PACK_DATA_SECTION_SCHEMAS, diseasePackSchema } from '@clinmesh/contracts/disease-pack'
import type { ClinMeshFullRuntime } from '../../src/runtime.ts'
import { assembleDiseasePackArtifact, encodeDiseasePackArchive, readDiseasePackDirectory, type LoadedDiseasePackArtifact } from '../../src/modules/clinical-evidence/index.ts'

export function fixtureDiseasePackArtifact(rawPack: unknown): LoadedDiseasePackArtifact {
  const pack = diseasePackSchema.parse(rawPack)
  assert.equal(pack.manifest.operators.length, 0, '包含算子的夹具须提供真实制品文件')
  const sections: Record<string, unknown> = { ...pack }
  const files = new Map<string, Uint8Array>()
  files.set('manifest.json', Buffer.from(JSON.stringify(pack.manifest)))
  const written = new Set<string>()
  for (const [path, schema] of Object.entries(DISEASE_PACK_DATA_SECTION_SCHEMAS)) {
    const content: Record<string, unknown> = {}
    for (const key of Object.keys(schema.shape)) {
      if (sections[key] !== undefined && !written.has(key)) {
        content[key] = sections[key]
        written.add(key)
      }
    }
    if (Object.keys(content).length > 0) files.set(path, Buffer.from(JSON.stringify(content)))
  }
  files.set('checksums.json', Buffer.from(JSON.stringify({ files: [...files]
    .filter(([path]) => path !== 'manifest.json')
    .map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })) })))
  return assembleDiseasePackArtifact(files)
}

export async function writeFixtureDiseasePack(root: string, rawPack: unknown): Promise<string> {
  const artifact = fixtureDiseasePackArtifact(rawPack)
  const directory = join(root, 'pack-fixtures', artifact.contentHash)
  for (const [path, bytes] of artifact.files) {
    const target = join(directory, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  return directory
}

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
