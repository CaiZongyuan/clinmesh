import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateAndParseDiseasePack } from '@clinmesh/core/disease-pack'
import { inspectDiseasePackDirectory, readLockedGuidelineSources } from '../src/disease-pack-check.ts'
import { computeDiseasePackFingerprint } from '../src/application/disease-pack-runtime-service.ts'

const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')
const REFERENCE_DATA_DIR = resolve(import.meta.dirname, '../reference-data')
const SPLIT_FILES = ['triggers.json', 'stages.json', 'readiness.json', 'clinical.json', 'exam-suite.json', 'vocabulary.json', 'knowledge.json']

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
}

async function copySyntheticPack(mutate: (files: Record<string, Record<string, unknown>>) => void, refingerprint = true) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-pack-check-'))
  directories.push(dir)
  await cp(SYNTHETIC_PACK_DIR, dir, { recursive: true })
  const files: Record<string, Record<string, unknown>> = { 'manifest.json': await readJson(join(dir, 'manifest.json')) }
  for (const name of SPLIT_FILES) files[name] = await readJson(join(dir, name))
  mutate(files)
  if (refingerprint) {
    const parsed = validateAndParseDiseasePack(Object.assign({ manifest: files['manifest.json'] }, ...SPLIT_FILES.map(name => files[name])))
    files['manifest.json']!.fingerprint = computeDiseasePackFingerprint(parsed as unknown as { manifest: Record<string, unknown> })
  }
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), `${JSON.stringify(content, null, 2)}\n`)
  return dir
}

// A default deployment registers no clinician reviewers, so authored packs carry trial knowledge only.
function asDraft(files: Record<string, Record<string, unknown>>) {
  files['manifest.json']!.status = 'draft'
  files['knowledge.json'] = JSON.parse(JSON.stringify(files['knowledge.json'])
    .replaceAll('"status":"clinician-reviewed"', '"status":"auto-verified"')
    .replaceAll('"status":"published"', '"status":"auto-verified"')) as Record<string, unknown>
}

describe('disease pack authoring check', () => {
  const knownGuidelineSources = readLockedGuidelineSources(REFERENCE_DATA_DIR)

  it('accepts a draft pack whose guideline references match the locked guideline release', async () => {
    const dir = await copySyntheticPack(asDraft)
    expect(inspectDiseasePackDirectory(dir, { isNewPack: true, knownGuidelineSources })).toEqual({
      packId: 'synthetic-test-syndrome',
      problems: [],
    })
  })

  it('rejects a new pack shipped as active because startup would activate it without approval', async () => {
    const dir = await copySyntheticPack(files => {
      asDraft(files)
      files['manifest.json']!.status = 'active'
    })
    const result = inspectDiseasePackDirectory(dir, { isNewPack: true, knownGuidelineSources })
    expect(result.problems).toEqual([expect.stringContaining('manifest.status 必须为 draft')])
    expect(inspectDiseasePackDirectory(dir, { isNewPack: false, knownGuidelineSources }).problems).toEqual([])
  })

  it('reports the expected fingerprint when manifest.fingerprint is stale', async () => {
    const dir = await copySyntheticPack(files => {
      asDraft(files)
      files['manifest.json']!.titleZh = '改过标题但没更新指纹'
    }, false)
    const result = inspectDiseasePackDirectory(dir, { isNewPack: true, knownGuidelineSources })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toMatch(/fingerprint mismatch: expected [a-f0-9]{64}/)
  })

  it('rejects guideline references whose source or file fingerprint is not in the locked release', async () => {
    const dir = await copySyntheticPack(files => {
      asDraft(files)
      const text = JSON.stringify(files['knowledge.json'])
        .replaceAll('"coronary-15-2021"', '"unlisted-society-2024"')
        .replaceAll('c2018438f6bfe9abf39cdfa813f6a6312de858bb6047ce18d9a01bff222ae9ad', 'a'.repeat(64))
      files['knowledge.json'] = JSON.parse(text) as Record<string, unknown>
    })
    const result = inspectDiseasePackDirectory(dir, { isNewPack: true, knownGuidelineSources })
    expect(result.problems).toEqual([
      expect.stringContaining('unlisted-society-2024'),
    ])
  })
})
