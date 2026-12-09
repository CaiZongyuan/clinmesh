import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import packBaseline from '../../../data/manifests/disease-pack-baseline.json' with { type: 'json' }
import serverPackage from '../package.json' with { type: 'json' }
import { inspectDiseasePackDirectory, readLockedGuidelineSources, runDiseasePackCheck } from '../src/disease-pack-check.ts'
import { readDiseasePackDirectory } from '../src/modules/clinical-evidence/index.ts'

const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')
const MANIFESTS_DIR = resolve(import.meta.dirname, '../../../data/manifests')
const SPLIT_FILES = ['triggers.json', 'stages.json', 'readiness.json', 'clinical.json', 'exam-suite.json', 'vocabulary.json', 'knowledge.json']

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
}

async function copySyntheticPack(mutate: (files: Record<string, Record<string, unknown>>) => void, updateChecksums = true) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-pack-check-'))
  directories.push(dir)
  await cp(SYNTHETIC_PACK_DIR, dir, { recursive: true })
  const files: Record<string, Record<string, unknown>> = { 'manifest.json': await readJson(join(dir, 'manifest.json')) }
  for (const name of SPLIT_FILES) files[name] = await readJson(join(dir, 'data', name))
  mutate(files)
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(files['manifest.json'], null, 2)}\n`)
  const checksumFiles: Array<{ path: string; sha256: string }> = []
  for (const name of [...SPLIT_FILES].sort((a, b) => a.localeCompare(b))) {
    const serialized = `${JSON.stringify(files[name], null, 2)}\n`
    await writeFile(join(dir, 'data', name), serialized)
    checksumFiles.push({
      path: `data/${name}`,
      sha256: createHash('sha256').update(serialized, 'utf8').digest('hex'),
    })
  }
  if (updateChecksums) {
    await writeFile(
      join(dir, 'checksums.json'),
      `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`,
    )
  }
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
  const knownGuidelineSources = readLockedGuidelineSources(MANIFESTS_DIR)

  it('matches the platform version and each baseline content hash to the source pack', () => {
    expect(packBaseline.platformVersion).toBe(serverPackage.version)
    const packs = Object.entries(packBaseline.packs)
    expect(packs.length).toBeGreaterThan(0)
    for (const [packId, contentHash] of packs) {
      const artifact = readDiseasePackDirectory(join(import.meta.dirname, '../disease-packs', packId))
      expect(artifact.pack.manifest.id, packId).toBe(packId)
      expect(artifact.contentHash, packId).toBe(contentHash)
    }
  })

  it('accepts a draft pack whose guideline references match the locked guideline release', async () => {
    const dir = await copySyntheticPack(asDraft)
    const result = inspectDiseasePackDirectory(dir, { isNewPack: true, knownGuidelineSources })
    expect(result.packId).toBe('synthetic-test-syndrome')
    expect(result.problems).toEqual([])
    expect(result.contentHash).toMatch(/^[a-f0-9]{64}$/)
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

  it('rejects an unlisted active pack from a source directory without Git metadata', async () => {
    const pack = await copySyntheticPack(files => {
      asDraft(files)
      files['manifest.json']!.status = 'active'
    })
    const packsRoot = await mkdtemp(join(tmpdir(), 'clinmesh-pack-source-'))
    directories.push(packsRoot)
    await cp(pack, join(packsRoot, 'synthetic-test-syndrome'), { recursive: true })
    await expect(runDiseasePackCheck(['synthetic-test-syndrome'], {
      packsRoot, manifestsDirectory: MANIFESTS_DIR,
    })).resolves.toMatchObject({
      exitCode: 1,
      summary: { isNewPack: true, problems: [expect.stringContaining('manifest.status 必须为 draft')] },
    })
  })

  it('reports checksum mismatch when a data file changes without updating checksums.json', async () => {
    const dir = await copySyntheticPack(asDraft, true)
    const stagesPath = join(dir, 'data', 'stages.json')
    const stagesJson = await readJson(stagesPath)
    stagesJson.stages = (stagesJson.stages as Array<Record<string, unknown>>).map((stage, idx) =>
      idx === 0 ? { ...stage, titleZh: '改过阶段标题但未更新校验和' } : stage)
    await writeFile(stagesPath, `${JSON.stringify(stagesJson, null, 2)}\n`)
    const result = inspectDiseasePackDirectory(dir, { isNewPack: true, knownGuidelineSources })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('data/stages.json')
    expect(result.problems[0]).toContain('文件校验和不符')
    expect(result.problems[0]).toMatch(/expected [a-f0-9]{64}, actual [a-f0-9]{64}/)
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
