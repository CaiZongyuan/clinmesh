import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DiseasePackArtifactStore,
  encodeDiseasePackArchive,
} from '../src/modules/clinical-evidence/index.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-pack-store-'))
  tempDirs.push(dir)
  return dir
}

describe('DiseasePackArtifactStore 跨平台制品发布', () => {
  it('能正常落盘刷盘、读取并支持相同内容幂等重复发布', async () => {
    const root = makeTempRoot()
    const store = new DiseasePackArtifactStore(root)
    const artifact = artifactExamFixture()
    const archiveBytes = await encodeDiseasePackArchive(artifact)

    store.publish(archiveBytes, artifact)
    const loaded = store.read(artifact.contentHash)
    expect(loaded.contentHash).toBe(artifact.contentHash)
    expect([...loaded.files.keys()].sort()).toEqual([...artifact.files.keys()].sort())

    // 同一 contentHash 相同字节重复发布应幂等成功
    expect(() => store.publish(archiveBytes, artifact)).not.toThrow()
  })

  it('目标内容寻址位置存在不同制品字节时拒绝覆盖并抛 409 冲突', async () => {
    const root = makeTempRoot()
    const store = new DiseasePackArtifactStore(root)
    const first = artifactExamFixture()
    const firstBytes = await encodeDiseasePackArchive(first)
    store.publish(firstBytes, first)

    const second = artifactExamFixture({
      version: '9.9.9',
    })
    const secondBytes = await encodeDiseasePackArchive(second)
    // 将不同制品的归档字节写入同一目标路径以模拟内容寻址冲突
    const targetPath = join(root, 'disease-packs', `${second.contentHash}.tar.gz`)
    writeFileSync(targetPath, firstBytes)

    expect(() => store.publish(secondBytes, second)).toThrowError(expect.objectContaining({
      code: 'PACK_VERSION_CONTENT_CONFLICT',
      status: 409,
    }))
  })
})
