import { closeSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { create as createTar } from 'tar'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { assembleDiseasePackArtifact, readDiseasePackArchiveBytes, readDiseasePackArchiveFile, type LoadedDiseasePackArtifact } from './disease-pack-artifact-reader.ts'

export async function encodeDiseasePackArchive(snapshot: LoadedDiseasePackArtifact): Promise<Uint8Array> {
  const artifact = assembleDiseasePackArtifact(snapshot.files)
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-pack-archive-'))
  try {
    for (const [path, bytes] of artifact.files) {
      const target = join(directory, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 })
    }
    const chunks: Buffer[] = []
    for await (const chunk of createTar({ cwd: directory, gzip: true, portable: true, noMtime: true }, [...artifact.files.keys()].sort())) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    readDiseasePackArchiveBytes(bytes)
    return bytes
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

function writeAndSyncExclusiveFile(path: string, bytes: Uint8Array): void {
  const descriptor = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(descriptor, bytes)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

function syncDirectoryIfSupported(directory: string): void {
  if (process.platform === 'win32') return
  const descriptor = openSync(directory, 'r')
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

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
      writeAndSyncExclusiveFile(candidate, bytes)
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
    syncDirectoryIfSupported(directory)
  }
}
