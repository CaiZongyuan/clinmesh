import type {
  CompactEntityHubProjection,
  EntityHubProjection,
  HubEntityKind,
  HubEntityRecord,
} from '../../scripts/extractors/extract-entities.ts'

export const DEFAULT_PORTAL_LABEL_BY_KIND: Readonly<Record<HubEntityKind, string>> = {
  object: '在本体视图中查看',
  term: '在词典中查看',
  action: '在动作演练场中演练',
  rule: '在 11 模型全景中查看',
  operation: '在 Operation 目录中查看',
  module: '在分层架构图中查看',
  adr: '在决策时间线中查看',
  doc: '打开公开文档页',
}

export function resolveHubEntityPortalLabel(entity: Pick<HubEntityRecord, 'kind' | 'portalLabel'>): string {
  return entity.portalLabel ?? DEFAULT_PORTAL_LABEL_BY_KIND[entity.kind]
}

export function decodeEntityHub(data: CompactEntityHubProjection): EntityHubProjection {
  return {
    ...data,
    relations: data.relations.map(edge => ({
      ...edge,
      source: data.entities[edge.source]!.id,
      target: data.entities[edge.target]!.id,
    })),
  }
}
