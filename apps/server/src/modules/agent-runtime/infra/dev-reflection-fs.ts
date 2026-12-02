import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type { AgentDevReflection } from '@clinmesh/contracts/agent-sessions'
import {
  formatDevReflectionMarkdown,
  redactSensitiveDevText,
  slugifyDevReflectionCategory,
} from '../domain/agent-dev-reflection-rules.ts'

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../../../../../..')

export function resolveDevReflectionDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return resolve(overrideDir)
  }
  return resolve(DEFAULT_REPO_ROOT, '.dev-reflections')
}

export async function persistDevReflectionToDisk(
  outputDir: string,
  reflection: AgentDevReflection,
  meta: { roleCode: string; sessionId: string },
): Promise<string> {
  const targetDir = resolve(outputDir)
  await mkdir(targetDir, { recursive: true })
  const datePrefix = reflection.createdAt.slice(0, 10)
  const shortId = reflection.reflectionId.replaceAll(/[^a-zA-Z0-9-]/g, '').slice(-10)
  const fileName = `${datePrefix}-${slugifyDevReflectionCategory(reflection.category)}-${shortId}.md`
  const fullPath = resolve(targetDir, fileName)
  const relToDir = relative(targetDir, fullPath)
  if (relToDir.startsWith('..') || isAbsolute(relToDir)) {
    throw new Error('Invalid dev reflection path.')
  }

  const markdown = formatDevReflectionMarkdown(reflection, meta)
  await writeFile(fullPath, markdown, 'utf8')

  const indexLine = JSON.stringify({
    reflectionId: reflection.reflectionId,
    createdAt: reflection.createdAt,
    source: reflection.source,
    category: reflection.category,
    title: redactSensitiveDevText(reflection.title),
    affectedTools: reflection.affectedTools,
    telemetry: reflection.telemetry,
    file: fileName,
  })
  await appendFile(resolve(targetDir, 'index.jsonl'), `${indexLine}\n`, 'utf8')

  const relToRepo = relative(DEFAULT_REPO_ROOT, fullPath).replaceAll('\\', '/')
  return relToRepo.startsWith('..') ? fileName : relToRepo
}
