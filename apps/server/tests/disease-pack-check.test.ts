import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import packBaseline from '../../../data/manifests/disease-pack-baseline.json' with { type: 'json' }
import serverPackage from '../package.json' with { type: 'json' }
import {
  inspectDiseasePackDirectory,
  readLockedGuidelineSources,
  readOfficialOperatorLocks,
  runDiseasePackCheck,
  updateOfficialOperatorLockFile,
} from '../src/disease-pack-check.ts'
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

  it('locks LF line endings in .gitattributes for official and fixture disease packs', async () => {
    const content = await readFile(resolve(import.meta.dirname, '../../../.gitattributes'), 'utf8')
    const lines = content.split(/\r?\n/).map(line => line.trim())
    expect(lines).toContain('/apps/server/disease-packs/** text eol=lf')
    expect(lines).toContain('/apps/server/tests/fixtures/disease-packs/** text eol=lf')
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

  it('rejects official pack operator implementation changes when version is not bumped and accepts bumped versions', async () => {
    const opV1Source = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }\n`
    const opV1ModifiedSource = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 2 }); }\n`
    const opV1Sha = createHash('sha256').update(opV1Source, 'utf8').digest('hex')
    const opV1ModifiedSha = createHash('sha256').update(opV1ModifiedSource, 'utf8').digest('hex')

    const makePackWithOperator = async (version: number, source: string, sha256: string) => {
      const dir = await copySyntheticPack(files => {
        asDraft(files)
        files['manifest.json']!.operators = [
          {
            entryFile: 'operators/sample-op.js',
            id: 'sample-op',
            inputCategories: ['laboratory'],
            maxInputFacts: 16,
            outputKind: 'quantity',
            params: [],
            sha256,
            version,
          },
        ]
      }, false)
      await mkdir(join(dir, 'operators'), { recursive: true })
      await writeFile(join(dir, 'operators/sample-op.js'), source, 'utf8')
      const checksumFiles: Array<{ path: string; sha256: string }> = [
        { path: 'operators/sample-op.js', sha256 },
      ]
      for (const name of SPLIT_FILES) {
        const content = await readFile(join(dir, 'data', name), 'utf8')
        checksumFiles.push({
          path: `data/${name}`,
          sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
        })
      }
      checksumFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      await writeFile(join(dir, 'checksums.json'), `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`, 'utf8')
      return dir
    }

    const locked = [{ id: 'sample-op', implementationSha256: opV1Sha, version: 1 }]

    // 1. Unchanged implementation matching lock passes
    const matchingDir = await makePackWithOperator(1, opV1Source, opV1Sha)
    expect(inspectDiseasePackDirectory(matchingDir, {
      isNewPack: false,
      knownGuidelineSources,
      operatorLocks: locked,
      requireLockedOperators: true,
    }).problems).toEqual([])

    // 2. Modified implementation WITHOUT bumping version fails
    const tamperedDir = await makePackWithOperator(1, opV1ModifiedSource, opV1ModifiedSha)
    const tamperedRes = inspectDiseasePackDirectory(tamperedDir, {
      isNewPack: false,
      knownGuidelineSources,
      operatorLocks: locked,
      requireLockedOperators: true,
    })
    expect(tamperedRes.problems).toEqual([
      expect.stringContaining('sample-op@1'),
    ])

    // 3. Bumping version to 2 with new implementation is compatible, fails until lock is updated, then passes after lock update
    const bumpedDir = await makePackWithOperator(2, opV1ModifiedSource, opV1ModifiedSha)
    const missingLockRes = inspectDiseasePackDirectory(bumpedDir, {
      isNewPack: false,
      knownGuidelineSources,
      operatorLocks: locked,
      requireLockedOperators: true,
    })
    expect(missingLockRes.problems).toEqual([
      expect.stringContaining('sample-op@2'),
    ])

    const tempLockDir = await mkdtemp(join(tmpdir(), 'clinmesh-op-lock-'))
    directories.push(tempLockDir)
    const lockPath = join(tempLockDir, 'disease-pack-operators.lock.json')
    await writeFile(lockPath, `${JSON.stringify({ schemaVersion: 1, packs: { 'synthetic-test-syndrome': locked } }, null, 2)}\n`, 'utf8')

    // Attempting to overwrite v1 hash via updateOfficialOperatorLockFile must fail
    expect(() => updateOfficialOperatorLockFile(lockPath, 'synthetic-test-syndrome', [
      { id: 'sample-op', implementationSha256: opV1ModifiedSha, version: 1 },
    ])).toThrow(/sample-op@1/)

    // Appending v2 succeeds while preserving v1 history
    const updated = updateOfficialOperatorLockFile(lockPath, 'synthetic-test-syndrome', [
      { id: 'sample-op', implementationSha256: opV1ModifiedSha, version: 2 },
    ])
    expect(updated.packs['synthetic-test-syndrome']).toEqual([
      { id: 'sample-op', implementationSha256: opV1Sha, version: 1 },
      { id: 'sample-op', implementationSha256: opV1ModifiedSha, version: 2 },
    ])

    const reloaded = readOfficialOperatorLocks(tempLockDir)
    expect(inspectDiseasePackDirectory(bumpedDir, {
      isNewPack: false,
      knownGuidelineSources,
      operatorLocks: reloaded.packs['synthetic-test-syndrome'],
      requireLockedOperators: true,
    }).problems).toEqual([])
  })

  it('runs operator lock checks cleanly in a source copy without any .git directory', async () => {
    const gitlessRoot = await mkdtemp(join(tmpdir(), 'clinmesh-gitless-pack-check-'))
    directories.push(gitlessRoot)
    const packsRoot = join(gitlessRoot, 'apps/server/disease-packs')
    const manifestsDir = join(gitlessRoot, 'data/manifests')
    await mkdir(packsRoot, { recursive: true })
    await mkdir(manifestsDir, { recursive: true })

    // Copy guideline-release-manifest.json and an official pack into a directory completely outside any .git tree
    await cp(join(MANIFESTS_DIR, 'guideline-release-manifest.json'), join(manifestsDir, 'guideline-release-manifest.json'))
    const packDir = join(packsRoot, 'synthetic-test-syndrome')
    const sourcePack = await copySyntheticPack(files => {
      asDraft(files)
      files['manifest.json']!.status = 'active'
    })
    await cp(sourcePack, packDir, { recursive: true })

    // Add a real operator file and lock it via --update-operator-lock (no .git anywhere!)
    const opSource = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }\n`
    const opSha = createHash('sha256').update(opSource, 'utf8').digest('hex')
    await mkdir(join(packDir, 'operators'), { recursive: true })
    await writeFile(join(packDir, 'operators/calc.js'), opSource, 'utf8')
    const manifestJson = await readJson(join(packDir, 'manifest.json'))
    manifestJson.operators = [{
      entryFile: 'operators/calc.js',
      id: 'calc',
      inputCategories: ['laboratory'],
      maxInputFacts: 16,
      outputKind: 'quantity',
      params: [],
      sha256: opSha,
      version: 1,
    }]
    await writeFile(join(packDir, 'manifest.json'), `${JSON.stringify(manifestJson, null, 2)}\n`, 'utf8')
    const checksumsJson = await readJson(join(packDir, 'checksums.json')) as { files: Array<{ path: string; sha256: string }> }
    checksumsJson.files.push({ path: 'operators/calc.js', sha256: opSha })
    checksumsJson.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    await writeFile(join(packDir, 'checksums.json'), `${JSON.stringify(checksumsJson, null, 2)}\n`, 'utf8')

    // Seed baseline snapshot registering synthetic-test-syndrome as a known baseline pack
    const initialArtifact = readDiseasePackDirectory(packDir)
    await writeFile(
      join(manifestsDir, 'disease-pack-baseline.json'),
      `${JSON.stringify({
        packs: { 'synthetic-test-syndrome': initialArtifact.contentHash },
        platformVersion: serverPackage.version,
      }, null, 2)}\n`,
      'utf8',
    )
    await writeFile(
      join(manifestsDir, 'disease-pack-operators.lock.json'),
      `${JSON.stringify({ packs: { 'synthetic-test-syndrome': [] }, schemaVersion: 1 }, null, 2)}\n`,
      'utf8',
    )

    // Without lock entry -> fails cleanly (no git errors!)
    const unlockedRes = await runDiseasePackCheck(['synthetic-test-syndrome'], { manifestsDirectory: manifestsDir, packsRoot, skipExam: true })
    expect(unlockedRes.exitCode).toBe(1)
    expect(unlockedRes.summary.problems[0]).toContain('calc@1')

    // Append lock entry with --update-operator-lock -> succeeds without .git
    const updateRes = await runDiseasePackCheck(['synthetic-test-syndrome', '--update-operator-lock'], { manifestsDirectory: manifestsDir, packsRoot, skipExam: true })
    expect(updateRes.exitCode).toBe(0)

    // Normal check mode now passes without .git
    const checkRes = await runDiseasePackCheck(['synthetic-test-syndrome'], { manifestsDirectory: manifestsDir, packsRoot, skipExam: true })
    expect(checkRes.exitCode).toBe(0)
    expect(checkRes.summary.problems).toEqual([])

    // Mutate operator implementation without bumping version -> fails in check mode
    const mutatedSource = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 99 }); }\n`
    const mutatedSha = createHash('sha256').update(mutatedSource, 'utf8').digest('hex')
    await writeFile(join(packDir, 'operators/calc.js'), mutatedSource, 'utf8')
    ;(manifestJson.operators as Array<Record<string, unknown>>)[0]!.sha256 = mutatedSha
    await writeFile(join(packDir, 'manifest.json'), `${JSON.stringify(manifestJson, null, 2)}\n`, 'utf8')
    for (const entry of checksumsJson.files) {
      if (entry.path === 'operators/calc.js') entry.sha256 = mutatedSha
    }
    await writeFile(join(packDir, 'checksums.json'), `${JSON.stringify(checksumsJson, null, 2)}\n`, 'utf8')

    const tamperedCheck = await runDiseasePackCheck(['synthetic-test-syndrome'], { manifestsDirectory: manifestsDir, packsRoot, skipExam: true })
    expect(tamperedCheck.exitCode).toBe(1)
    expect(tamperedCheck.summary.problems[0]).toContain('calc@1')
    expect(tamperedCheck.summary.problems[0]).toContain('未升级版本号')
  })

  it('rejects a new pack promoted to active even after registering its operators in the operator lock file', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'clinmesh-new-pack-lock-vs-baseline-'))
    directories.push(workspaceRoot)
    const packsRoot = join(workspaceRoot, 'apps/server/disease-packs')
    const manifestsDir = join(workspaceRoot, 'data/manifests')
    await mkdir(packsRoot, { recursive: true })
    await mkdir(manifestsDir, { recursive: true })

    // Copy real baseline snapshot (does NOT include synthetic-test-syndrome) and guideline release manifest
    await cp(join(MANIFESTS_DIR, 'disease-pack-baseline.json'), join(manifestsDir, 'disease-pack-baseline.json'))
    await cp(join(MANIFESTS_DIR, 'guideline-release-manifest.json'), join(manifestsDir, 'guideline-release-manifest.json'))
    await cp(join(MANIFESTS_DIR, 'disease-pack-operators.lock.json'), join(manifestsDir, 'disease-pack-operators.lock.json'))

    // Create a brand new draft pack with an operator
    const packDir = join(packsRoot, 'synthetic-test-syndrome')
    const draftPack = await copySyntheticPack(asDraft)
    await cp(draftPack, packDir, { recursive: true })
    const opSource = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }\n`
    const opSha = createHash('sha256').update(opSource, 'utf8').digest('hex')
    await mkdir(join(packDir, 'operators'), { recursive: true })
    await writeFile(join(packDir, 'operators/calc.js'), opSource, 'utf8')
    const manifestJson = await readJson(join(packDir, 'manifest.json'))
    manifestJson.operators = [{
      entryFile: 'operators/calc.js',
      id: 'calc',
      inputCategories: ['laboratory'],
      maxInputFacts: 16,
      outputKind: 'quantity',
      params: [],
      sha256: opSha,
      version: 1,
    }]
    await writeFile(join(packDir, 'manifest.json'), `${JSON.stringify(manifestJson, null, 2)}\n`, 'utf8')
    const checksumsJson = await readJson(join(packDir, 'checksums.json')) as { files: Array<{ path: string; sha256: string }> }
    checksumsJson.files.push({ path: 'operators/calc.js', sha256: opSha })
    checksumsJson.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    await writeFile(join(packDir, 'checksums.json'), `${JSON.stringify(checksumsJson, null, 2)}\n`, 'utf8')

    // Step 1: Register operator lock while the new pack is draft -> succeeds and records synthetic-test-syndrome in lock file
    const lockRes = await runDiseasePackCheck(
      ['synthetic-test-syndrome', '--update-operator-lock'],
      { manifestsDirectory: manifestsDir, packsRoot, skipExam: true },
    )
    expect(lockRes.exitCode).toBe(0)
    expect(lockRes.summary.isNewPack).toBe(true)
    expect(readOfficialOperatorLocks(manifestsDir).packs['synthetic-test-syndrome']).toEqual([
      { id: 'calc', implementationSha256: opSha, version: 1 },
    ])

    // Step 2: Change new pack status to active WITHOUT being in disease-pack-baseline.json -> MUST reject
    manifestJson.status = 'active'
    await writeFile(join(packDir, 'manifest.json'), `${JSON.stringify(manifestJson, null, 2)}\n`, 'utf8')
    const activeRes = await runDiseasePackCheck(
      ['synthetic-test-syndrome'],
      { manifestsDirectory: manifestsDir, packsRoot, skipExam: true },
    )
    expect(activeRes.exitCode).toBe(1)
    expect(activeRes.summary.isNewPack).toBe(true)
    expect(activeRes.summary.problems).toEqual([
      expect.stringContaining('manifest.status 必须为 draft'),
    ])

    // Step 3: Even if disease-pack-baseline.json is missing, MUST fail rather than falling back to operator lock file
    await rm(join(manifestsDir, 'disease-pack-baseline.json'))
    await expect(runDiseasePackCheck(
      ['synthetic-test-syndrome'],
      { manifestsDirectory: manifestsDir, packsRoot, skipExam: true },
    )).rejects.toThrow(/ENOENT|disease-pack-baseline\.json/)
  })
})
