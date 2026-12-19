import { relative, sep } from 'node:path'
import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import { planServerShards } from '../../scripts/ci/server-shards.ts'

class ServerSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config
    if (!shard) return files
    const paths = files.map(file => relative(root, file.moduleId).split(sep).join('/'))
    const selected = planServerShards(paths, shard.count)[shard.index - 1]
    if (!selected) throw new Error('服务端分片编号越界')
    const assigned = new Set(selected.files)
    return files.filter((_, index) => assigned.has(paths[index]!))
  }
}

export default defineConfig({
  test: {
    sequence: { sequencer: ServerSequencer },
    // Server 测试多为 file-backed SQLite 上的完整 HTTP 闭环，CI runner 比开发机慢数倍；默认 5 秒会让较长的闭环偶发超时。
    testTimeout: 15_000,
  },
})
