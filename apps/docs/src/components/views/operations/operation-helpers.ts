import type {
  OperationCatalogEntry,
  OperationDomainSummary,
  OperationSchemaField,
  OperationSchemaTree,
} from '../../../../scripts/extractors/extract-operations.ts'

export interface ResourceTreeBranch {
  readonly key: string
  readonly resource: string
  readonly ops: readonly OperationCatalogEntry[]
}

export interface DomainTreeBranch {
  readonly key: string
  readonly skill: string
  readonly label: string
  readonly total: number
  readonly confirmCount: number
  readonly resources: readonly ResourceTreeBranch[]
}

function toKebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

function syntheticValueForField(field: OperationSchemaField, depth = 0): unknown {
  if (field.enumValues !== undefined && field.enumValues.length > 0) {
    return field.enumValues[0]
  }
  if (field.type.startsWith('const ')) {
    try {
      return JSON.parse(field.type.slice(6)) as unknown
    } catch {
      return field.type.slice(6)
    }
  }
  const baseType = field.type.split(' | ')[0] ?? field.type
  if (baseType.endsWith('[]') || baseType === 'array') {
    if (depth >= 2) return []
    if (field.children !== undefined && field.children.length > 0) {
      const obj: Record<string, unknown> = {}
      for (const child of field.children.slice(0, 5)) {
        if (child.name.startsWith('〈')) continue
        obj[child.name] = syntheticValueForField(child, depth + 1)
      }
      return [obj]
    }
    return [`<${toKebabCase(field.name)}-item>`]
  }
  if (field.children !== undefined && field.children.length > 0 && depth < 2) {
    const firstVariant = field.children[0]
    if (firstVariant !== undefined && firstVariant.name.startsWith('〈') && firstVariant.children !== undefined) {
      const obj: Record<string, unknown> = {}
      for (const child of firstVariant.children.slice(0, 6)) {
        obj[child.name] = syntheticValueForField(child, depth + 1)
      }
      return obj
    }
    const obj: Record<string, unknown> = {}
    for (const child of field.children.slice(0, 6)) {
      if (child.name.startsWith('〈')) continue
      obj[child.name] = syntheticValueForField(child, depth + 1)
    }
    return obj
  }
  const lower = field.name.toLowerCase()
  if (baseType.startsWith('integer') || baseType.startsWith('number')) {
    if (lower.includes('version')) return 1
    if (lower.includes('page') && !lower.includes('size')) return 1
    if (lower.includes('size') || lower.includes('limit')) return 20
    if (lower.includes('fen') || lower.includes('amount')) return 1200
    return 1
  }
  if (baseType === 'boolean') return true
  if (baseType.includes('uuid')) return '00000000-0000-4000-8000-000000000001'
  if (baseType.includes('date-time')) return '2026-01-15T09:30:00Z'
  if (lower.includes('token')) return '<commit-token-from-preview>'
  if (lower.includes('version')) return '1'
  return `<${toKebabCase(field.name)}>`
}

export function buildSyntheticPayload(tree: OperationSchemaTree): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  const prioritized = [
    ...tree.fields.filter(field => field.required),
    ...tree.fields.filter(field => !field.required).slice(0, 3),
  ]
  for (const field of prioritized.slice(0, 10)) {
    if (field.name.startsWith('〈')) continue
    payload[field.name] = syntheticValueForField(field, 0)
  }
  return payload
}

export function buildCliSnippet(op: OperationCatalogEntry): string {
  const lines: string[] = []
  const hasSimpleQueryFields =
    op.mode === 'query'
    && op.idempotency === 'none'
    && op.input.fields.every(field => field.children === undefined || field.children.length === 0)

  if (hasSimpleQueryFields) {
    const flags = op.input.fields
      .filter(field => field.required || ['page', 'pageSize', 'query', 'view', 'status'].includes(field.name))
      .slice(0, 5)
      .map((field) => {
        const val = field.enumValues?.[0]
          ?? (field.type.startsWith('integer') ? (field.name === 'pageSize' ? '20' : '1') : `<${toKebabCase(field.name)}>`)
        return `--${toKebabCase(field.name)} ${val}`
      })
    lines.push('# 1) 可选：检查操作最新输入 Schema')
    lines.push(`clinmesh operations schema ${op.id}`)
    lines.push('')
    lines.push('# 2) 执行只读查询（合成参数占位符）')
    lines.push(flags.length > 0 ? `${op.cliCommand} ${flags.join(' ')}` : op.cliCommand)
    return lines.join('\n')
  }

  const fileSlug = op.id.replace(/[^a-z0-9]+/gi, '-')
  lines.push('# 1) 读取操作契约与字段校验规则')
  lines.push(`clinmesh operations schema ${op.id}`)
  lines.push('')
  lines.push(`# 2) 提交合成输入载荷${op.idempotency === 'required' ? '（必须携带幂等键）' : ''}`)
  lines.push(
    op.idempotency === 'required'
      ? `${op.cliCommand} --input @${fileSlug}.json --idempotency-key <idempotency-key>`
      : `${op.cliCommand} --input @${fileSlug}.json`,
  )
  if (op.idempotency === 'required') {
    lines.push('')
    lines.push('# 3) 响应丢失或返回 ambiguous_outcome 时先查原 Command 回执，勿盲目重试')
    lines.push(`clinmesh command receipt get --operation-id ${op.id} --idempotency-key <idempotency-key>`)
  }
  return lines.join('\n')
}

export function buildHttpSnippet(op: OperationCatalogEntry): string {
  const payload = buildSyntheticPayload(op.input)
  const pathExample = op.path.replace(/:([a-zA-Z0-9_]+)/g, '<$1>')
  const headers = [
    `${op.method} ${pathExample} HTTP/1.1`,
    'Content-Type: application/json',
    `X-ClinMesh-Role: ${op.roles[0] ?? 'outpatient-doctor'}`,
  ]
  if (op.idempotency === 'required') {
    headers.push('Idempotency-Key: <uuid-v4-idempotency-key>')
  }
  if (op.method === 'GET' || Object.keys(payload).length === 0) {
    return headers.join('\n')
  }
  return `${headers.join('\n')}\n\n${JSON.stringify(payload, null, 2)}`
}

export function buildAgentToolSnippet(op: OperationCatalogEntry): string {
  return JSON.stringify(
    {
      tool: op.agentToolName,
      operationId: op.id,
      cliPath: op.cliPath,
      permissionTier: op.agentTier,
      requiresHumanConfirmation: op.agentTier === 'confirm',
      skill: op.skill,
      arguments: buildSyntheticPayload(op.input),
    },
    null,
    2,
  )
}

export function countSchemaFields(fields: readonly OperationSchemaField[]): number {
  let total = 0
  for (const field of fields) {
    total += 1
    if (field.children !== undefined) total += countSchemaFields(field.children)
  }
  return total
}

export function shortHttpMethod(method: OperationCatalogEntry['method']): {
  readonly text: string
  readonly tone: string
} {
  switch (method) {
    case 'GET':
      return { text: 'GET', tone: 'text-info' }
    case 'POST':
      return { text: 'POST', tone: 'text-success' }
    case 'PUT':
      return { text: 'PUT', tone: 'text-warning' }
    case 'DELETE':
      return { text: 'DEL', tone: 'text-destructive' }
  }
}

export function buildFacetedTreeBranches(
  ops: readonly OperationCatalogEntry[],
  domains: readonly OperationDomainSummary[],
): readonly DomainTreeBranch[] {
  const bySkill = new Map<string, OperationCatalogEntry[]>()
  for (const op of ops) {
    const list = bySkill.get(op.skill) ?? []
    list.push(op)
    bySkill.set(op.skill, list)
  }

  const domainLabelBySkill = new Map(domains.map(d => [d.skill, d.label]))
  const knownOrder = domains.map(d => d.skill)
  const orderedSkills = [
    ...knownOrder.filter(skill => bySkill.has(skill)),
    ...[...bySkill.keys()]
      .filter(skill => !knownOrder.includes(skill))
      .sort((a, b) => a.localeCompare(b)),
  ]

  return orderedSkills.map((skill) => {
    const skillOps = (bySkill.get(skill) ?? []).slice().sort((a, b) => a.id.localeCompare(b.id))
    const byRes = new Map<string, OperationCatalogEntry[]>()
    for (const op of skillOps) {
      const list = byRes.get(op.resource) ?? []
      list.push(op)
      byRes.set(op.resource, list)
    }

    const resources: ResourceTreeBranch[] = [...byRes.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([resource, resOps]) => ({
        key: `res:${skill}:${resource}`,
        resource,
        ops: resOps,
      }))

    return {
      key: `skill:${skill}`,
      skill,
      label: domainLabelBySkill.get(skill) ?? skillOps[0]?.domainLabel ?? skill,
      total: skillOps.length,
      confirmCount: skillOps.filter(op => op.agentTier === 'confirm').length,
      resources,
    }
  })
}
