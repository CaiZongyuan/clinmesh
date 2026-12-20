import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
  integrationAssessmentConfirmedRecordSchema,
  integrationAssessmentDraftRecordSchema,
  type IntegrationAssessmentConfirmedRecord,
  type IntegrationAssessmentDraftRecord,
} from '@clinmesh/contracts/integration-assessment'
import { z } from 'zod'
import { replaceFileSync } from '../../../kernel/index.ts'

export const DEFAULT_INTEGRATION_ASSESSMENT_FILENAME = 'integration-assessment.json'

export const integrationAssessmentDocumentSchema = z.object({
  schemaVersion: z.literal(INTEGRATION_ASSESSMENT_SCHEMA_VERSION),
  workspaceId: z.string().trim().min(1).max(128),
  draft: integrationAssessmentDraftRecordSchema.nullable(),
  confirmed: integrationAssessmentConfirmedRecordSchema.nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export type IntegrationAssessmentDocument = z.infer<typeof integrationAssessmentDocumentSchema>

export interface IntegrationAssessmentStoreOptions {
  readonly filePath: string
  readonly replaceFile?: (tempPath: string, targetPath: string) => void
}

/**
 * 院内接入评估清单原子落盘存储（与 `runtime-assembly.json` 同目录，不修改 SQLite 权威表结构）。
 * 写入先落同目录临时文件，再经 `replaceFileSync` 原子替换；异常时清理临时文件并允许外层事务回滚补偿。
 */
export class IntegrationAssessmentStore {
  readonly filePath: string
  readonly #replaceFile: (tempPath: string, targetPath: string) => void

  constructor(options: IntegrationAssessmentStoreOptions) {
    this.filePath = resolve(options.filePath)
    this.#replaceFile = options.replaceFile ?? replaceFileSync
  }

  exists(): boolean {
    return existsSync(this.filePath)
  }

  removeIfExists(): void {
    rmSync(this.filePath, { force: true })
  }

  read(): IntegrationAssessmentDocument | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readFileSync(this.filePath, 'utf8')
    const parsedJson: unknown = JSON.parse(raw)
    return integrationAssessmentDocumentSchema.parse(parsedJson)
  }

  write(document: {
    readonly schemaVersion: typeof INTEGRATION_ASSESSMENT_SCHEMA_VERSION
    readonly workspaceId: string
    readonly draft: IntegrationAssessmentDraftRecord | null
    readonly confirmed: IntegrationAssessmentConfirmedRecord | null
    readonly updatedAt: string
  }): IntegrationAssessmentDocument {
    const validated = integrationAssessmentDocumentSchema.parse(document)
    const directory = dirname(this.filePath)
    mkdirSync(directory, { recursive: true })
    const tempPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`
    const serialized = `${JSON.stringify(validated, null, 2)}\n`
    try {
      writeFileSync(tempPath, serialized, 'utf8')
      this.#replaceFile(tempPath, this.filePath)
      return validated
    } catch (error) {
      try {
        rmSync(tempPath, { force: true })
      } catch {
        // 清理临时文件失败时保留原始写入异常。
      }
      throw error
    }
  }
}
