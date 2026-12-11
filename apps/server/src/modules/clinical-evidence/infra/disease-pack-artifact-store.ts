import { closeSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { readDiseasePackArchiveFile, type LoadedDiseasePackArtifact } from './disease-pack-artifact-reader.ts'

export class DiseasePackArtifactStore {
  constructor(readonly root: string) {}

  read(contentHash: string): LoadedDiseasePackArtifact {
    return readDiseasePackArchiveFile(join(this.root, 'disease-packs', `${contentHash}.tar.gz`))
  }

  publish(bytes: Uint8Array, expected: LoadedDiseasePackArtifact): void {
    const directory = join(this.root, 'disease-packs')
    mkdirSync(directory, { recursive: true })
    const staging = mkdtempSync(join(directory, '.staging-'))
    const candidate = join(staging, 'artifact.tar.gz')
    const target = join(directory, `${expected.contentHash}.tar.gz`)
    const assertSameFiles = (actual: LoadedDiseasePackArtifact) => {
      if (actual.contentHash !== expected.contentHash || actual.files.size !== expected.files.size
        || [...expected.files].some(([name, content]) => !Buffer.from(content).equals(Buffer.from(actual.files.get(name) ?? [])))) {
        throw new DiseasePackValidationError('PACK_VERSION_CONTENT_CONFLICT', '内容寻址位置已有不同制品字节，禁止覆盖', 409)
      }
    }
    try {
      writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 })
      const descriptor = openSync(candidate, 'r')
      try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
      assertSameFiles(readDiseasePackArchiveFile(candidate))
      try {
        linkSync(candidate, target)
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
        assertSameFiles(readDiseasePackArchiveFile(target))
      }
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    const descriptor = openSync(directory, 'r')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
  }
}
