import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  hisOperationCatalog,
  type HisOperationDefinition,
} from '@clinmesh/contracts/his-operations'
import type {
  ActionFixturesDocument,
  BindingStatus,
  BindingVisibility,
  ClinMeshBindings,
  SourceAnchor,
} from './bindings.ts'
import {
  CLINMESH_STAGE_ORDER,
  isRelativeManifestPath,
  type AggregateRoot,
  type Attribute,
  type ModelCode,
  type OntologyParseError,
  type OntologySuite,
  type UIEvent,
} from './schema.ts'

export type DiagnosticTier = 'ERROR' | 'STAGE_WARNING'
export type DiagnosticScope = ModelCode | 'BINDINGS' | 'FIXTURES' | 'MANIFEST'

export interface ValidationDiagnostic {
  readonly id: string
  readonly tier: DiagnosticTier
  readonly code: string
  readonly scope: DiagnosticScope
  readonly elementId?: string | undefined
  readonly path?: string | undefined
  readonly messageZh: string
  readonly messageEn: string
}

export interface ValidationSummary {
  readonly aggregates: number
  readonly behaviors: number
  readonly rules: number
  readonly events: number
  readonly automations: number
  readonly actors: number
  readonly roles: number
  readonly permissions: number
  readonly flows: number
  readonly queryReports: number
  readonly screens: number
  readonly mappings: number
  readonly interfaces: number
  readonly boundObjects: number
  readonly boundOperations: number
  readonly fixtures: number
}

export interface ValidationReport {
  readonly valid: boolean
  readonly errorCount: number
  readonly warningCount: number
  readonly diagnostics: readonly ValidationDiagnostic[]
  readonly presentModels: readonly ModelCode[]
  readonly missingModels: readonly ModelCode[]
  readonly summary: ValidationSummary
}

export interface ValidateClinMeshOntologyOptions {
  readonly suite: OntologySuite
  readonly bindings?: ClinMeshBindings | undefined
  readonly actionFixtures?: ActionFixturesDocument | undefined
  readonly operationCatalog?: readonly HisOperationDefinition[] | undefined
  readonly repoRoot?: string | undefined
  readonly parseErrors?: readonly OntologyParseError[] | undefined
  readonly bindingParseErrors?: readonly { readonly filePath: string; readonly message: string }[] | undefined
}

const CALL_CHAIN_STEP_RANK: Readonly<Record<string, number>> = {
  DEVICE_SETUP: 1,
  VALIDATE: 1,
  BEHAVIOR_CALL: 2,
  EVENT_EMIT: 3,
  SCENARIO_CALL: 4,
  REPORT_CALL: 5,
  QUERY_REPORT: 5,
  TOGGLE_INPUT: 6,
  NAVIGATE: 6,
  CLOSE_MODAL: 6,
  EXIT: 6,
}

const LAYOUT_PAREN_IGNORE = new Set([
  'INPUT',
  'SELECT',
  'DATE_PICKER',
  'DATEPICKER',
  'NUMBER',
  'TABLE',
  'BUTTON',
  'TAB',
  'BADGE',
  'VIEWER',
  'REPORT_VIEWER',
  'CONTAINER',
  'TEXTBOX',
  'TEXTAREA',
  'COMBO',
  'POPUP_SELECT',
  'CHECKBOX',
  'RADIO',
  'SWITCH',
  'TOOLBAR',
  'MENU',
  'LISTVIEW',
  'GRID',
  'TREEVIEW',
  'TREE',
  'TIMER',
  'MODAL',
  'LABEL',
  'IMAGE',
  'FRAME',
  'OTHER',
  'OPTIONAL',
  'REQUIRED',
  'READONLY',
  'DISABLED',
  'AUTO',
  'DEFAULT',
  'ASC',
  'DESC',
  'YES',
  'NO',
  'ID',
  'PK',
  'FK',
  'JSON',
  'CSV',
  'XLSX',
  'PDF',
])

const IMPLICIT_PERSISTENCE_ATTRS = new Set([
  'id',
  'createdAt',
  'updatedAt',
  'createdBy',
  'updatedBy',
  'deletedAt',
  'version',
  'tenantId',
  'sortOrder',
])

const FORBIDDEN_PUBLIC_PATH_PATTERNS: readonly RegExp[] = [
  /^docs\/memory\//i,
  /^docs\/research\//i,
  /^references\//i,
  /^\.agents\//i,
  /^data\//i,
  /^imaging-assets\//i,
  /^pathology-assets\//i,
  /patient-case-truth/i,
  /synthetic[-_]case[-_]truth/i,
  /hidden[-_]fact/i,
]

const FORBIDDEN_PUBLIC_TEXT_PATH_PATTERN = /(?<![A-Za-z0-9_./-])(?:docs\/memory\/|docs\/research\/|\.agents\/|references\/|data\/)/i
const FORBIDDEN_PUBLIC_FIELD_NAME_PATTERN = /^(?:case[_-]?truth|hidden[_-]?facts?|truth[_-]?bundle|answer[_-]?key)$/i

export function extractLayoutElementIds(layout: string): {
  elementId: string
  requiredInLayout: boolean
}[] {
  const results: { elementId: string; requiredInLayout: boolean }[] = []
  const seen = new Set<string>()

  const pushEl = (id: string, req: boolean) => {
    if (!id) return
    if (!seen.has(id)) {
      seen.add(id)
      results.push({ elementId: id, requiredInLayout: req })
    } else if (req) {
      const existing = results.find((r) => r.elementId === id)
      if (existing) existing.requiredInLayout = true
    }
  }

  let match: RegExpExecArray | null

  const bracketRegex = /\[([a-zA-Z][a-zA-Z0-9_-]*)(\*)?(?:\s+[^\]]*)?\]/g
  while ((match = bracketRegex.exec(layout)) !== null) {
    const id = match[1]
    if (id) pushEl(id, Boolean(match[2]))
  }

  const braceRegex = /\{([a-zA-Z][a-zA-Z0-9_-]*)(\*)?(?:\s+[^}]*)?\}/g
  while ((match = braceRegex.exec(layout)) !== null) {
    const id = match[1]
    if (id) pushEl(id, Boolean(match[2]))
  }

  const parenRegex = /\(([a-zA-Z][a-zA-Z0-9_-]*)(\*)?\)/g
  while ((match = parenRegex.exec(layout)) !== null) {
    const candidate = match[1]
    if (!candidate) continue
    if (/^(?:SCR|FRM)[-_]/i.test(candidate)) continue
    if (LAYOUT_PAREN_IGNORE.has(candidate.toUpperCase())) continue
    pushEl(candidate, Boolean(match[2]))
  }

  const gridRegex = /@([a-zA-Z][a-zA-Z0-9_-]*)(\*)?/g
  while ((match = gridRegex.exec(layout)) !== null) {
    const id = match[1]
    if (id) pushEl(id, Boolean(match[2]))
  }

  return results
}

function normalizeAttrPath(pathStr: string): string {
  return pathStr.replace(/\[\d+\]|\[\*\]/g, '[]').trim()
}

function isForbiddenPublicPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').trim()
  return FORBIDDEN_PUBLIC_PATH_PATTERNS.some((pattern) => pattern.test(normalized))
}

function findForbiddenKeysDeep(value: unknown, prefix = ''): string[] {
  const hits: string[] = []
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      hits.push(...findForbiddenKeysDeep(item, `${prefix}[${index}]`))
    }
    return hits
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = prefix ? `${prefix}.${key}` : key
      if (FORBIDDEN_PUBLIC_FIELD_NAME_PATTERN.test(key)) {
        hits.push(nextPath)
      }
      hits.push(...findForbiddenKeysDeep(nested, nextPath))
    }
  }
  return hits
}

export function validateClinMeshOntology(
  options: ValidateClinMeshOntologyOptions,
): ValidationReport {
  const {
    suite,
    bindings,
    actionFixtures,
    operationCatalog = hisOperationCatalog,
    repoRoot,
    parseErrors = [],
    bindingParseErrors = [],
  } = options

  const diagnostics: ValidationDiagnostic[] = []
  const presentModels: ModelCode[] = []
  const missingModels: ModelCode[] = []

  const addDiagnostic = (diagnostic: ValidationDiagnostic): void => {
    diagnostics.push(diagnostic)
  }

  for (const [idx, err] of parseErrors.entries()) {
    addDiagnostic({
      id: `PARSE-${err.model}-${idx}`,
      tier: 'ERROR',
      code: 'SCHEMA_PARSE_ERROR',
      scope: err.model,
      path: err.filePath,
      messageZh: `模型 ${err.model} 解析或 Schema 校验失败：${err.message}`,
      messageEn: `Model ${err.model} parse/schema validation failed: ${err.message}`,
    })
  }

  for (const [idx, err] of bindingParseErrors.entries()) {
    addDiagnostic({
      id: `BINDING-PARSE-${idx}`,
      tier: 'ERROR',
      code: 'SCHEMA_PARSE_ERROR',
      scope: err.filePath.includes('fixture') ? 'FIXTURES' : 'BINDINGS',
      path: err.filePath,
      messageZh: `绑定文件 ${err.filePath} 解析失败：${err.message}`,
      messageEn: `Binding file ${err.filePath} parse failed: ${err.message}`,
    })
  }

  for (const stageInfo of CLINMESH_STAGE_ORDER) {
    const code = stageInfo.code
    if (suite[code]) {
      presentModels.push(code)
    } else {
      missingModels.push(code)
      addDiagnostic({
        id: `STAGE-MISSING-${code}`,
        tier: 'STAGE_WARNING',
        code: 'STAGE_MODEL_MISSING',
        scope: code,
        messageZh: `阶段 ${stageInfo.stage}（${code} ${stageInfo.displayLabelZh}）尚未编写，可按渐进式建模顺序后续补齐。`,
        messageEn: `Stage ${stageInfo.stage} (${code} ${stageInfo.displayLabelEn}) is not yet authored.`,
      })
    }
  }

  // Track global element IDs across distinct models
  const globalIds = new Map<string, { readonly scope: ModelCode; readonly kind: string }>()
  const registerGlobalId = (id: string, scope: ModelCode, kind: string): void => {
    const trimmed = id.trim()
    if (!trimmed) return
    const existing = globalIds.get(trimmed)
    if (existing !== undefined) {
      addDiagnostic({
        id: `GLOBAL-DUP-${scope}-${trimmed}`,
        tier: 'ERROR',
        code: existing.scope === scope ? `${scope}_DUPLICATE_ID` : 'GLOBAL_DUPLICATE_ID',
        scope,
        elementId: trimmed,
        messageZh: `标识符「${trimmed}」重复：已在 ${existing.scope} (${existing.kind}) 中声明，又出现在 ${scope} (${kind})。`,
        messageEn: `Duplicate ontology identifier "${trimmed}": already declared in ${existing.scope} (${existing.kind}) and repeated in ${scope} (${kind}).`,
      })
    } else {
      globalIds.set(trimmed, { scope, kind })
    }
  }

  // ─── Lookup Indexes ─────────────────────────────────────────────────────────
  const aggregateIds = new Set<string>()
  const canonicalAggByKey = new Map<string, AggregateRoot>()
  const canonicalAggByLowerKey = new Map<string, AggregateRoot>()
  const aggValidAttrPaths = new Map<string, Set<string>>()
  const dictionaryTypes = new Map<string, Map<string, Set<string>>>()
  const associationIds = new Set<string>()

  const resolveCanonicalAgg = (ref: string | undefined): AggregateRoot | undefined => {
    if (!ref) return undefined
    const direct = canonicalAggByKey.get(ref) ?? canonicalAggByLowerKey.get(ref.toLowerCase())
    if (direct) return direct
    if (ref.includes('.')) {
      const prefix = ref.split('.')[0]
      if (prefix) {
        return canonicalAggByKey.get(prefix) ?? canonicalAggByLowerKey.get(prefix.toLowerCase())
      }
    }
    return undefined
  }

  // ─── M1 Object Model Validation ─────────────────────────────────────────────
  if (suite.M1) {
    for (const dict of suite.M1.data_dictionaries) {
      registerGlobalId(dict.id, 'M1', 'DataDictionary')
      const typeMap = new Map<string, Set<string>>()
      for (const dictType of dict.types) {
        const enabledCodes = new Set<string>()
        for (const item of dictType.items) {
          if (item.enabled) enabledCodes.add(item.code)
        }
        typeMap.set(dictType.typeCode, enabledCodes)
      }
      dictionaryTypes.set(dict.id, typeMap)
    }

    const seenAggKeys = new Map<string, string>()

    for (const agg of suite.M1.aggregates) {
      registerGlobalId(agg.id, 'M1', 'AggregateRoot')
      const trimmedName = agg.name.trim()
      const trimmedAlias = agg.alias.trim()

      if (!trimmedName) {
        addDiagnostic({
          id: `M1-EMPTY-AGG-NAME-${agg.id}`,
          tier: 'ERROR',
          code: 'M1_EMPTY_AGGREGATE_NAME',
          scope: 'M1',
          elementId: agg.id,
          messageZh: `业务对象「${agg.id}」的名称不能为空。`,
          messageEn: `Aggregate "${agg.id}" name must not be empty.`,
        })
      }

      if (!agg.description?.trim()) {
        addDiagnostic({
          id: `M1-DESC-WARN-${agg.id}`,
          tier: 'STAGE_WARNING',
          code: 'MISSING_OPTIONAL_DESCRIPTION',
          scope: 'M1',
          elementId: agg.id,
          messageZh: `业务对象「${agg.id}」缺少可选说明 description。`,
          messageEn: `Aggregate "${agg.id}" is missing optional description.`,
        })
      }

      for (const key of new Set([trimmedName, trimmedAlias].filter(Boolean))) {
        const existingOwner = seenAggKeys.get(key)
        if (existingOwner && existingOwner !== agg.id) {
          addDiagnostic({
            id: `M1-DUP-AGG-NAME-${agg.id}-${key}`,
            tier: 'ERROR',
            code: 'M1_DUPLICATE_AGGREGATE_NAME',
            scope: 'M1',
            elementId: agg.id,
            messageZh: `业务对象名称「${key}」已被「${existingOwner}」占用，不能重名。`,
            messageEn: `Aggregate name/alias "${key}" is already used by "${existingOwner}".`,
          })
        } else {
          seenAggKeys.set(key, agg.id)
        }
      }

      aggregateIds.add(agg.id)
      aggregateIds.add(agg.name)
      aggregateIds.add(agg.alias)
      if (!canonicalAggByKey.has(agg.id)) canonicalAggByKey.set(agg.id, agg)
      if (trimmedName && !canonicalAggByKey.has(agg.name)) canonicalAggByKey.set(agg.name, agg)
      if (trimmedAlias && !canonicalAggByKey.has(agg.alias)) canonicalAggByKey.set(agg.alias, agg)
      if (agg.id.trim() && !canonicalAggByLowerKey.has(agg.id.trim().toLowerCase())) {
        canonicalAggByLowerKey.set(agg.id.trim().toLowerCase(), agg)
      }
      if (trimmedName && !canonicalAggByLowerKey.has(trimmedName.toLowerCase())) {
        canonicalAggByLowerKey.set(trimmedName.toLowerCase(), agg)
      }
      if (trimmedAlias && !canonicalAggByLowerKey.has(trimmedAlias.toLowerCase())) {
        canonicalAggByLowerKey.set(trimmedAlias.toLowerCase(), agg)
      }
      for (const ent of agg.entities) {
        aggregateIds.add(`${agg.name}.${ent.name}`)
      }
    }

    const validateM1Attribute = (
      agg: AggregateRoot,
      attr: Attribute,
      pathPrefix: string,
      voNames: Set<string>,
    ): void => {
      if (FORBIDDEN_PUBLIC_FIELD_NAME_PATTERN.test(attr.name)) {
        addDiagnostic({
          id: `M1-PRIVACY-ATTR-${agg.id}-${pathPrefix}`,
          tier: 'ERROR',
          code: 'PUBLIC_VISIBILITY_PRIVACY_LEAK',
          scope: 'M1',
          elementId: agg.id,
          path: pathPrefix,
          messageZh: `公开业务对象「${agg.name}」禁止暴露仿真私有属性「${attr.name}」。`,
          messageEn: `Public aggregate "${agg.name}" must not expose private simulation attribute "${attr.name}".`,
        })
      }

      if (attr.type === 'AggregateRootRef') {
        if (!attr.targetAggregate) {
          addDiagnostic({
            id: `M1-AGG-REF-EMPTY-${agg.id}-${pathPrefix}`,
            tier: 'ERROR',
            code: 'M1_MISSING_TARGET_AGGREGATE',
            scope: 'M1',
            elementId: agg.id,
            path: pathPrefix,
            messageZh: `聚合「${agg.name}」属性「${attr.name}」类型为 AggregateRootRef，必须声明 targetAggregate。`,
            messageEn: `Attribute "${attr.name}" on "${agg.name}" is AggregateRootRef and must declare targetAggregate.`,
          })
        } else if (!aggregateIds.has(attr.targetAggregate)) {
          addDiagnostic({
            id: `M1-DANGLING-AGG-REF-${agg.id}-${pathPrefix}`,
            tier: 'ERROR',
            code: 'M1_DANGLING_AGGREGATE_REF',
            scope: 'M1',
            elementId: agg.id,
            path: pathPrefix,
            messageZh: `聚合「${agg.name}」属性「${attr.name}」引用了不存在的目标对象「${attr.targetAggregate}」。`,
            messageEn: `Attribute "${attr.name}" on "${agg.name}" references unknown aggregate "${attr.targetAggregate}".`,
          })
        }
      }

      if (attr.type === 'DictionaryRef') {
        if (attr.enumValues && attr.enumValues.length > 0) {
          addDiagnostic({
            id: `M1-DICT-ENUM-CONFLICT-${agg.id}-${pathPrefix}`,
            tier: 'ERROR',
            code: 'M1_DICT_ENUM_CONFLICT',
            scope: 'M1',
            elementId: agg.id,
            path: pathPrefix,
            messageZh: `属性「${attr.name}」类型为 DictionaryRef，不得同时声明 enumValues。`,
            messageEn: `Attribute "${attr.name}" of type DictionaryRef must not also declare enumValues.`,
          })
        }
        if (!attr.dictionaryRef) {
          addDiagnostic({
            id: `M1-DICT-REF-MISSING-${agg.id}-${pathPrefix}`,
            tier: 'ERROR',
            code: 'M1_DICT_REF_MISSING',
            scope: 'M1',
            elementId: agg.id,
            path: pathPrefix,
            messageZh: `属性「${attr.name}」类型为 DictionaryRef，必须提供 dictionaryRef。`,
            messageEn: `Attribute "${attr.name}" of type DictionaryRef must provide dictionaryRef.`,
          })
        } else {
          const typesForDict = dictionaryTypes.get(attr.dictionaryRef.dictionaryId)
          const enabledCodes = typesForDict?.get(attr.dictionaryRef.typeCode)
          if (!typesForDict || !enabledCodes) {
            addDiagnostic({
              id: `M1-DICT-DANGLING-${agg.id}-${pathPrefix}`,
              tier: 'ERROR',
              code: 'M1_DANGLING_DICTIONARY_REF',
              scope: 'M1',
              elementId: agg.id,
              path: pathPrefix,
              messageZh: `属性「${attr.name}」引用了不存在的数据字典 ${attr.dictionaryRef.dictionaryId}.${attr.dictionaryRef.typeCode}。`,
              messageEn: `Attribute "${attr.name}" references unknown dictionary ${attr.dictionaryRef.dictionaryId}.${attr.dictionaryRef.typeCode}.`,
            })
          } else if (
            attr.defaultValue !== undefined &&
            attr.defaultValue !== null &&
            attr.defaultValue !== '' &&
            !enabledCodes.has(String(attr.defaultValue))
          ) {
            addDiagnostic({
              id: `M1-DICT-DEFAULT-${agg.id}-${pathPrefix}`,
              tier: 'ERROR',
              code: 'M1_INVALID_DICTIONARY_DEFAULT',
              scope: 'M1',
              elementId: agg.id,
              path: pathPrefix,
              messageZh: `属性「${attr.name}」默认值「${String(attr.defaultValue)}」不在字典启用项中。`,
              messageEn: `Attribute "${attr.name}" defaultValue "${String(attr.defaultValue)}" is not an enabled dictionary code.`,
            })
          }
        }
      }

      if (attr.type === 'ValueObject' && (!attr.valueObjectRef || !voNames.has(attr.valueObjectRef))) {
        addDiagnostic({
          id: `M1-VO-DANGLING-${agg.id}-${pathPrefix}`,
          tier: 'ERROR',
          code: 'M1_DANGLING_VALUE_OBJECT_REF',
          scope: 'M1',
          elementId: agg.id,
          path: pathPrefix,
          messageZh: `属性「${attr.name}」引用了不存在的值对象「${attr.valueObjectRef ?? ''}」。`,
          messageEn: `Attribute "${attr.name}" references non-existent ValueObject "${attr.valueObjectRef ?? ''}".`,
        })
      }

      for (const rule of attr.refRules ?? []) {
        if (!/\bvalue\b/.test(rule.expression)) {
          addDiagnostic({
            id: `M1-REFRULE-VALUE-${agg.id}-${pathPrefix}-${rule.name}`,
            tier: 'ERROR',
            code: 'M1_REFRULE_INVALID_EXPRESSION',
            scope: 'M1',
            elementId: agg.id,
            path: `${pathPrefix}.refRules.${rule.name}`,
            messageZh: `属性「${attr.name}」规则「${rule.name}」表达式必须使用 value 引用当前属性值。`,
            messageEn: `Attribute rule "${rule.name}" on "${attr.name}" must reference "value" in its expression.`,
          })
        }
      }
    }

    const validateAttributeGroupNames = (
      agg: AggregateRoot,
      attrList: readonly Attribute[],
      groupPath: string,
    ): void => {
      const seenNames = new Set<string>()
      const seenLabels = new Set<string>()
      for (const [idx, attr] of attrList.entries()) {
        const trimmedName = attr.name.trim()
        const trimmedLabel = attr.label.trim()
        if (!trimmedName || !trimmedLabel) {
          addDiagnostic({
            id: `M1-EMPTY-ATTR-NAME-${agg.id}-${groupPath}-${idx}`,
            tier: 'ERROR',
            code: 'M1_EMPTY_ATTRIBUTE_NAME',
            scope: 'M1',
            elementId: agg.id,
            path: `${groupPath}.${trimmedName || String(idx)}`,
            messageZh: `业务对象「${agg.alias || agg.name}」中存在空字段名或标签。`,
            messageEn: `Aggregate "${agg.name}" has an attribute with empty name or label.`,
          })
          continue
        }
        if (seenNames.has(trimmedName)) {
          addDiagnostic({
            id: `M1-DUP-ATTR-NAME-${agg.id}-${groupPath}-${trimmedName}`,
            tier: 'ERROR',
            code: 'M1_DUPLICATE_ATTRIBUTE_NAME',
            scope: 'M1',
            elementId: agg.id,
            path: `${groupPath}.${trimmedName}`,
            messageZh: `业务对象「${agg.alias || agg.name}」中存在重复字段标识「${trimmedName}」。`,
            messageEn: `Duplicate attribute name "${trimmedName}" on "${agg.name}".`,
          })
        }
        seenNames.add(trimmedName)
        if (seenLabels.has(trimmedLabel)) {
          addDiagnostic({
            id: `M1-DUP-ATTR-LABEL-${agg.id}-${groupPath}-${trimmedLabel}`,
            tier: 'ERROR',
            code: 'M1_DUPLICATE_ATTRIBUTE_NAME',
            scope: 'M1',
            elementId: agg.id,
            path: `${groupPath}.${trimmedName}`,
            messageZh: `业务对象「${agg.alias || agg.name}」中存在重复字段标签「${trimmedLabel}」。`,
            messageEn: `Duplicate attribute label "${trimmedLabel}" on "${agg.name}".`,
          })
        }
        seenLabels.add(trimmedLabel)
      }
    }

    for (const agg of suite.M1.aggregates) {
      const attrs = new Set<string>(['id'])
      const voNames = new Set<string>()
      const voByKey = new Map<string, AggregateRoot['valueObjects'][number]>()

      validateAttributeGroupNames(agg, agg.attributes, `aggregates.${agg.id}.attributes`)

      for (const [invIdx, inv] of agg.invariants.entries()) {
        if (!inv.violationMessage.trim()) {
          addDiagnostic({
            id: `M1-EMPTY-INV-MSG-${agg.id}-${inv.name || invIdx}`,
            tier: 'ERROR',
            code: 'M1_EMPTY_INVARIANT_MESSAGE',
            scope: 'M1',
            elementId: agg.id,
            messageZh: `业务对象「${agg.alias || agg.name}」的不变量提示不能为空。`,
            messageEn: `Invariant "${inv.name}" on "${agg.name}" must have a non-empty violationMessage.`,
          })
        }
      }

      for (const vo of agg.valueObjects) {
        voNames.add(vo.name)
        voNames.add(vo.alias)
        voByKey.set(vo.name, vo)
        voByKey.set(vo.alias, vo)
        attrs.add(vo.name)
        attrs.add(vo.alias)
        validateAttributeGroupNames(
          agg,
          vo.attributes,
          `aggregates.${agg.id}.valueObjects.${vo.name}.attributes`,
        )
        for (const voAttr of vo.attributes) {
          attrs.add(voAttr.name)
          attrs.add(`${vo.name}.${voAttr.name}`)
          attrs.add(`${vo.alias}.${voAttr.name}`)
          validateM1Attribute(
            agg,
            voAttr,
            `aggregates.${agg.id}.valueObjects.${vo.name}.attributes.${voAttr.name}`,
            voNames,
          )
        }
      }

      for (const attr of agg.attributes) {
        attrs.add(attr.name)
        if (attr.type === 'ValueObject' && attr.valueObjectRef) {
          const targetVo = voByKey.get(attr.valueObjectRef)
          if (targetVo) {
            for (const voAttr of targetVo.attributes) {
              attrs.add(`${attr.name}.${voAttr.name}`)
            }
          }
        }
        validateM1Attribute(agg, attr, `aggregates.${agg.id}.attributes.${attr.name}`, voNames)
      }

      for (const ent of agg.entities) {
        attrs.add(ent.name)
        attrs.add(ent.alias)
        attrs.add(`${ent.name}[]`)
        attrs.add(`${ent.alias}[]`)
        attrs.add(ent.localId)
        attrs.add(`${ent.name}.${ent.localId}`)
        attrs.add(`${ent.name}[].${ent.localId}`)
        attrs.add(`${ent.alias}.${ent.localId}`)
        attrs.add(`${ent.alias}[].${ent.localId}`)
        attrs.add(`items[].${ent.localId}`)
        validateAttributeGroupNames(
          agg,
          ent.attributes,
          `aggregates.${agg.id}.entities.${ent.name}.attributes`,
        )
        for (const entAttr of ent.attributes) {
          attrs.add(entAttr.name)
          attrs.add(`${ent.name}.${entAttr.name}`)
          attrs.add(`${ent.name}[].${entAttr.name}`)
          attrs.add(`${ent.alias}.${entAttr.name}`)
          attrs.add(`${ent.alias}[].${entAttr.name}`)
          attrs.add(`items[].${entAttr.name}`)
          attrs.add(`entities.${ent.name}.${entAttr.name}`)
          if (entAttr.type === 'ValueObject' && entAttr.valueObjectRef) {
            const targetVo = voByKey.get(entAttr.valueObjectRef)
            if (targetVo) {
              for (const voAttr of targetVo.attributes) {
                attrs.add(`${ent.name}.${entAttr.name}.${voAttr.name}`)
                attrs.add(`${ent.name}[].${entAttr.name}.${voAttr.name}`)
              }
            }
          }
          validateM1Attribute(
            agg,
            entAttr,
            `aggregates.${agg.id}.entities.${ent.name}.attributes.${entAttr.name}`,
            voNames,
          )
        }
      }

      aggValidAttrPaths.set(agg.id, attrs)
    }

    for (const assoc of suite.M1.aggregate_associations) {
      registerGlobalId(assoc.id, 'M1', 'AggregateAssociation')
      associationIds.add(assoc.id)
      const srcAgg = resolveCanonicalAgg(assoc.sourceAggregate)
      const tgtAgg = resolveCanonicalAgg(assoc.targetAggregate)
      if (!srcAgg) {
        addDiagnostic({
          id: `M1-ASSOC-SRC-${assoc.id}`,
          tier: 'ERROR',
          code: 'M1_DANGLING_ASSOCIATION_SOURCE',
          scope: 'M1',
          elementId: assoc.id,
          messageZh: `聚合关联「${assoc.id}」来源对象「${assoc.sourceAggregate}」不存在。`,
          messageEn: `Association "${assoc.id}" sourceAggregate "${assoc.sourceAggregate}" does not exist.`,
        })
      } else if (assoc.referenceField) {
        const validPaths = aggValidAttrPaths.get(srcAgg.id)
        const normField = normalizeAttrPath(assoc.referenceField)
        if (validPaths && !validPaths.has(normField)) {
          addDiagnostic({
            id: `M1-ASSOC-FIELD-${assoc.id}`,
            tier: 'ERROR',
            code: 'M1_DANGLING_ASSOCIATION_FIELD',
            scope: 'M1',
            elementId: assoc.id,
            messageZh: `聚合关联「${assoc.id}」关联字段「${assoc.referenceField}」在「${srcAgg.name}」中不存在。`,
            messageEn: `Association "${assoc.id}" referenceField "${assoc.referenceField}" does not exist on "${srcAgg.name}".`,
          })
        }
      }
      if (!tgtAgg) {
        addDiagnostic({
          id: `M1-ASSOC-TGT-${assoc.id}`,
          tier: 'ERROR',
          code: 'M1_DANGLING_ASSOCIATION_TARGET',
          scope: 'M1',
          elementId: assoc.id,
          messageZh: `聚合关联「${assoc.id}」目标对象「${assoc.targetAggregate}」不存在。`,
          messageEn: `Association "${assoc.id}" targetAggregate "${assoc.targetAggregate}" does not exist.`,
        })
      }
    }
  }

  // Build secondary indexes + register global IDs
  const behaviorIds = new Set<string>()
  const behaviorById = new Map<string, NonNullable<OntologySuite['M2']>['behaviors'][number]>()
  if (suite.M2) {
    for (const behavior of suite.M2.behaviors) {
      registerGlobalId(behavior.id, 'M2', 'BusinessAction')
      behaviorIds.add(behavior.id)
      behaviorById.set(behavior.id, behavior)
    }
  }

  const ruleIds = new Set<string>()
  const ruleById = new Map<string, NonNullable<OntologySuite['M3']>['rules'][number]>()
  if (suite.M3) {
    for (const rule of suite.M3.rules) {
      registerGlobalId(rule.id, 'M3', 'BusinessRule')
      ruleIds.add(rule.id)
      ruleById.set(rule.id, rule)
    }
  }

  const eventIds = new Set<string>()
  const eventById = new Map<string, NonNullable<OntologySuite['ME']>['events'][number]>()
  if (suite.ME) {
    for (const ev of suite.ME.events) {
      registerGlobalId(ev.id, 'ME', 'DomainEvent')
      eventIds.add(ev.id)
      eventById.set(ev.id, ev)
    }
  }

  const automationIds = new Set<string>()
  if (suite.M4) {
    for (const sc of suite.M4.event_scenarios) {
      registerGlobalId(sc.id, 'M4', 'Automation')
      automationIds.add(sc.id)
    }
  }

  const actorIds = new Set<string>()
  const externalActorIds = new Set<string>()
  const roleIds = new Set<string>()
  const roleById = new Map<string, NonNullable<OntologySuite['M5']>['roles'][number]>()
  const permissionGroupIds = new Set<string>()
  const permissionIds = new Set<string>()
  if (suite.M5) {
    for (const actor of suite.M5.actors) {
      registerGlobalId(actor.id, 'M5', 'Actor')
      actorIds.add(actor.id)
      if (actor.actorType === 'EXTERNAL_ENTITY') externalActorIds.add(actor.id)
    }
    for (const role of suite.M5.roles) {
      registerGlobalId(role.id, 'M5', 'PractitionerRole')
      roleIds.add(role.id)
      roleById.set(role.id, role)
    }
    for (const group of suite.M5.permissionGroups ?? []) {
      registerGlobalId(group.id, 'M5', 'PermissionGroup')
      permissionGroupIds.add(group.id)
    }
    for (const perm of suite.M5.permissions) {
      registerGlobalId(perm.id, 'M5', 'AuthorizationPolicy')
      permissionIds.add(perm.id)
    }
  }

  const flowIds = new Set<string>()
  const flowById = new Map<string, NonNullable<OntologySuite['M6']>['flows'][number]>()
  if (suite.M6) {
    for (const flow of suite.M6.flows) {
      registerGlobalId(flow.id, 'M6', 'Workflow')
      flowIds.add(flow.id)
      flowById.set(flow.id, flow)
    }
  }

  const reportIds = new Set<string>()
  const reportById = new Map<string, NonNullable<OntologySuite['M7']>['query_reports'][number]>()
  if (suite.M7) {
    for (const qr of suite.M7.query_reports) {
      registerGlobalId(qr.id, 'M7', 'QueryReport')
      reportIds.add(qr.id)
      reportById.set(qr.id, qr)
    }
  }

  const screenIds = new Set<string>()
  const allUiElementIds = new Set<string>()
  const allUiEventIds = new Set<string>()
  const uiEventById = new Map<string, { readonly screenId: string; readonly event: UIEvent }>()
  if (suite.MU) {
    for (const screen of suite.MU.screens) {
      registerGlobalId(screen.screenId, 'MU', 'Screen')
      screenIds.add(screen.screenId)
      const seenElIds = new Set<string>()
      for (const el of screen.elements) {
        if (seenElIds.has(el.elementId)) {
          addDiagnostic({
            id: `MU-DUP-EL-${screen.screenId}-${el.elementId}`,
            tier: 'ERROR',
            code: 'MU_DUPLICATE_ELEMENT_ID',
            scope: 'MU',
            elementId: screen.screenId,
            messageZh: `屏幕「${screen.screenId}」中存在重复控件 ID「${el.elementId}」。`,
            messageEn: `Duplicate elementId "${el.elementId}" on screen "${screen.screenId}".`,
          })
        }
        seenElIds.add(el.elementId)
        allUiElementIds.add(el.elementId)
      }
      for (const ev of screen.events) {
        if (allUiEventIds.has(ev.eventId)) {
          addDiagnostic({
            id: `MU-DUP-EV-${ev.eventId}`,
            tier: 'ERROR',
            code: 'MU_DUPLICATE_EVENT_ID',
            scope: 'MU',
            elementId: ev.eventId,
            messageZh: `MU 中存在重复 UI 事件 ID「${ev.eventId}」。`,
            messageEn: `Duplicate UI eventId "${ev.eventId}" in MU.`,
          })
        }
        allUiEventIds.add(ev.eventId)
        uiEventById.set(ev.eventId, { screenId: screen.screenId, event: ev })
      }
    }
  }

  // ─── M2 Behavior Validation ─────────────────────────────────────────────────
  const reportedM2M7Pairs = new Set<string>()
  if (suite.M2) {
    for (const b of suite.M2.behaviors) {
      if (!b.name.trim()) {
        addDiagnostic({
          id: `M2-EMPTY-NAME-${b.id}`,
          tier: 'ERROR',
          code: 'M2_EMPTY_BEHAVIOR_NAME',
          scope: 'M2',
          elementId: b.id,
          messageZh: `业务动作「${b.id}」的名称不能为空。`,
          messageEn: `Business action "${b.id}" name must not be empty.`,
        })
      }
      if (!b.description?.trim()) {
        addDiagnostic({
          id: `M2-DESC-WARN-${b.id}`,
          tier: 'STAGE_WARNING',
          code: 'MISSING_OPTIONAL_DESCRIPTION',
          scope: 'M2',
          elementId: b.id,
          messageZh: `业务动作「${b.id}」缺少可选说明 description。`,
          messageEn: `Business action "${b.id}" is missing optional description.`,
        })
      }
      if (suite.M1 && !resolveCanonicalAgg(b.ownerEntity)) {
        addDiagnostic({
          id: `M2-OWNER-${b.id}`,
          tier: 'ERROR',
          code: 'M2_DANGLING_OWNER_ENTITY',
          scope: 'M2',
          elementId: b.id,
          messageZh: `业务动作「${b.name} (${b.id})」所属对象「${b.ownerEntity}」在 M1 中不存在。`,
          messageEn: `Business action "${b.id}" ownerEntity "${b.ownerEntity}" does not exist in M1.`,
        })
      }
      if (b.queryReportRef && b.behaviorType !== 'QUERY') {
        addDiagnostic({
          id: `M2-QUERY-REF-TYPE-${b.id}`,
          tier: 'ERROR',
          code: 'M2_QUERY_REPORT_REF_ON_NON_QUERY',
          scope: 'M2',
          elementId: b.id,
          messageZh: `业务动作「${b.id}」声明了 queryReportRef，但 behaviorType 不是 QUERY。`,
          messageEn: `Business action "${b.id}" declares queryReportRef but behaviorType is not QUERY.`,
        })
      }
      if (suite.M7) {
        if (b.queryReportRef) {
          const targetReport = reportById.get(b.queryReportRef)
          if (!targetReport) {
            addDiagnostic({
              id: `M2-DANGLING-REPORT-${b.id}`,
              tier: 'ERROR',
              code: 'M2_DANGLING_QUERY_REPORT_REF',
              scope: 'M2',
              elementId: b.id,
              messageZh: `查询动作「${b.id}」引用的 M7 视图「${b.queryReportRef}」不存在。`,
              messageEn: `Query action "${b.id}" references non-existent M7 report "${b.queryReportRef}".`,
            })
          } else if (targetReport.behaviorRef !== b.id) {
            reportedM2M7Pairs.add(`${b.id}:${targetReport.id}`)
            addDiagnostic({
              id: `M2-M7-MISMATCH-${b.id}`,
              tier: 'ERROR',
              code: 'M2_M7_ONE_TO_ONE_MISMATCH',
              scope: 'M2',
              elementId: b.id,
              messageZh: `M2 查询动作「${b.id}」与 M7 视图「${targetReport.id}」未保持一对一双向绑定。`,
              messageEn: `M2 query "${b.id}" and M7 report "${targetReport.id}" break 1-to-1 binding.`,
            })
          }
        } else if (b.behaviorType === 'QUERY') {
          reportedM2M7Pairs.add(`${b.id}:MISSING`)
          addDiagnostic({
            id: `M2-M7-MISSING-REF-${b.id}`,
            tier: 'ERROR',
            code: 'M2_M7_ONE_TO_ONE_MISMATCH',
            scope: 'M2',
            elementId: b.id,
            messageZh: `M2 查询动作「${b.id}」未声明一对一绑定的 queryReportRef。`,
            messageEn: `M2 query "${b.id}" must declare queryReportRef for 1-to-1 M7 binding.`,
          })
        }
      }
      if (suite.M3) {
        for (const rId of b.invokedRules) {
          if (!ruleIds.has(rId)) {
            addDiagnostic({
              id: `M2-RULE-REF-${b.id}-${rId}`,
              tier: 'ERROR',
              code: 'M2_DANGLING_RULE_REF',
              scope: 'M2',
              elementId: b.id,
              messageZh: `业务动作「${b.id}」调用了不存在的 M3 规则「${rId}」。`,
              messageEn: `Business action "${b.id}" invokes non-existent M3 rule "${rId}".`,
            })
          }
        }
      }
      for (const st of b.syncTriggers ?? []) {
        if (st.ruleRef && suite.M3 && !ruleIds.has(st.ruleRef)) {
          addDiagnostic({
            id: `M2-SYNCTRIG-RULE-${b.id}-${st.ruleRef}`,
            tier: 'ERROR',
            code: 'M2_DANGLING_RULE_REF',
            scope: 'M2',
            elementId: b.id,
            messageZh: `业务动作「${b.id}」同步触发引用了不存在的 M3 规则「${st.ruleRef}」。`,
            messageEn: `Business action "${b.id}" syncTrigger references non-existent rule "${st.ruleRef}".`,
          })
        }
        if (!behaviorIds.has(st.behaviorRef)) {
          addDiagnostic({
            id: `M2-SYNCTRIG-BEH-${b.id}-${st.behaviorRef}`,
            tier: 'ERROR',
            code: 'M2_DANGLING_SYNC_BEHAVIOR_REF',
            scope: 'M2',
            elementId: b.id,
            messageZh: `业务动作「${b.id}」同步触发引用了不存在的 M2 动作「${st.behaviorRef}」。`,
            messageEn: `Business action "${b.id}" syncTrigger references non-existent behavior "${st.behaviorRef}".`,
          })
        }
      }
      if (suite.ME) {
        for (const pe of b.producedEvents) {
          const evId = typeof pe === 'string' ? pe : pe.eventRef
          if (!eventIds.has(evId)) {
            addDiagnostic({
              id: `M2-EVENT-REF-${b.id}-${evId}`,
              tier: 'ERROR',
              code: 'M2_DANGLING_EVENT_REF',
              scope: 'M2',
              elementId: b.id,
              messageZh: `业务动作「${b.id}」产生了未在 ME 中定义的事件「${evId}」。`,
              messageEn: `Business action "${b.id}" produces unknown ME event "${evId}".`,
            })
          }
        }
      }
      if (suite.M5) {
        for (const permId of b.requiredPermissions) {
          if (!permissionIds.has(permId)) {
            addDiagnostic({
              id: `M2-PERM-REF-${b.id}-${permId}`,
              tier: 'ERROR',
              code: 'M2_DANGLING_PERMISSION_REF',
              scope: 'M2',
              elementId: b.id,
              messageZh: `业务动作「${b.id}」引用了不存在的 M5 授权策略「${permId}」。`,
              messageEn: `Business action "${b.id}" references unknown M5 permission "${permId}".`,
            })
          }
        }
      }
    }
  }

  // ─── M3 Rule Validation ─────────────────────────────────────────────────────
  if (suite.M3) {
    for (const r of suite.M3.rules) {
      if (!r.name.trim()) {
        addDiagnostic({
          id: `M3-EMPTY-NAME-${r.id}`,
          tier: 'ERROR',
          code: 'M3_EMPTY_RULE_NAME',
          scope: 'M3',
          elementId: r.id,
          messageZh: `业务规则「${r.id}」的名称不能为空。`,
          messageEn: `Rule "${r.id}" name must not be empty.`,
        })
      }
      if (!r.description?.trim()) {
        addDiagnostic({
          id: `M3-DESC-WARN-${r.id}`,
          tier: 'STAGE_WARNING',
          code: 'MISSING_OPTIONAL_DESCRIPTION',
          scope: 'M3',
          elementId: r.id,
          messageZh: `业务规则「${r.id}」缺少可选说明 description。`,
          messageEn: `Rule "${r.id}" is missing optional description.`,
        })
      }
      if (suite.M1) {
        for (const objId of r.referencedObjects) {
          if (!resolveCanonicalAgg(objId)) {
            addDiagnostic({
              id: `M3-OBJ-REF-${r.id}-${objId}`,
              tier: 'ERROR',
              code: 'M3_DANGLING_OBJECT_REF',
              scope: 'M3',
              elementId: r.id,
              messageZh: `业务规则「${r.id}」引用了不存在的 M1 业务对象「${objId}」。`,
              messageEn: `Rule "${r.id}" references non-existent M1 aggregate "${objId}".`,
            })
          }
        }
      }
      if (suite.M2) {
        for (const tb of r.triggeredBehaviors) {
          if (!behaviorIds.has(tb.behaviorRef)) {
            addDiagnostic({
              id: `M3-BEH-REF-${r.id}-${tb.behaviorRef}`,
              tier: 'ERROR',
              code: 'M3_DANGLING_BEHAVIOR_REF',
              scope: 'M3',
              elementId: r.id,
              messageZh: `业务规则「${r.id}」触发了不存在的 M2 动作「${tb.behaviorRef}」。`,
              messageEn: `Rule "${r.id}" triggers unknown M2 behavior "${tb.behaviorRef}".`,
            })
          }
        }
        for (const bId of r.reusedBy ?? []) {
          if (!behaviorIds.has(bId)) {
            addDiagnostic({
              id: `M3-REUSE-BEH-${r.id}-${bId}`,
              tier: 'ERROR',
              code: 'M3_DANGLING_BEHAVIOR_REF',
              scope: 'M3',
              elementId: r.id,
              messageZh: `业务规则「${r.id}」reusedBy 引用了不存在的 M2 动作「${bId}」。`,
              messageEn: `Rule "${r.id}" reusedBy references unknown M2 behavior "${bId}".`,
            })
          }
        }
      }
      if (suite.ME) {
        for (const evId of r.triggeredByEvents) {
          if (!eventIds.has(evId)) {
            addDiagnostic({
              id: `M3-TRIG-EV-${r.id}-${evId}`,
              tier: 'ERROR',
              code: 'M3_DANGLING_EVENT_REF',
              scope: 'M3',
              elementId: r.id,
              messageZh: `业务规则「${r.id}」订阅了不存在的 ME 事件「${evId}」。`,
              messageEn: `Rule "${r.id}" triggeredByEvents references unknown ME event "${evId}".`,
            })
          }
        }
        for (const evId of r.producedEvents) {
          if (!eventIds.has(evId)) {
            addDiagnostic({
              id: `M3-PROD-EV-${r.id}-${evId}`,
              tier: 'ERROR',
              code: 'M3_DANGLING_EVENT_REF',
              scope: 'M3',
              elementId: r.id,
              messageZh: `业务规则「${r.id}」产生了不存在的 ME 事件「${evId}」。`,
              messageEn: `Rule "${r.id}" producedEvents references unknown ME event "${evId}".`,
            })
          }
        }
      }
    }
  }

  // ─── ME Event Validation ────────────────────────────────────────────────────
  if (suite.ME) {
    for (const ev of suite.ME.events) {
      if (!/^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/.test(ev.name)) {
        addDiagnostic({
          id: `ME-NAME-FORMAT-${ev.id}`,
          tier: 'ERROR',
          code: 'ME_INVALID_EVENT_NAME',
          scope: 'ME',
          elementId: ev.id,
          messageZh: `业务事件「${ev.id}」名称「${ev.name}」必须采用 <对象>.<过去分词> 格式。`,
          messageEn: `Event "${ev.id}" name "${ev.name}" must follow <Object>.<PastParticiple> format.`,
        })
      }
      if (!ev.description?.trim()) {
        addDiagnostic({
          id: `ME-DESC-WARN-${ev.id}`,
          tier: 'STAGE_WARNING',
          code: 'MISSING_OPTIONAL_DESCRIPTION',
          scope: 'ME',
          elementId: ev.id,
          messageZh: `业务事件「${ev.id}」缺少可选说明 description。`,
          messageEn: `Event "${ev.id}" is missing optional description.`,
        })
      }
      if (suite.M1 && !resolveCanonicalAgg(ev.sourceAggregate)) {
        addDiagnostic({
          id: `ME-SRC-AGG-${ev.id}`,
          tier: 'ERROR',
          code: 'ME_DANGLING_SOURCE_AGGREGATE',
          scope: 'ME',
          elementId: ev.id,
          messageZh: `业务事件「${ev.id}」来源对象「${ev.sourceAggregate}」在 M1 中不存在。`,
          messageEn: `Event "${ev.id}" sourceAggregate "${ev.sourceAggregate}" does not exist in M1.`,
        })
      }
      if (ev.producerType === 'BEHAVIOR' && suite.M2 && !behaviorIds.has(ev.producerBehaviorRef)) {
        addDiagnostic({
          id: `ME-PRODUCER-${ev.id}`,
          tier: 'ERROR',
          code: 'ME_DANGLING_PRODUCER',
          scope: 'ME',
          elementId: ev.id,
          messageZh: `业务事件「${ev.id}」生产者动作「${ev.producerBehaviorRef}」在 M2 中不存在。`,
          messageEn: `Event "${ev.id}" producerBehaviorRef "${ev.producerBehaviorRef}" does not exist in M2.`,
        })
      }
      if (ev.producerType === 'RULE' && suite.M3) {
        const ruleRef = ev.producerRuleRef ?? ev.producerBehaviorRef
        if (!ruleRef || !ruleIds.has(ruleRef)) {
          addDiagnostic({
            id: `ME-PRODUCER-RULE-${ev.id}`,
            tier: 'ERROR',
            code: 'ME_DANGLING_PRODUCER_RULE',
            scope: 'ME',
            elementId: ev.id,
            messageZh: `业务事件「${ev.id}」生产者规则「${ruleRef}」在 M3 中不存在。`,
            messageEn: `Event "${ev.id}" producerRuleRef "${ruleRef}" does not exist in M3.`,
          })
        }
      }
      for (const sub of ev.subscribers) {
        if (sub.subscriberType === 'BEHAVIOR' && suite.M2 && !behaviorIds.has(sub.subscriberRef)) {
          addDiagnostic({
            id: `ME-SUB-BEH-${ev.id}-${sub.subscriberRef}`,
            tier: 'ERROR',
            code: 'ME_DANGLING_SUBSCRIBER_BEHAVIOR',
            scope: 'ME',
            elementId: ev.id,
            messageZh: `业务事件「${ev.id}」订阅动作「${sub.subscriberRef}」在 M2 中不存在。`,
            messageEn: `Event "${ev.id}" subscriber behavior "${sub.subscriberRef}" does not exist in M2.`,
          })
        }
        if (sub.subscriberType === 'RULE' && suite.M3 && !ruleIds.has(sub.subscriberRef)) {
          addDiagnostic({
            id: `ME-SUB-RULE-${ev.id}-${sub.subscriberRef}`,
            tier: 'ERROR',
            code: 'ME_DANGLING_SUBSCRIBER_RULE',
            scope: 'ME',
            elementId: ev.id,
            messageZh: `业务事件「${ev.id}」订阅规则「${sub.subscriberRef}」在 M3 中不存在。`,
            messageEn: `Event "${ev.id}" subscriber rule "${sub.subscriberRef}" does not exist in M3.`,
          })
        }
        if (sub.subscriberEntityRef && suite.M1 && !resolveCanonicalAgg(sub.subscriberEntityRef)) {
          addDiagnostic({
            id: `ME-SUB-ENT-${ev.id}-${sub.subscriberEntityRef}`,
            tier: 'ERROR',
            code: 'ME_DANGLING_SUBSCRIBER_ENTITY',
            scope: 'ME',
            elementId: ev.id,
            messageZh: `业务事件「${ev.id}」订阅目标对象「${sub.subscriberEntityRef}」在 M1 中不存在。`,
            messageEn: `Event "${ev.id}" subscriberEntityRef "${sub.subscriberEntityRef}" does not exist in M1.`,
          })
        }
      }
    }
  }

  // ─── M4 Automation Validation ───────────────────────────────────────────────
  if (suite.M4) {
    for (const sc of suite.M4.event_scenarios) {
      if (!sc.description?.trim()) {
        addDiagnostic({
          id: `M4-DESC-WARN-${sc.id}`,
          tier: 'STAGE_WARNING',
          code: 'MISSING_OPTIONAL_DESCRIPTION',
          scope: 'M4',
          elementId: sc.id,
          messageZh: `业务联动「${sc.id}」缺少可选说明 description。`,
          messageEn: `Automation "${sc.id}" is missing optional description.`,
        })
      }
      if (suite.ME && !eventIds.has(sc.triggerEventRef)) {
        addDiagnostic({
          id: `M4-TRIG-EV-${sc.id}`,
          tier: 'ERROR',
          code: 'M4_DANGLING_TRIGGER_EVENT',
          scope: 'M4',
          elementId: sc.id,
          messageZh: `业务联动「${sc.id}」触发事件「${sc.triggerEventRef}」在 ME 中不存在。`,
          messageEn: `Automation "${sc.id}" triggerEventRef "${sc.triggerEventRef}" does not exist in ME.`,
        })
      }
      if (sc.triggerBehaviorRef && suite.M2 && !behaviorIds.has(sc.triggerBehaviorRef)) {
        addDiagnostic({
          id: `M4-TRIG-BEH-${sc.id}`,
          tier: 'ERROR',
          code: 'M4_DANGLING_TRIGGER_BEHAVIOR',
          scope: 'M4',
          elementId: sc.id,
          messageZh: `业务联动「${sc.id}」触发动作「${sc.triggerBehaviorRef}」在 M2 中不存在。`,
          messageEn: `Automation "${sc.id}" triggerBehaviorRef "${sc.triggerBehaviorRef}" does not exist in M2.`,
        })
      }

      const rawAggRefs = new Set<string>()
      for (const a of sc.involvedAggregates) if (a) rawAggRefs.add(a)
      if (sc.sourceObjectRef) rawAggRefs.add(sc.sourceObjectRef)
      for (const t of sc.targetObjectRefs ?? []) if (t) rawAggRefs.add(t)
      for (const st of sc.steps) {
        if (st.targetAggregate) rawAggRefs.add(st.targetAggregate)
      }

      const distinctAggIds = new Set<string>()
      for (const aggRef of rawAggRefs) {
        if (suite.M1) {
          const resolved = resolveCanonicalAgg(aggRef)
          if (!resolved) {
            addDiagnostic({
              id: `M4-AGG-REF-${sc.id}-${aggRef}`,
              tier: 'ERROR',
              code: 'M4_DANGLING_AGGREGATE_REF',
              scope: 'M4',
              elementId: sc.id,
              messageZh: `业务联动「${sc.id}」引用的业务对象「${aggRef}」在 M1 中不存在。`,
              messageEn: `Automation "${sc.id}" references unknown M1 aggregate "${aggRef}".`,
            })
          } else {
            distinctAggIds.add(resolved.id)
          }
        } else {
          const base = aggRef.split('.')[0]
          if (base) distinctAggIds.add(base)
        }
      }

      if (distinctAggIds.size < 2 && suite.M2) {
        for (const st of sc.steps) {
          if (st.stepType === 'BEHAVIOR_CALL') {
            const b = behaviorById.get(st.refId)
            if (b) {
              const resolved = suite.M1 ? resolveCanonicalAgg(b.ownerEntity) : undefined
              const fallback = b.ownerEntity.split('.')[0]
              if (resolved) distinctAggIds.add(resolved.id)
              else if (fallback) distinctAggIds.add(fallback)
            }
          }
        }
      }

      if (distinctAggIds.size < 2) {
        addDiagnostic({
          id: `M4-SINGLE-AGG-${sc.id}`,
          tier: 'ERROR',
          code: 'M4_SINGLE_AGGREGATE_SCENARIO',
          scope: 'M4',
          elementId: sc.id,
          messageZh: `业务联动「${sc.id}」涉及少于 2 个业务对象，跨对象自动联动至少应跨越 2 个不同的 M1 对象。`,
          messageEn: `Automation "${sc.id}" involves fewer than 2 distinct aggregates.`,
        })
      }

      const stepIdSet = new Set(sc.steps.map((s) => s.stepId ?? String(s.stepOrder)))
      for (const step of sc.steps) {
        if (step.stepType === 'BEHAVIOR_CALL' && suite.M2 && !behaviorIds.has(step.refId)) {
          addDiagnostic({
            id: `M4-STEP-BEH-${sc.id}-${step.stepOrder}`,
            tier: 'ERROR',
            code: 'M4_DANGLING_STEP_BEHAVIOR',
            scope: 'M4',
            elementId: sc.id,
            messageZh: `业务联动「${sc.id}」步骤 ${step.stepOrder} 引用的 M2 动作「${step.refId}」不存在。`,
            messageEn: `Automation "${sc.id}" step ${step.stepOrder} references unknown behavior "${step.refId}".`,
          })
        }
        if (step.stepType === 'EVENT_EMIT' && suite.ME && !eventIds.has(step.refId)) {
          addDiagnostic({
            id: `M4-STEP-EV-${sc.id}-${step.stepOrder}`,
            tier: 'ERROR',
            code: 'M4_DANGLING_STEP_EVENT',
            scope: 'M4',
            elementId: sc.id,
            messageZh: `业务联动「${sc.id}」步骤 ${step.stepOrder} 引用的 ME 事件「${step.refId}」不存在。`,
            messageEn: `Automation "${sc.id}" step ${step.stepOrder} references unknown event "${step.refId}".`,
          })
        }
        if (step.stepType === 'RULE_EVALUATE' && suite.M3 && !ruleIds.has(step.refId)) {
          addDiagnostic({
            id: `M4-STEP-RULE-${sc.id}-${step.stepOrder}`,
            tier: 'ERROR',
            code: 'M4_DANGLING_STEP_RULE',
            scope: 'M4',
            elementId: sc.id,
            messageZh: `业务联动「${sc.id}」步骤 ${step.stepOrder} 引用的 M3 规则「${step.refId}」不存在。`,
            messageEn: `Automation "${sc.id}" step ${step.stepOrder} references unknown rule "${step.refId}".`,
          })
        }
        for (const ns of step.nextSteps ?? []) {
          if (!stepIdSet.has(ns)) {
            addDiagnostic({
              id: `M4-STEP-NEXT-${sc.id}-${step.stepOrder}-${ns}`,
              tier: 'ERROR',
              code: 'M4_DANGLING_NEXT_STEP',
              scope: 'M4',
              elementId: sc.id,
              messageZh: `业务联动「${sc.id}」步骤 ${step.stepOrder} 的后续步骤「${ns}」不存在。`,
              messageEn: `Automation "${sc.id}" step ${step.stepOrder} nextStep "${ns}" does not exist.`,
            })
          }
        }
      }
    }
  }

  // ─── M5 Role & Authorization Validation ─────────────────────────────────────
  if (suite.M5) {
    for (const actor of suite.M5.actors) {
      if (actor.actorType === 'EXTERNAL_ENTITY' && !actor.externalContract) {
        addDiagnostic({
          id: `M5-EXT-CONTRACT-${actor.id}`,
          tier: 'ERROR',
          code: 'M5_MISSING_EXTERNAL_CONTRACT',
          scope: 'M5',
          elementId: actor.id,
          messageZh: `外部参与方「${actor.name} (${actor.id})」必须声明 externalContract。`,
          messageEn: `External entity "${actor.id}" must define externalContract.`,
        })
      }
      for (const rId of actor.roles) {
        if (!roleIds.has(rId)) {
          addDiagnostic({
            id: `M5-ACTOR-ROLE-${actor.id}-${rId}`,
            tier: 'ERROR',
            code: 'M5_DANGLING_ACTOR_ROLE',
            scope: 'M5',
            elementId: actor.id,
            messageZh: `执行主体「${actor.id}」引用的岗位「${rId}」不存在。`,
            messageEn: `Actor "${actor.id}" references unknown role "${rId}".`,
          })
        }
      }
    }

    for (const pg of suite.M5.permissionGroups ?? []) {
      for (const pId of pg.permissions) {
        if (!permissionIds.has(pId)) {
          addDiagnostic({
            id: `M5-PG-PERM-${pg.id}-${pId}`,
            tier: 'ERROR',
            code: 'M5_DANGLING_GROUP_PERMISSION',
            scope: 'M5',
            elementId: pg.id,
            messageZh: `权限组「${pg.id}」引用的授权策略「${pId}」不存在。`,
            messageEn: `Permission group "${pg.id}" references unknown permission "${pId}".`,
          })
        }
      }
    }

    const cycleReportedRoles = new Set<string>()
    const seenRoleNames = new Set<string>()
    for (const role of suite.M5.roles) {
      const trimmedRoleName = role.name.trim()
      if (!trimmedRoleName) {
        addDiagnostic({
          id: `M5-EMPTY-ROLE-NAME-${role.id}`,
          tier: 'ERROR',
          code: 'M5_EMPTY_ROLE_NAME',
          scope: 'M5',
          elementId: role.id,
          messageZh: `岗位「${role.id}」名称不能为空。`,
          messageEn: `Role "${role.id}" name must not be empty.`,
        })
      } else if (seenRoleNames.has(trimmedRoleName)) {
        addDiagnostic({
          id: `M5-DUP-ROLE-NAME-${role.id}-${trimmedRoleName}`,
          tier: 'ERROR',
          code: 'M5_DUPLICATE_ROLE_NAME',
          scope: 'M5',
          elementId: role.id,
          messageZh: `存在重复的岗位名称「${trimmedRoleName}」。`,
          messageEn: `Duplicate role name "${trimmedRoleName}".`,
        })
      } else {
        seenRoleNames.add(trimmedRoleName)
      }

      for (const pId of role.permissions) {
        if (!permissionIds.has(pId)) {
          addDiagnostic({
            id: `M5-ROLE-PERM-${role.id}-${pId}`,
            tier: 'ERROR',
            code: 'M5_DANGLING_ROLE_PERMISSION',
            scope: 'M5',
            elementId: role.id,
            messageZh: `岗位「${role.id}」引用的授权策略「${pId}」不存在。`,
            messageEn: `Role "${role.id}" references unknown permission "${pId}".`,
          })
        }
      }
      for (const pgId of role.permissionGroups ?? []) {
        if (!permissionGroupIds.has(pgId)) {
          addDiagnostic({
            id: `M5-ROLE-PG-${role.id}-${pgId}`,
            tier: 'ERROR',
            code: 'M5_DANGLING_PERMISSION_GROUP',
            scope: 'M5',
            elementId: role.id,
            messageZh: `岗位「${role.id}」引用的权限组「${pgId}」不存在。`,
            messageEn: `Role "${role.id}" references unknown permissionGroup "${pgId}".`,
          })
        }
      }
      for (const parentId of role.inheritsFrom) {
        if (!roleIds.has(parentId)) {
          addDiagnostic({
            id: `M5-ROLE-INHERIT-${role.id}-${parentId}`,
            tier: 'ERROR',
            code: 'M5_DANGLING_ROLE_INHERITANCE',
            scope: 'M5',
            elementId: role.id,
            messageZh: `岗位「${role.id}」继承的父岗位「${parentId}」不存在。`,
            messageEn: `Role "${role.id}" inheritsFrom unknown role "${parentId}".`,
          })
        }
      }

      const detectRoleCycle = (curId: string, stack: Set<string>): boolean => {
        if (stack.has(curId)) return true
        const cur = roleById.get(curId)
        if (!cur) return false
        stack.add(curId)
        for (const parentId of cur.inheritsFrom) {
          if (roleById.has(parentId) && detectRoleCycle(parentId, stack)) return true
        }
        stack.delete(curId)
        return false
      }

      if (!cycleReportedRoles.has(role.id) && detectRoleCycle(role.id, new Set())) {
        cycleReportedRoles.add(role.id)
        addDiagnostic({
          id: `M5-ROLE-CYCLE-${role.id}`,
          tier: 'ERROR',
          code: 'M5_ROLE_INHERITANCE_CYCLE',
          scope: 'M5',
          elementId: role.id,
          messageZh: `岗位「${role.id}」继承链存在循环。`,
          messageEn: `Role "${role.id}" has an inheritance cycle.`,
        })
      }
    }

    for (const perm of suite.M5.permissions) {
      if (suite.M1 && !resolveCanonicalAgg(perm.targetAggregate)) {
        addDiagnostic({
          id: `M5-PERM-AGG-${perm.id}`,
          tier: 'ERROR',
          code: 'M5_DANGLING_PERMISSION_AGGREGATE',
          scope: 'M5',
          elementId: perm.id,
          messageZh: `授权策略「${perm.id}」目标对象「${perm.targetAggregate}」不存在。`,
          messageEn: `Permission "${perm.id}" targetAggregate "${perm.targetAggregate}" does not exist.`,
        })
      }
      if (suite.M2) {
        for (const bId of perm.allowedBehaviors) {
          if (!behaviorIds.has(bId)) {
            addDiagnostic({
              id: `M5-PERM-BEH-${perm.id}-${bId}`,
              tier: 'ERROR',
              code: 'M5_DANGLING_PERMISSION_BEHAVIOR',
              scope: 'M5',
              elementId: perm.id,
              messageZh: `授权策略「${perm.id}」绑定的业务动作「${bId}」不存在。`,
              messageEn: `Permission "${perm.id}" allowedBehavior "${bId}" does not exist in M2.`,
            })
          }
        }
      }
    }
  }

  // ─── M6 Flow Validation ─────────────────────────────────────────────────────
  if (suite.M6) {
    const subFlowGraph = new Map<string, Set<string>>()
    const seenFlowNames = new Set<string>()

    for (const flow of suite.M6.flows) {
      subFlowGraph.set(flow.id, new Set())
      const trimmedFlowName = flow.name.trim()
      if (!trimmedFlowName) {
        addDiagnostic({
          id: `M6-EMPTY-FLOW-NAME-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_EMPTY_FLOW_NAME',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `协作流程「${flow.id}」名称不能为空。`,
          messageEn: `Flow "${flow.id}" name must not be empty.`,
        })
      } else if (seenFlowNames.has(trimmedFlowName)) {
        addDiagnostic({
          id: `M6-DUP-FLOW-NAME-${flow.id}-${trimmedFlowName}`,
          tier: 'ERROR',
          code: 'M6_DUPLICATE_FLOW_NAME',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `存在重复的协作流程名称「${trimmedFlowName}」。`,
          messageEn: `Duplicate flow name "${trimmedFlowName}".`,
        })
      } else {
        seenFlowNames.add(trimmedFlowName)
      }

      if (!flow.description?.trim()) {
        addDiagnostic({
          id: `M6-DESC-WARN-${flow.id}`,
          tier: 'STAGE_WARNING',
          code: 'MISSING_OPTIONAL_DESCRIPTION',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `协作流程「${flow.id}」缺少可选说明 description。`,
          messageEn: `Flow "${flow.id}" is missing optional description.`,
        })
      }

      if (suite.M1 && !resolveCanonicalAgg(flow.primaryAggregate)) {
        addDiagnostic({
          id: `M6-PRIM-AGG-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_DANGLING_AGGREGATE_REF',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `流程「${flow.id}」主对象「${flow.primaryAggregate}」不存在。`,
          messageEn: `Flow "${flow.id}" primaryAggregate "${flow.primaryAggregate}" does not exist in M1.`,
        })
      }
      if (suite.M1) {
        for (const boRef of flow.businessObjectRefs ?? []) {
          if (!resolveCanonicalAgg(boRef)) {
            addDiagnostic({
              id: `M6-BO-REF-${flow.id}-${boRef}`,
              tier: 'ERROR',
              code: 'M6_DANGLING_AGGREGATE_REF',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」引用的业务对象「${boRef}」不存在。`,
              messageEn: `Flow "${flow.id}" businessObjectRef "${boRef}" does not exist in M1.`,
            })
          }
        }
      }
      if (suite.M5) {
        for (const rId of flow.roleRefs) {
          if (!roleIds.has(rId)) {
            addDiagnostic({
              id: `M6-FLOW-ROLE-${flow.id}-${rId}`,
              tier: 'ERROR',
              code: 'M6_DANGLING_FLOW_ROLE',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」参与岗位「${rId}」在 M5 中不存在。`,
              messageEn: `Flow "${flow.id}" roleRef "${rId}" does not exist in M5.`,
            })
          }
        }
      }

      const trigBeh =
        flow.trigger.behaviorRef ??
        ((flow.trigger.triggerType === 'USER_ACTION' || flow.trigger.triggerType === 'BEHAVIOR') &&
        flow.trigger.refId
          ? flow.trigger.refId
          : undefined)
      if (trigBeh && suite.M2 && !behaviorIds.has(trigBeh)) {
        addDiagnostic({
          id: `M6-TRIG-BEH-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_DANGLING_TRIGGER_REF',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `流程「${flow.id}」触发器引用的 M2 动作「${trigBeh}」不存在。`,
          messageEn: `Flow "${flow.id}" trigger references unknown M2 behavior "${trigBeh}".`,
        })
      }
      const trigEv =
        flow.trigger.eventRef ??
        (flow.trigger.triggerType === 'EVENT' && flow.trigger.refId ? flow.trigger.refId : undefined)
      if (trigEv && suite.ME && !eventIds.has(trigEv)) {
        addDiagnostic({
          id: `M6-TRIG-EV-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_DANGLING_TRIGGER_REF',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `流程「${flow.id}」触发器引用的 ME 事件「${trigEv}」不存在。`,
          messageEn: `Flow "${flow.id}" trigger references unknown ME event "${trigEv}".`,
        })
      }

      const activityById = new Map<string, (typeof flow.activities)[number]>()
      for (const act of flow.activities) {
        if (activityById.has(act.id)) {
          addDiagnostic({
            id: `M6-DUP-ACT-${flow.id}-${act.id}`,
            tier: 'ERROR',
            code: 'M6_DUPLICATE_ACTIVITY_ID',
            scope: 'M6',
            elementId: flow.id,
            messageZh: `流程「${flow.id}」中存在重复活动节点 ID「${act.id}」。`,
            messageEn: `Duplicate activity id "${act.id}" in flow "${flow.id}".`,
          })
        }
        activityById.set(act.id, act)
      }

      const starts = flow.activities.filter((a) => a.activityType === 'START')
      const ends = flow.activities.filter((a) => a.activityType === 'END')
      if (starts.length !== 1 || ends.length < 1) {
        addDiagnostic({
          id: `M6-START-END-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_INVALID_START_END',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `流程「${flow.id}」必须有且仅有 1 个 START 节点与至少 1 个 END 节点。`,
          messageEn: `Flow "${flow.id}" must have exactly 1 START activity and >= 1 END activity.`,
        })
      }

      if (flow.startActivity && !activityById.has(flow.startActivity)) {
        addDiagnostic({
          id: `M6-START-REF-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_DANGLING_ACTIVITY_TARGET',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `流程「${flow.id}」startActivity「${flow.startActivity}」不存在。`,
          messageEn: `Flow "${flow.id}" startActivity "${flow.startActivity}" does not exist.`,
        })
      }
      for (const endRef of flow.endActivities ?? []) {
        if (!activityById.has(endRef)) {
          addDiagnostic({
            id: `M6-END-REF-${flow.id}-${endRef}`,
            tier: 'ERROR',
            code: 'M6_DANGLING_ACTIVITY_TARGET',
            scope: 'M6',
            elementId: flow.id,
            messageZh: `流程「${flow.id}」endActivities「${endRef}」不存在。`,
            messageEn: `Flow "${flow.id}" endActivities entry "${endRef}" does not exist.`,
          })
        }
      }

      const getOutgoingTargets = (act: (typeof flow.activities)[number]): string[] => {
        const targets = new Set<string>()
        if (act.nextActivity) targets.add(act.nextActivity)
        for (const na of act.nextActivities ?? []) if (na) targets.add(na)
        for (const br of act.branches) if (br.targetActivity) targets.add(br.targetActivity)
        return [...targets]
      }

      const flowRoleSet = new Set(flow.roleRefs)
      const forwardEdges = new Map<string, string[]>()
      const reverseEdges = new Map<string, string[]>()
      for (const act of flow.activities) {
        forwardEdges.set(act.id, [])
        reverseEdges.set(act.id, [])
      }

      for (const act of flow.activities) {
        if (act.activityType === 'USER_TASK' || act.activityType === 'APPROVAL_TASK') {
          if (!act.roleRef || (suite.M5 && !roleIds.has(act.roleRef))) {
            addDiagnostic({
              id: `M6-ACT-ROLE-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_INVALID_ACTIVITY_ROLE',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」人工节点「${act.id}」必须引用存在的 M5 岗位。`,
              messageEn: `Human task "${act.id}" in flow "${flow.id}" must reference an existing M5 role.`,
            })
          } else if (!flowRoleSet.has(act.roleRef)) {
            addDiagnostic({
              id: `M6-ACT-ROLE-NOT-IN-FLOW-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_ACTIVITY_ROLE_NOT_DECLARED_ON_FLOW',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」节点「${act.id}」岗位「${act.roleRef}」未在流程 roleRefs 中声明。`,
              messageEn: `Activity "${act.id}" roleRef "${act.roleRef}" is not declared in flow roleRefs.`,
            })
          }
        }
        if (act.behaviorRef && suite.M2 && !behaviorIds.has(act.behaviorRef)) {
          addDiagnostic({
            id: `M6-ACT-BEH-${flow.id}-${act.id}`,
            tier: 'ERROR',
            code: 'M6_DANGLING_BEHAVIOR_CALL',
            scope: 'M6',
            elementId: flow.id,
            messageZh: `流程「${flow.id}」节点「${act.id}」引用的 M2 动作「${act.behaviorRef}」不存在。`,
            messageEn: `Flow "${flow.id}" activity "${act.id}" references unknown behavior "${act.behaviorRef}".`,
          })
        }
        if (act.scenarioRef && suite.M4 && !automationIds.has(act.scenarioRef)) {
          addDiagnostic({
            id: `M6-ACT-SCEN-${flow.id}-${act.id}`,
            tier: 'ERROR',
            code: 'M6_DANGLING_SCENARIO_CALL',
            scope: 'M6',
            elementId: flow.id,
            messageZh: `流程「${flow.id}」节点「${act.id}」引用的 M4 业务联动「${act.scenarioRef}」不存在。`,
            messageEn: `Flow "${flow.id}" activity "${act.id}" references unknown M4 automation "${act.scenarioRef}".`,
          })
        }
        if (act.activityType === 'SUB_FLOW_CALL' && act.subFlowRef) {
          if (!flowIds.has(act.subFlowRef)) {
            addDiagnostic({
              id: `M6-ACT-SUBFLOW-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_DANGLING_SUB_FLOW_CALL',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」节点「${act.id}」引用的子流程「${act.subFlowRef}」不存在。`,
              messageEn: `Flow "${flow.id}" activity "${act.id}" references unknown sub-flow "${act.subFlowRef}".`,
            })
          } else {
            subFlowGraph.get(flow.id)?.add(act.subFlowRef)
          }
        }
        if (act.ruleRef && suite.M3 && !ruleIds.has(act.ruleRef)) {
          addDiagnostic({
            id: `M6-ACT-RULE-${flow.id}-${act.id}`,
            tier: 'ERROR',
            code: 'M6_DANGLING_RULE_REF',
            scope: 'M6',
            elementId: flow.id,
            messageZh: `流程「${flow.id}」节点「${act.id}」引用的 M3 规则「${act.ruleRef}」不存在。`,
            messageEn: `Flow "${flow.id}" activity "${act.id}" references unknown M3 rule "${act.ruleRef}".`,
          })
        }
        if (act.eventRef && suite.ME && !eventIds.has(act.eventRef)) {
          addDiagnostic({
            id: `M6-ACT-EV-${flow.id}-${act.id}`,
            tier: 'ERROR',
            code: 'M6_DANGLING_EVENT_REF',
            scope: 'M6',
            elementId: flow.id,
            messageZh: `流程「${flow.id}」节点「${act.id}」引用的 ME 事件「${act.eventRef}」不存在。`,
            messageEn: `Flow "${flow.id}" activity "${act.id}" references unknown ME event "${act.eventRef}".`,
          })
        }

        if (act.activityType === 'XOR_GATEWAY' || act.activityType === 'GATEWAY') {
          const defaultBranches = act.branches.filter((b) => b.isDefault)
          if (act.branches.length < 2 || defaultBranches.length > 1) {
            addDiagnostic({
              id: `M6-GATEWAY-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_INVALID_XOR_GATEWAY',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」网关「${act.id}」必须至少包含 2 个分支且最多 1 个默认分支。`,
              messageEn: `Gateway "${act.id}" in flow "${flow.id}" must have >= 2 branches and <= 1 default branch.`,
            })
          }
          for (const br of act.branches) {
            if (br.ruleRef && suite.M3 && !ruleIds.has(br.ruleRef)) {
              addDiagnostic({
                id: `M6-GW-RULE-${flow.id}-${act.id}-${br.ruleRef}`,
                tier: 'ERROR',
                code: 'M6_DANGLING_RULE_REF',
                scope: 'M6',
                elementId: flow.id,
                messageZh: `流程「${flow.id}」网关「${act.id}」分支引用了不存在的规则「${br.ruleRef}」。`,
                messageEn: `Gateway "${act.id}" branch references unknown M3 rule "${br.ruleRef}".`,
              })
            }
            if (
              !br.isDefault &&
              !br.condition &&
              !br.conditionExpression &&
              !br.ruleRef &&
              !br.approvalOutcome
            ) {
              addDiagnostic({
                id: `M6-GW-COND-${flow.id}-${act.id}-${br.targetActivity}`,
                tier: 'ERROR',
                code: 'M6_GATEWAY_BRANCH_MISSING_CONDITION',
                scope: 'M6',
                elementId: flow.id,
                messageZh: `流程「${flow.id}」网关「${act.id}」非默认分支必须声明路由条件。`,
                messageEn: `Non-default branch on gateway "${act.id}" in flow "${flow.id}" must declare a condition.`,
              })
            }
          }
        }

        const outgoing = getOutgoingTargets(act)
        for (const targetId of outgoing) {
          if (!activityById.has(targetId)) {
            addDiagnostic({
              id: `M6-ACT-TARGET-${flow.id}-${act.id}-${targetId}`,
              tier: 'ERROR',
              code: 'M6_DANGLING_ACTIVITY_TARGET',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」节点「${act.id}」指向了不存在的目标节点「${targetId}」。`,
              messageEn: `Flow "${flow.id}" activity "${act.id}" transitions to unknown activity "${targetId}".`,
            })
          } else {
            forwardEdges.get(act.id)?.push(targetId)
            reverseEdges.get(targetId)?.push(act.id)
          }
        }

        if (act.activityType === 'APPROVAL_TASK') {
          const hasDirectMultiPath = outgoing.length >= 2
          const routesToDecisionGateway = outgoing.some((tId) => {
            const tgt = activityById.get(tId)
            return (
              tgt !== undefined &&
              (tgt.activityType === 'XOR_GATEWAY' || tgt.activityType === 'GATEWAY') &&
              tgt.branches.length >= 2
            )
          })
          if (!hasDirectMultiPath && !routesToDecisionGateway) {
            addDiagnostic({
              id: `M6-APPROVAL-PATH-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_APPROVAL_MISSING_REJECT_PATH',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」审批节点「${act.id}」缺少驳回/退回路径。`,
              messageEn: `Approval task "${act.id}" in flow "${flow.id}" must provide a reject/return path.`,
            })
          }
        }
      }

      const startNode = starts[0]
      if (starts.length === 1 && startNode !== undefined && ends.length >= 1) {
        const reachable = new Set<string>([startNode.id])
        const fwdQueue: string[] = [startNode.id]
        while (fwdQueue.length > 0) {
          const cur = fwdQueue.shift()
          if (cur === undefined) break
          for (const nxt of forwardEdges.get(cur) ?? []) {
            if (!reachable.has(nxt)) {
              reachable.add(nxt)
              fwdQueue.push(nxt)
            }
          }
        }
        for (const act of flow.activities) {
          if (!reachable.has(act.id)) {
            addDiagnostic({
              id: `M6-UNREACHABLE-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_UNREACHABLE_ACTIVITY',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `流程「${flow.id}」节点「${act.id}」无法从开始节点到达。`,
              messageEn: `Activity "${act.id}" in flow "${flow.id}" is unreachable from START.`,
            })
          }
        }

        const canReachEnd = new Set<string>(ends.map((e) => e.id))
        const revQueue: string[] = ends.map((e) => e.id)
        while (revQueue.length > 0) {
          const cur = revQueue.shift()
          if (cur === undefined) break
          for (const prev of reverseEdges.get(cur) ?? []) {
            if (!canReachEnd.has(prev)) {
              canReachEnd.add(prev)
              revQueue.push(prev)
            }
          }
        }
        for (const act of flow.activities) {
          if (act.activityType !== 'END') {
            const validOut = forwardEdges.get(act.id) ?? []
            if (validOut.length === 0 || !canReachEnd.has(act.id)) {
              addDiagnostic({
                id: `M6-DEAD-END-${flow.id}-${act.id}`,
                tier: 'ERROR',
                code: 'M6_DEAD_END_ACTIVITY',
                scope: 'M6',
                elementId: flow.id,
                messageZh: `流程「${flow.id}」非结束节点「${act.id}」无法到达任何结束节点。`,
                messageEn: `Non-END activity "${act.id}" in flow "${flow.id}" cannot reach any END activity.`,
              })
            }
          }
        }
      }
    }

    for (const flow of suite.M6.flows) {
      const detectSubFlowCycle = (curFlowId: string, stack: Set<string>): boolean => {
        if (stack.has(curFlowId)) return true
        stack.add(curFlowId)
        for (const calleeId of subFlowGraph.get(curFlowId) ?? []) {
          if (flowById.has(calleeId) && detectSubFlowCycle(calleeId, stack)) return true
        }
        stack.delete(curFlowId)
        return false
      }
      if (detectSubFlowCycle(flow.id, new Set())) {
        addDiagnostic({
          id: `M6-SUBFLOW-CYCLE-${flow.id}`,
          tier: 'ERROR',
          code: 'M6_SUB_FLOW_CYCLE',
          scope: 'M6',
          elementId: flow.id,
          messageZh: `流程「${flow.id}」子流程调用链存在循环。`,
          messageEn: `Flow "${flow.id}" has a recursive cycle in SUB_FLOW_CALL.`,
        })
      }
    }
  }

  // ─── M7 Query & Report Validation ───────────────────────────────────────────
  if (suite.M7) {
    const boundBehaviors = new Set<string>()
    for (const qr of suite.M7.query_reports) {
      if (!qr.name.trim()) {
        addDiagnostic({
          id: `M7-EMPTY-NAME-${qr.id}`,
          tier: 'ERROR',
          code: 'M7_EMPTY_REPORT_NAME',
          scope: 'M7',
          elementId: qr.id,
          messageZh: `只读视图「${qr.id}」名称不能为空。`,
          messageEn: `Query report "${qr.id}" name must not be empty.`,
        })
      }
      if (boundBehaviors.has(qr.behaviorRef)) {
        addDiagnostic({
          id: `M7-DUP-BEH-${qr.id}`,
          tier: 'ERROR',
          code: 'M7_DUPLICATE_BEHAVIOR_BINDING',
          scope: 'M7',
          elementId: qr.id,
          messageZh: `M7 视图「${qr.id}」重复绑定了已占用的 M2 动作「${qr.behaviorRef}」。`,
          messageEn: `M7 report "${qr.id}" binds already-used M2 behavior "${qr.behaviorRef}".`,
        })
      }
      boundBehaviors.add(qr.behaviorRef)

      for (const col of qr.resultColumns) {
        if (FORBIDDEN_PUBLIC_FIELD_NAME_PATTERN.test(col.name)) {
          addDiagnostic({
            id: `M7-PRIVACY-COL-${qr.id}-${col.name}`,
            tier: 'ERROR',
            code: 'PUBLIC_VISIBILITY_PRIVACY_LEAK',
            scope: 'M7',
            elementId: qr.id,
            messageZh: `公开只读视图「${qr.id}」禁止输出仿真私有列「${col.name}」。`,
            messageEn: `Public query "${qr.id}" must not output private simulation column "${col.name}".`,
          })
        }
      }

      if (suite.M2) {
        const b = behaviorById.get(qr.behaviorRef)
        if (!b || b.behaviorType !== 'QUERY') {
          addDiagnostic({
            id: `M7-BEH-REF-${qr.id}`,
            tier: 'ERROR',
            code: 'M7_INVALID_BEHAVIOR_REF',
            scope: 'M7',
            elementId: qr.id,
            messageZh: `M7 视图「${qr.id}」绑定的 M2 动作「${qr.behaviorRef}」不存在或不是 QUERY 类型。`,
            messageEn: `M7 report "${qr.id}" behaviorRef "${qr.behaviorRef}" is missing or not QUERY.`,
          })
        } else if (
          b.queryReportRef !== qr.id &&
          !reportedM2M7Pairs.has(`${b.id}:${qr.id}`) &&
          !reportedM2M7Pairs.has(`${b.id}:MISSING`)
        ) {
          addDiagnostic({
            id: `M7-M2-MISMATCH-${qr.id}`,
            tier: 'ERROR',
            code: 'M2_M7_ONE_TO_ONE_MISMATCH',
            scope: 'M7',
            elementId: qr.id,
            messageZh: `M7 视图「${qr.id}」绑定的 M2 动作「${b.id}」未反向声明 queryReportRef="${qr.id}"。`,
            messageEn: `M7 report "${qr.id}" binds behavior "${b.id}" whose queryReportRef does not match.`,
          })
        }
      }

      if (qr.queryType === 'REPORT' && !qr.reportOptions) {
        addDiagnostic({
          id: `M7-REPORT-OPT-${qr.id}`,
          tier: 'ERROR',
          code: 'M7_MISSING_REPORT_OPTIONS',
          scope: 'M7',
          elementId: qr.id,
          messageZh: `M7 固定报表「${qr.id}」必须声明 reportOptions。`,
          messageEn: `M7 REPORT "${qr.id}" must define reportOptions.`,
        })
      }
      if (qr.queryType !== 'REPORT' && qr.reportOptions) {
        addDiagnostic({
          id: `M7-NONREPORT-OPT-${qr.id}`,
          tier: 'ERROR',
          code: 'M7_UNEXPECTED_REPORT_OPTIONS',
          scope: 'M7',
          elementId: qr.id,
          messageZh: `M7 非固定报表「${qr.id}」不得携带 reportOptions。`,
          messageEn: `M7 non-REPORT "${qr.id}" must not define reportOptions.`,
        })
      }

      if (suite.M1) {
        if (!resolveCanonicalAgg(qr.primarySource.aggregateRef)) {
          addDiagnostic({
            id: `M7-PRIM-SRC-${qr.id}`,
            tier: 'ERROR',
            code: 'M7_DANGLING_PRIMARY_SOURCE',
            scope: 'M7',
            elementId: qr.id,
            messageZh: `M7「${qr.id}」主数据源「${qr.primarySource.aggregateRef}」不存在。`,
            messageEn: `M7 "${qr.id}" primarySource "${qr.primarySource.aggregateRef}" does not exist in M1.`,
          })
        }
        for (const so of qr.sourceObjects ?? []) {
          if (!resolveCanonicalAgg(so.objectRef)) {
            addDiagnostic({
              id: `M7-SRC-OBJ-${qr.id}-${so.alias}`,
              tier: 'ERROR',
              code: 'M7_DANGLING_SOURCE_OBJECT',
              scope: 'M7',
              elementId: qr.id,
              messageZh: `M7「${qr.id}」数据源「${so.objectRef}」不存在。`,
              messageEn: `M7 "${qr.id}" sourceObject "${so.objectRef}" does not exist in M1.`,
            })
          }
        }
        for (const jn of qr.joins) {
          if (!resolveCanonicalAgg(jn.aggregateRef)) {
            addDiagnostic({
              id: `M7-JOIN-AGG-${qr.id}-${jn.alias}`,
              tier: 'ERROR',
              code: 'M7_DANGLING_JOIN_AGGREGATE',
              scope: 'M7',
              elementId: qr.id,
              messageZh: `M7「${qr.id}」关联对象「${jn.aggregateRef}」不存在。`,
              messageEn: `M7 "${qr.id}" join aggregateRef "${jn.aggregateRef}" does not exist in M1.`,
            })
          }
          if (jn.relationRef && !associationIds.has(jn.relationRef)) {
            addDiagnostic({
              id: `M7-JOIN-REL-${qr.id}-${jn.relationRef}`,
              tier: 'ERROR',
              code: 'M7_DANGLING_JOIN_RELATION',
              scope: 'M7',
              elementId: qr.id,
              messageZh: `M7「${qr.id}」关联关系「${jn.relationRef}」在 M1 中不存在。`,
              messageEn: `M7 "${qr.id}" join relationRef "${jn.relationRef}" does not exist in M1.`,
            })
          }
        }
      }

      const declaredParams = new Set(qr.parameters.map((p) => p.name))
      for (const cond of qr.conditions) {
        if (cond.parameterRef && !declaredParams.has(cond.parameterRef)) {
          addDiagnostic({
            id: `M7-COND-PARAM-${qr.id}-${cond.parameterRef}`,
            tier: 'ERROR',
            code: 'M7_UNDECLARED_CONDITION_PARAMETER',
            scope: 'M7',
            elementId: qr.id,
            messageZh: `M7「${qr.id}」过滤条件引用了未声明参数「${cond.parameterRef}」。`,
            messageEn: `M7 "${qr.id}" condition references undeclared parameter "${cond.parameterRef}".`,
          })
        }
      }

      const sqlParamRegex = /(?:^|[^:]):([a-zA-Z_][a-zA-Z0-9_]*)/g
      let match: RegExpExecArray | null
      while ((match = sqlParamRegex.exec(qr.referenceSql.sql)) !== null) {
        const paramName = match[1]
        if (paramName && !declaredParams.has(paramName)) {
          addDiagnostic({
            id: `M7-SQL-PARAM-${qr.id}-${paramName}`,
            tier: 'ERROR',
            code: 'M7_UNDECLARED_SQL_PARAMETER',
            scope: 'M7',
            elementId: qr.id,
            messageZh: `M7「${qr.id}」参考 SQL 使用了未声明参数 :${paramName}。`,
            messageEn: `M7 "${qr.id}" referenceSql uses undeclared parameter :${paramName}.`,
          })
        }
      }
    }
  }

  // ─── MU UI Validation & Reverse Traceability ────────────────────────────────
  if (suite.MU) {
    const referencedUserActionBehaviors = new Set<string>()
    const screenReferencedScenarios = new Map<string, Set<string>>()
    const screenReferencedReports = new Map<string, Set<string>>()

    for (const screen of suite.MU.screens) {
      const elementMap = new Map(screen.elements.map((e) => [e.elementId, e]))
      const scenSet = new Set<string>()
      const rptSet = new Set<string>()
      screenReferencedScenarios.set(screen.screenId, scenSet)
      screenReferencedReports.set(screen.screenId, rptSet)

      if (suite.M5) {
        for (const rId of screen.roleRefs) {
          if (!roleIds.has(rId)) {
            addDiagnostic({
              id: `MU-SCR-ROLE-${screen.screenId}-${rId}`,
              tier: 'ERROR',
              code: 'MU_DANGLING_ROLE_REF',
              scope: 'MU',
              elementId: screen.screenId,
              messageZh: `屏幕「${screen.screenId}」引用了不存在的 M5 岗位「${rId}」。`,
              messageEn: `Screen "${screen.screenId}" roleRef "${rId}" does not exist in M5.`,
            })
          }
        }
      }

      if (screen.layout) {
        const layoutElements = extractLayoutElementIds(screen.layout)
        for (const le of layoutElements) {
          const def = elementMap.get(le.elementId)
          if (!def) {
            addDiagnostic({
              id: `MU-LAYOUT-EL-${screen.screenId}-${le.elementId}`,
              tier: 'ERROR',
              code: 'MU_LAYOUT_UNKNOWN_ELEMENT',
              scope: 'MU',
              elementId: screen.screenId,
              messageZh: `屏幕「${screen.screenId}」布局引用的控件「${le.elementId}」未声明。`,
              messageEn: `Screen "${screen.screenId}" layout references undeclared element "${le.elementId}".`,
            })
          } else if (le.requiredInLayout && !def.required) {
            addDiagnostic({
              id: `MU-LAYOUT-REQ-${screen.screenId}-${le.elementId}`,
              tier: 'ERROR',
              code: 'MU_LAYOUT_REQUIRED_MISMATCH',
              scope: 'MU',
              elementId: screen.screenId,
              messageZh: `屏幕「${screen.screenId}」布局将「${le.elementId}*」标为必填，但 elements 中 required 为 false。`,
              messageEn: `Screen "${screen.screenId}" layout marks "${le.elementId}*" required, but element.required is false.`,
            })
          }
        }
      }

      for (const el of screen.elements) {
        if (el.dataBinding && suite.M1) {
          const normBind = normalizeAttrPath(el.dataBinding)
          if (normBind.includes('.')) {
            const dotIdx = normBind.indexOf('.')
            const aggPrefix = normBind.slice(0, dotIdx)
            const attrRest = normBind.slice(dotIdx + 1)
            const agg = resolveCanonicalAgg(aggPrefix)
            const validAttrs = agg ? aggValidAttrPaths.get(agg.id) : undefined
            const isQueryFilterParam = Boolean(
              agg &&
                ((suite.M7?.query_reports ?? []).some(
                  (qr) =>
                    resolveCanonicalAgg(qr.primarySource.aggregateRef)?.id === agg.id &&
                    qr.parameters.some((p) => p.name === attrRest),
                ) ||
                  (suite.M2?.behaviors ?? []).some(
                    (b) =>
                      b.behaviorType === 'QUERY' &&
                      resolveCanonicalAgg(b.ownerEntity)?.id === agg.id &&
                      b.inputParameters.some((p) => p.name === attrRest),
                  )),
            )
            if (
              !agg ||
              (validAttrs &&
                !validAttrs.has(attrRest) &&
                !IMPLICIT_PERSISTENCE_ATTRS.has(attrRest) &&
                !isQueryFilterParam)
            ) {
              addDiagnostic({
                id: `MU-EL-BIND-${screen.screenId}-${el.elementId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_DATA_BINDING',
                scope: 'MU',
                elementId: screen.screenId,
                messageZh: `屏幕「${screen.screenId}」控件「${el.elementId}」dataBinding「${el.dataBinding}」在 M1 中不存在。`,
                messageEn: `Element "${el.elementId}" on "${screen.screenId}" has unknown M1 dataBinding "${el.dataBinding}".`,
              })
            }
          } else if (!resolveCanonicalAgg(normBind)) {
            addDiagnostic({
              id: `MU-EL-BIND-${screen.screenId}-${el.elementId}`,
              tier: 'ERROR',
              code: 'MU_DANGLING_DATA_BINDING',
              scope: 'MU',
              elementId: screen.screenId,
              messageZh: `屏幕「${screen.screenId}」控件「${el.elementId}」dataBinding「${el.dataBinding}」在 M1 中不存在。`,
              messageEn: `Element "${el.elementId}" on "${screen.screenId}" has unknown M1 dataBinding "${el.dataBinding}".`,
            })
          }
        }

        if (el.dictionaryRef && suite.M1) {
          const dictId = el.dictionaryRef.split('.')[0] ?? ''
          if (!dictionaryTypes.has(dictId)) {
            addDiagnostic({
              id: `MU-EL-DICT-${screen.screenId}-${el.elementId}`,
              tier: 'ERROR',
              code: 'MU_DANGLING_DICTIONARY_REF',
              scope: 'MU',
              elementId: screen.screenId,
              messageZh: `屏幕「${screen.screenId}」控件「${el.elementId}」引用的字典「${el.dictionaryRef}」不存在。`,
              messageEn: `Element "${el.elementId}" on "${screen.screenId}" references unknown dictionary "${el.dictionaryRef}".`,
            })
          }
        }

        if (el.dataSource) {
          if (reportIds.has(el.dataSource)) {
            rptSet.add(el.dataSource)
          } else if (suite.M7 && suite.M1) {
            const dsDict = el.dataSource.split('.')[0] ?? ''
            const isM1 = Boolean(resolveCanonicalAgg(el.dataSource)) || dictionaryTypes.has(dsDict)
            if (!isM1 && !behaviorIds.has(el.dataSource)) {
              addDiagnostic({
                id: `MU-EL-DS-${screen.screenId}-${el.elementId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_DATA_SOURCE',
                scope: 'MU',
                elementId: screen.screenId,
                messageZh: `屏幕「${screen.screenId}」控件「${el.elementId}」数据源「${el.dataSource}」不存在。`,
                messageEn: `Element "${el.elementId}" on "${screen.screenId}" references unknown dataSource "${el.dataSource}".`,
              })
            }
          }
        }

        if (el.permissionRef && suite.M5 && !permissionIds.has(el.permissionRef)) {
          addDiagnostic({
            id: `MU-EL-PERM-${screen.screenId}-${el.elementId}`,
            tier: 'ERROR',
            code: 'MU_DANGLING_PERMISSION_REF',
            scope: 'MU',
            elementId: screen.screenId,
            messageZh: `屏幕「${screen.screenId}」控件「${el.elementId}」引用了不存在的授权策略「${el.permissionRef}」。`,
            messageEn: `Element "${el.elementId}" on "${screen.screenId}" references unknown M5 permission "${el.permissionRef}".`,
          })
        }
      }

      for (const ev of screen.events) {
        if (
          !elementMap.has(ev.triggerElementId) &&
          !(ev.triggerAction === 'LOAD' && ev.triggerElementId === screen.screenId)
        ) {
          addDiagnostic({
            id: `MU-EV-TRIG-${screen.screenId}-${ev.eventId}`,
            tier: 'ERROR',
            code: 'MU_DANGLING_TRIGGER_ELEMENT',
            scope: 'MU',
            elementId: screen.screenId,
            messageZh: `UI 事件「${ev.eventId}」触发控件「${ev.triggerElementId}」不存在。`,
            messageEn: `UI event "${ev.eventId}" triggerElementId "${ev.triggerElementId}" does not exist on "${screen.screenId}".`,
          })
        }

        if (suite.M5) {
          for (const permId of ev.permissions) {
            if (!permissionIds.has(permId)) {
              addDiagnostic({
                id: `MU-EV-PERM-${ev.eventId}-${permId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_PERMISSION_REF',
                scope: 'MU',
                elementId: ev.eventId,
                messageZh: `UI 事件「${ev.eventId}」引用了不存在的授权策略「${permId}」。`,
                messageEn: `UI event "${ev.eventId}" references unknown M5 permission "${permId}".`,
              })
            }
          }
        }

        let prevRank = 0
        const calledBehaviorsInChain = new Set<string>()
        for (const step of ev.callChain) {
          const rank = CALL_CHAIN_STEP_RANK[step.stepType] ?? 99
          if (rank < prevRank) {
            addDiagnostic({
              id: `MU-CHAIN-ORDER-${screen.screenId}-${ev.eventId}-${step.stepOrder}`,
              tier: 'ERROR',
              code: 'MU_INVALID_CALL_CHAIN_ORDER',
              scope: 'MU',
              elementId: ev.eventId,
              messageZh: `UI 事件「${ev.eventId}」步骤 ${step.stepOrder}（${step.stepType}）违反调用链顺序。`,
              messageEn: `UI event "${ev.eventId}" step ${step.stepOrder} (${step.stepType}) violates callChain ordering.`,
            })
          }
          prevRank = rank

          if (step.stepType === 'VALIDATE' && suite.M3) {
            const candidateRuleIds = [
              ...new Set([
                ...(step.refId && step.refId !== 'VALIDATE' ? [step.refId] : []),
                ...(step.rules ?? []),
              ]),
            ]
            for (const rId of candidateRuleIds) {
              const targetRule = ruleById.get(rId)
              if (!targetRule) {
                addDiagnostic({
                  id: `MU-CHAIN-RULE-${ev.eventId}-${rId}`,
                  tier: 'ERROR',
                  code: 'MU_DANGLING_VALIDATE_RULE',
                  scope: 'MU',
                  elementId: ev.eventId,
                  messageZh: `UI 事件「${ev.eventId}」前置校验引用了不存在的 M3 规则「${rId}」。`,
                  messageEn: `UI event "${ev.eventId}" VALIDATE references unknown M3 rule "${rId}".`,
                })
              } else if (
                targetRule.triggeredBehaviors.length > 0 ||
                targetRule.producedEvents.length > 0
              ) {
                addDiagnostic({
                  id: `MU-VALIDATE-SIDEEFFECT-${ev.eventId}-${rId}`,
                  tier: 'ERROR',
                  code: 'MU_VALIDATE_RULE_HAS_SIDE_EFFECTS',
                  scope: 'MU',
                  elementId: ev.eventId,
                  messageZh: `UI 事件「${ev.eventId}」VALIDATE 步骤引用了含副作用的规则「${rId}」。`,
                  messageEn: `UI event "${ev.eventId}" VALIDATE references rule "${rId}" which has side effects.`,
                })
              }
            }
          }

          if (step.stepType === 'BEHAVIOR_CALL') {
            calledBehaviorsInChain.add(step.refId)
            referencedUserActionBehaviors.add(step.refId)
            if (suite.M2 && !behaviorIds.has(step.refId)) {
              addDiagnostic({
                id: `MU-CHAIN-BEH-${ev.eventId}-${step.refId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_BEHAVIOR_CALL',
                scope: 'MU',
                elementId: ev.eventId,
                messageZh: `UI 事件「${ev.eventId}」调用了不存在的 M2 动作「${step.refId}」。`,
                messageEn: `UI event "${ev.eventId}" BEHAVIOR_CALL references unknown behavior "${step.refId}".`,
              })
            }
          }

          if (step.stepType === 'EVENT_EMIT' && suite.ME) {
            const targetEv = eventById.get(step.refId)
            if (!targetEv) {
              addDiagnostic({
                id: `MU-CHAIN-EV-${ev.eventId}-${step.refId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_EVENT_EMIT',
                scope: 'MU',
                elementId: ev.eventId,
                messageZh: `UI 事件「${ev.eventId}」发出了不存在的 ME 事件「${step.refId}」。`,
                messageEn: `UI event "${ev.eventId}" EVENT_EMIT references unknown ME event "${step.refId}".`,
              })
            } else if (
              targetEv.producerType === 'BEHAVIOR' &&
              !calledBehaviorsInChain.has(targetEv.producerBehaviorRef)
            ) {
              addDiagnostic({
                id: `MU-CHAIN-PRODUCER-${ev.eventId}-${step.refId}`,
                tier: 'ERROR',
                code: 'MU_EVENT_EMIT_WITHOUT_PRODUCER_BEHAVIOR',
                scope: 'MU',
                elementId: ev.eventId,
                messageZh: `UI 事件「${ev.eventId}」发出事件「${step.refId}」前未调用其生产者动作「${targetEv.producerBehaviorRef}」。`,
                messageEn: `UI event "${ev.eventId}" emits "${step.refId}" before calling producer "${targetEv.producerBehaviorRef}".`,
              })
            }
          }

          if (step.stepType === 'SCENARIO_CALL') {
            scenSet.add(step.refId)
            if (suite.M4 && !automationIds.has(step.refId)) {
              addDiagnostic({
                id: `MU-CHAIN-SCEN-${ev.eventId}-${step.refId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_SCENARIO_CALL',
                scope: 'MU',
                elementId: ev.eventId,
                messageZh: `UI 事件「${ev.eventId}」调用了不存在的 M4 业务联动「${step.refId}」。`,
                messageEn: `UI event "${ev.eventId}" SCENARIO_CALL references unknown M4 automation "${step.refId}".`,
              })
            }
          }

          if (step.stepType === 'REPORT_CALL' || step.stepType === 'QUERY_REPORT') {
            if (reportIds.has(step.refId)) {
              rptSet.add(step.refId)
              const rep = reportById.get(step.refId)
              if (rep) referencedUserActionBehaviors.add(rep.behaviorRef)
            }
            if (behaviorIds.has(step.refId)) {
              referencedUserActionBehaviors.add(step.refId)
              const beh = behaviorById.get(step.refId)
              if (beh?.queryReportRef) rptSet.add(beh.queryReportRef)
            }
            if (suite.M7 && !reportIds.has(step.refId) && !behaviorIds.has(step.refId)) {
              addDiagnostic({
                id: `MU-CHAIN-REP-${ev.eventId}-${step.refId}`,
                tier: 'ERROR',
                code: 'MU_DANGLING_REPORT_CALL',
                scope: 'MU',
                elementId: ev.eventId,
                messageZh: `UI 事件「${ev.eventId}」引用了不存在的 M7 查询视图「${step.refId}」。`,
                messageEn: `UI event "${ev.eventId}" references unknown M7 report "${step.refId}".`,
              })
            }
          }

          if (step.stepType === 'NAVIGATE' && step.refId !== 'EXIT' && !screenIds.has(step.refId)) {
            addDiagnostic({
              id: `MU-CHAIN-NAV-${ev.eventId}-${step.refId}`,
              tier: 'ERROR',
              code: 'MU_DANGLING_NAVIGATE_SCREEN',
              scope: 'MU',
              elementId: ev.eventId,
              messageZh: `UI 事件「${ev.eventId}」跳转目标屏幕「${step.refId}」不存在。`,
              messageEn: `UI event "${ev.eventId}" NAVIGATE target "${step.refId}" does not exist.`,
            })
          }
        }
      }
    }

    for (const edge of suite.MU.navigation_edges) {
      if (!screenIds.has(edge.fromScreen)) {
        addDiagnostic({
          id: `MU-NAV-FROM-${edge.id}`,
          tier: 'ERROR',
          code: 'MU_DANGLING_NAVIGATE_SCREEN',
          scope: 'MU',
          elementId: edge.id,
          messageZh: `导航边「${edge.id}」来源屏幕「${edge.fromScreen}」不存在。`,
          messageEn: `Navigation edge "${edge.id}" fromScreen "${edge.fromScreen}" does not exist.`,
        })
      }
      if (edge.toScreen !== 'EXIT' && !screenIds.has(edge.toScreen)) {
        addDiagnostic({
          id: `MU-NAV-TO-${edge.id}`,
          tier: 'ERROR',
          code: 'MU_DANGLING_NAVIGATE_SCREEN',
          scope: 'MU',
          elementId: edge.id,
          messageZh: `导航边「${edge.id}」目标屏幕「${edge.toScreen}」不存在。`,
          messageEn: `Navigation edge "${edge.id}" toScreen "${edge.toScreen}" does not exist.`,
        })
      }
      if (edge.triggerEventId && !allUiEventIds.has(edge.triggerEventId)) {
        addDiagnostic({
          id: `MU-NAV-EV-${edge.id}`,
          tier: 'ERROR',
          code: 'MU_DANGLING_NAVIGATION_EVENT',
          scope: 'MU',
          elementId: edge.id,
          messageZh: `导航边「${edge.id}」触发事件「${edge.triggerEventId}」不存在。`,
          messageEn: `Navigation edge "${edge.id}" triggerEventId "${edge.triggerEventId}" does not exist.`,
        })
      }
    }

    for (const cc of suite.MU.cross_cutting_ui) {
      for (const sId of cc.scopeScreens) {
        if (sId !== '*' && !screenIds.has(sId)) {
          addDiagnostic({
            id: `MU-CC-SCR-${cc.id}-${sId}`,
            tier: 'ERROR',
            code: 'MU_DANGLING_NAVIGATE_SCREEN',
            scope: 'MU',
            elementId: cc.id,
            messageZh: `全局 UI 规则「${cc.id}」适用屏幕「${sId}」不存在。`,
            messageEn: `Cross-cutting UI "${cc.id}" scopeScreen "${sId}" does not exist.`,
          })
        }
      }
      if (suite.M3) {
        for (const rId of cc.rules ?? []) {
          if (!ruleIds.has(rId)) {
            addDiagnostic({
              id: `MU-CC-RULE-${cc.id}-${rId}`,
              tier: 'ERROR',
              code: 'MU_DANGLING_VALIDATE_RULE',
              scope: 'MU',
              elementId: cc.id,
              messageZh: `全局 UI 规则「${cc.id}」引用了不存在的 M3 规则「${rId}」。`,
              messageEn: `Cross-cutting UI "${cc.id}" references unknown M3 rule "${rId}".`,
            })
          }
        }
      }
    }

    // Reverse traceability: every M2 USER_ACTION must be traced in MU
    if (suite.M2) {
      for (const b of suite.M2.behaviors) {
        if (b.triggerType === 'USER_ACTION' && !referencedUserActionBehaviors.has(b.id)) {
          addDiagnostic({
            id: `MU-UNTRACED-BEH-${b.id}`,
            tier: 'ERROR',
            code: 'MU_UNTRACED_USER_ACTION_BEHAVIOR',
            scope: 'MU',
            elementId: b.id,
            messageZh: `M2 用户动作「${b.name} (${b.id})」未被任何 MU UI 事件调用链追溯。`,
            messageEn: `M2 USER_ACTION behavior "${b.id}" is not traced by any MU UI event callChain.`,
          })
        }
        for (const uiEvId of b.uiEventRefs ?? []) {
          const entry = uiEventById.get(uiEvId)
          const callsBehavior = entry?.event.callChain.some(
            (s) =>
              (s.stepType === 'BEHAVIOR_CALL' && s.refId === b.id) ||
              ((s.stepType === 'REPORT_CALL' || s.stepType === 'QUERY_REPORT') &&
                (s.refId === b.id || (b.queryReportRef !== undefined && s.refId === b.queryReportRef))),
          )
          if (!entry || !callsBehavior) {
            addDiagnostic({
              id: `M2-UI-EV-REF-${b.id}-${uiEvId}`,
              tier: 'ERROR',
              code: 'M2_DANGLING_UI_EVENT_REF',
              scope: 'M2',
              elementId: b.id,
              messageZh: `M2 动作「${b.id}」的 uiEventRefs「${uiEvId}」无效或未调用该动作。`,
              messageEn: `M2 behavior "${b.id}" uiEventRefs "${uiEvId}" does not exist or does not invoke "${b.id}".`,
            })
          }
        }
      }
    }

    if (suite.M1) {
      const checkM1UiBindings = (ownerId: string, uiBindings: readonly string[] | undefined, label: string) => {
        for (const bindRef of uiBindings ?? []) {
          if (!screenIds.has(bindRef) && !allUiElementIds.has(bindRef)) {
            addDiagnostic({
              id: `M1-UI-BIND-${ownerId}-${label}-${bindRef}`,
              tier: 'ERROR',
              code: 'M1_DANGLING_UI_BINDING',
              scope: 'M1',
              elementId: ownerId,
              messageZh: `M1「${label}」的 uiBindings「${bindRef}」在 MU 中不存在。`,
              messageEn: `M1 "${label}" uiBindings "${bindRef}" does not exist in MU.`,
            })
          }
        }
      }
      for (const agg of suite.M1.aggregates) {
        checkM1UiBindings(agg.id, agg.uiBindings, agg.name)
        for (const attr of agg.attributes) checkM1UiBindings(agg.id, attr.uiBindings, `${agg.name}.${attr.name}`)
      }
    }

    if (suite.M3) {
      for (const r of suite.M3.rules) {
        for (const uiEvId of r.uiValidationRefs ?? []) {
          const entry = uiEventById.get(uiEvId)
          const validatesRule = entry?.event.callChain.some(
            (s) =>
              s.stepType === 'VALIDATE' &&
              (s.refId === r.id || (s.rules !== undefined && s.rules.includes(r.id))),
          )
          if (!entry || !validatesRule) {
            addDiagnostic({
              id: `M3-UI-VAL-REF-${r.id}-${uiEvId}`,
              tier: 'ERROR',
              code: 'M3_DANGLING_UI_VALIDATION_REF',
              scope: 'M3',
              elementId: r.id,
              messageZh: `M3 规则「${r.id}」的 uiValidationRefs「${uiEvId}」无效。`,
              messageEn: `M3 rule "${r.id}" uiValidationRefs "${uiEvId}" is invalid.`,
            })
          }
        }
      }
    }

    if (suite.M4) {
      for (const sc of suite.M4.event_scenarios) {
        if (sc.uiTriggerScreen) {
          const scenOnScreen = screenReferencedScenarios.get(sc.uiTriggerScreen)
          if (!screenIds.has(sc.uiTriggerScreen) || !scenOnScreen?.has(sc.id)) {
            addDiagnostic({
              id: `M4-UI-SCR-${sc.id}-${sc.uiTriggerScreen}`,
              tier: 'ERROR',
              code: 'M4_DANGLING_UI_TRIGGER_SCREEN',
              scope: 'M4',
              elementId: sc.id,
              messageZh: `M4 业务联动「${sc.id}」的 uiTriggerScreen「${sc.uiTriggerScreen}」无效。`,
              messageEn: `M4 automation "${sc.id}" uiTriggerScreen "${sc.uiTriggerScreen}" is invalid.`,
            })
          }
        }
      }
    }

    if (suite.M5) {
      for (const perm of suite.M5.permissions) {
        for (const elId of perm.uiControlledElements) {
          if (!allUiElementIds.has(elId)) {
            addDiagnostic({
              id: `M5-UI-EL-${perm.id}-${elId}`,
              tier: 'ERROR',
              code: 'M5_DANGLING_UI_CONTROLLED_ELEMENT',
              scope: 'M5',
              elementId: perm.id,
              messageZh: `M5 授权策略「${perm.id}」的 uiControlledElements「${elId}」在 MU 中不存在。`,
              messageEn: `M5 permission "${perm.id}" uiControlledElement "${elId}" does not exist in MU.`,
            })
          }
        }
      }
    }

    if (suite.M6) {
      for (const flow of suite.M6.flows) {
        for (const act of flow.activities) {
          if (act.screenRef && !screenIds.has(act.screenRef)) {
            addDiagnostic({
              id: `M6-SCR-REF-${flow.id}-${act.id}`,
              tier: 'ERROR',
              code: 'M6_DANGLING_SCREEN_REF',
              scope: 'M6',
              elementId: flow.id,
              messageZh: `M6 流程「${flow.id}」节点「${act.id}」screenRef「${act.screenRef}」在 MU 中不存在。`,
              messageEn: `M6 flow "${flow.id}" activity "${act.id}" screenRef "${act.screenRef}" does not exist in MU.`,
            })
          }
        }
      }
    }

    if (suite.M7) {
      for (const qr of suite.M7.query_reports) {
        for (const scrId of qr.uiScreenRefs ?? []) {
          const rptsOnScreen = screenReferencedReports.get(scrId)
          if (!screenIds.has(scrId) || !rptsOnScreen?.has(qr.id)) {
            addDiagnostic({
              id: `M7-UI-SCR-${qr.id}-${scrId}`,
              tier: 'ERROR',
              code: 'M7_DANGLING_UI_SCREEN_REF',
              scope: 'M7',
              elementId: qr.id,
              messageZh: `M7 视图「${qr.id}」的 uiScreenRefs「${scrId}」无效。`,
              messageEn: `M7 report "${qr.id}" uiScreenRef "${scrId}" is invalid.`,
            })
          }
        }
      }
    }
  }

  // ─── MM Mapping Validation ──────────────────────────────────────────────────
  if (suite.MM) {
    const allMasterTables = new Set<string>()
    for (const mp of suite.MM.mappings) {
      registerGlobalId(mp.id, 'MM', 'StorageMapping')
      for (const tm of mp.tableMappings) {
        if (tm.tableRole === 'MASTER') allMasterTables.add(tm.tableName)
      }
    }

    for (const mapping of suite.MM.mappings) {
      const resolvedAgg = suite.M1
        ? (resolveCanonicalAgg(mapping.objectRef) ?? resolveCanonicalAgg(mapping.objectName))
        : undefined
      if (suite.M1 && !resolvedAgg) {
        addDiagnostic({
          id: `MM-OBJ-REF-${mapping.id}`,
          tier: 'ERROR',
          code: 'MM_DANGLING_OBJECT_REF',
          scope: 'MM',
          elementId: mapping.id,
          messageZh: `存储归属映射「${mapping.id}」的 objectRef「${mapping.objectRef}」在 M1 中不存在。`,
          messageEn: `Mapping "${mapping.id}" objectRef "${mapping.objectRef}" does not resolve to an M1 aggregate.`,
        })
      }

      const masterTables = mapping.tableMappings.filter((t) => t.tableRole === 'MASTER')
      if (mapping.objectRole === 'AGGREGATE_ROOT' && masterTables.length === 0) {
        addDiagnostic({
          id: `MM-NO-MASTER-${mapping.id}`,
          tier: 'ERROR',
          code: 'MM_MISSING_MASTER_TABLE',
          scope: 'MM',
          elementId: mapping.id,
          messageZh: `存储归属映射「${mapping.id}」必须至少包含一张 tableRole=MASTER 主表。`,
          messageEn: `Mapping "${mapping.id}" must contain at least one MASTER table.`,
        })
      }

      const localMasterNames = new Set(masterTables.map((t) => t.tableName))
      for (const tm of mapping.tableMappings) {
        if (tm.tableRole === 'DETAIL' || tm.tableRole === 'EXT') {
          const hasMasterFk =
            tm.foreignKeys.some(
              (fk) => localMasterNames.has(fk.targetTable) || allMasterTables.has(fk.targetTable),
            ) ||
            tm.columnMappings.some(
              (cm) =>
                Boolean(cm.isForeignKey) &&
                Boolean(cm.fkTargetTable) &&
                (localMasterNames.has(cm.fkTargetTable ?? '') ||
                  allMasterTables.has(cm.fkTargetTable ?? '')),
            )
          if (!hasMasterFk) {
            addDiagnostic({
              id: `MM-DETAIL-FK-${mapping.id}-${tm.tableName}`,
              tier: 'ERROR',
              code: 'MM_DETAIL_MISSING_MASTER_FK',
              scope: 'MM',
              elementId: mapping.id,
              messageZh: `映射「${mapping.id}」子表/扩展表「${tm.tableName}」必须声明指向 MASTER 主表的外键。`,
              messageEn: `${tm.tableRole} table "${tm.tableName}" in mapping "${mapping.id}" must reference a MASTER table.`,
            })
          }
        }

        for (const fk of tm.foreignKeys) {
          if (fk.associationRef && suite.M1 && !associationIds.has(fk.associationRef)) {
            addDiagnostic({
              id: `MM-FK-ASSOC-${mapping.id}-${tm.tableName}-${fk.fkName}`,
              tier: 'ERROR',
              code: 'MM_DANGLING_ASSOCIATION_REF',
              scope: 'MM',
              elementId: mapping.id,
              messageZh: `外键「${fk.fkName}」引用的 M1 关联「${fk.associationRef}」不存在。`,
              messageEn: `Foreign key "${fk.fkName}" associationRef "${fk.associationRef}" does not exist in M1.`,
            })
          }
        }

        if (suite.M1 && resolvedAgg) {
          const currentValidAttrs = aggValidAttrPaths.get(resolvedAgg.id)
          for (const cm of tm.columnMappings) {
            if (
              cm.isPrimaryKey ||
              cm.isForeignKey ||
              cm.isDerived ||
              IMPLICIT_PERSISTENCE_ATTRS.has(cm.attributeRef)
            ) {
              continue
            }
            const normRef = normalizeAttrPath(cm.attributeRef)
            let isValid = false
            if (normRef.includes('.')) {
              const dotIdx = normRef.indexOf('.')
              const prefix = normRef.slice(0, dotIdx)
              const rest = normRef.slice(dotIdx + 1)
              const prefixAgg = resolveCanonicalAgg(prefix)
              if (prefixAgg) {
                const prefixAttrs = aggValidAttrPaths.get(prefixAgg.id)
                isValid = Boolean(prefixAttrs?.has(rest)) || IMPLICIT_PERSISTENCE_ATTRS.has(rest)
              }
              if (!isValid && currentValidAttrs?.has(normRef)) isValid = true
            } else {
              isValid = Boolean(currentValidAttrs?.has(normRef))
            }
            if (!isValid) {
              addDiagnostic({
                id: `MM-ATTR-REF-${mapping.id}-${tm.tableName}-${cm.column}`,
                tier: 'ERROR',
                code: 'MM_DANGLING_ATTRIBUTE_REF',
                scope: 'MM',
                elementId: mapping.id,
                messageZh: `存储表「${tm.tableName}」列「${cm.column}」映射的属性「${cm.attributeRef}」在「${resolvedAgg.name}」中不存在。`,
                messageEn: `Column "${cm.column}" in "${tm.tableName}" maps unknown M1 attribute "${cm.attributeRef}".`,
              })
            }
          }
        }
      }
    }
  }

  // ─── MI Interface Validation ────────────────────────────────────────────────
  if (suite.MI) {
    for (const intf of suite.MI.interfaces) {
      registerGlobalId(intf.interfaceId, 'MI', 'Interface')

      for (const field of [...intf.inputFields, ...intf.outputFields]) {
        if (FORBIDDEN_PUBLIC_FIELD_NAME_PATTERN.test(field.name)) {
          addDiagnostic({
            id: `MI-PRIVACY-FIELD-${intf.interfaceId}-${field.name}`,
            tier: 'ERROR',
            code: 'PUBLIC_VISIBILITY_PRIVACY_LEAK',
            scope: 'MI',
            elementId: intf.interfaceId,
            messageZh: `公开契约接口「${intf.interfaceId}」禁止声明仿真私有字段「${field.name}」。`,
            messageEn: `Public interface "${intf.interfaceId}" must not declare private field "${field.name}".`,
          })
        }
      }

      if (intf.direction === 'PROVIDED' && suite.M2) {
        if (!intf.relatedBehaviorRef || !behaviorIds.has(intf.relatedBehaviorRef)) {
          addDiagnostic({
            id: `MI-PROVIDED-BEH-${intf.interfaceId}`,
            tier: 'ERROR',
            code: 'MI_PROVIDED_MISSING_BEHAVIOR',
            scope: 'MI',
            elementId: intf.interfaceId,
            messageZh: `对外提供接口「${intf.interfaceId}」必须关联有效的 M2 业务动作。`,
            messageEn: `PROVIDED interface "${intf.interfaceId}" must reference a valid M2 relatedBehaviorRef.`,
          })
        }
      }
      if (intf.direction === 'DEPENDENT') {
        if (suite.M5 && (!intf.relatedExternalEntityRef || !externalActorIds.has(intf.relatedExternalEntityRef))) {
          addDiagnostic({
            id: `MI-DEPENDENT-EXT-${intf.interfaceId}`,
            tier: 'ERROR',
            code: 'MI_DEPENDENT_MISSING_EXTERNAL_ENTITY',
            scope: 'MI',
            elementId: intf.interfaceId,
            messageZh: `依赖外部接口「${intf.interfaceId}」必须关联 M5 中的 EXTERNAL_ENTITY。`,
            messageEn: `DEPENDENT interface "${intf.interfaceId}" must reference an M5 EXTERNAL_ENTITY.`,
          })
        }
        if (intf.relatedBehaviorRef && suite.M2 && !behaviorIds.has(intf.relatedBehaviorRef)) {
          addDiagnostic({
            id: `MI-DEP-BEH-${intf.interfaceId}`,
            tier: 'ERROR',
            code: 'MI_DANGLING_BEHAVIOR_REF',
            scope: 'MI',
            elementId: intf.interfaceId,
            messageZh: `接口「${intf.interfaceId}」关联的 M2 动作「${intf.relatedBehaviorRef}」不存在。`,
            messageEn: `Interface "${intf.interfaceId}" relatedBehaviorRef "${intf.relatedBehaviorRef}" does not exist.`,
          })
        }
      }
      if (intf.interfaceCategory === 'EVENT' && suite.ME) {
        if (!intf.relatedEventRef || !eventIds.has(intf.relatedEventRef)) {
          addDiagnostic({
            id: `MI-EVENT-REF-${intf.interfaceId}`,
            tier: 'ERROR',
            code: 'MI_EVENT_MISSING_EVENT_REF',
            scope: 'MI',
            elementId: intf.interfaceId,
            messageZh: `事件接口「${intf.interfaceId}」必须关联已存在的 ME 事件。`,
            messageEn: `EVENT interface "${intf.interfaceId}" must reference an existing ME event.`,
          })
        }
      } else if (intf.relatedEventRef && suite.ME && !eventIds.has(intf.relatedEventRef)) {
        addDiagnostic({
          id: `MI-OPT-EV-${intf.interfaceId}`,
          tier: 'ERROR',
          code: 'MI_DANGLING_EVENT_REF',
          scope: 'MI',
          elementId: intf.interfaceId,
          messageZh: `接口「${intf.interfaceId}」关联的 ME 事件「${intf.relatedEventRef}」不存在。`,
          messageEn: `Interface "${intf.interfaceId}" relatedEventRef "${intf.relatedEventRef}" does not exist.`,
        })
      }
      if (intf.relatedEntityRef && suite.M1 && !resolveCanonicalAgg(intf.relatedEntityRef)) {
        addDiagnostic({
          id: `MI-ENT-REF-${intf.interfaceId}`,
          tier: 'ERROR',
          code: 'MI_DANGLING_ENTITY_REF',
          scope: 'MI',
          elementId: intf.interfaceId,
          messageZh: `接口「${intf.interfaceId}」关联的 M1 对象「${intf.relatedEntityRef}」不存在。`,
          messageEn: `Interface "${intf.interfaceId}" relatedEntityRef "${intf.relatedEntityRef}" does not exist.`,
        })
      }
      if (intf.relatedReportRef && suite.M7 && !reportIds.has(intf.relatedReportRef)) {
        addDiagnostic({
          id: `MI-RPT-REF-${intf.interfaceId}`,
          tier: 'ERROR',
          code: 'MI_DANGLING_REPORT_REF',
          scope: 'MI',
          elementId: intf.interfaceId,
          messageZh: `接口「${intf.interfaceId}」关联的 M7 视图「${intf.relatedReportRef}」不存在。`,
          messageEn: `Interface "${intf.interfaceId}" relatedReportRef "${intf.relatedReportRef}" does not exist.`,
        })
      }
    }
  }

  // ─── ClinMesh Implementation Bindings Validation ────────────────────────────
  const operationById = new Map<string, HisOperationDefinition>(
    operationCatalog.map((op) => [op.id, op]),
  )

  const validateRepoPath = (
    relPath: string,
    ownerId: string,
    visibility: BindingVisibility,
    scope: DiagnosticScope,
    fieldLabel: string,
  ): void => {
    if (!isRelativeManifestPath(relPath)) {
      addDiagnostic({
        id: `BIND-PATH-INVALID-${scope}-${ownerId}-${fieldLabel}`,
        tier: 'ERROR',
        code: 'BINDING_INVALID_PATH',
        scope,
        elementId: ownerId,
        path: relPath,
        messageZh: `绑定「${ownerId}」的 ${fieldLabel} 路径「${relPath}」必须为仓库内合法相对路径。`,
        messageEn: `Binding "${ownerId}" ${fieldLabel} path "${relPath}" must be a safe relative path.`,
      })
      return
    }
    if (visibility === 'public' && isForbiddenPublicPath(relPath)) {
      addDiagnostic({
        id: `BIND-PUBLIC-LEAK-${scope}-${ownerId}-${relPath}`,
        tier: 'ERROR',
        code: 'PUBLIC_VISIBILITY_PRIVACY_LEAK',
        scope,
        elementId: ownerId,
        path: relPath,
        messageZh: `公开绑定「${ownerId}」禁止引用内部私有或 Case Truth 路径「${relPath}」。`,
        messageEn: `Public binding "${ownerId}" must not reference private/internal path "${relPath}".`,
      })
    }
    if (repoRoot !== undefined) {
      const absPath = resolve(repoRoot, relPath)
      if (!existsSync(absPath)) {
        addDiagnostic({
          id: `BIND-MISSING-FILE-${scope}-${ownerId}-${relPath}`,
          tier: 'ERROR',
          code: 'BINDING_MISSING_SOURCE_FILE',
          scope,
          elementId: ownerId,
          path: relPath,
          messageZh: `绑定「${ownerId}」的 ${fieldLabel} 指向仓库中不存在的文件「${relPath}」。`,
          messageEn: `Binding "${ownerId}" ${fieldLabel} points to missing repo file "${relPath}".`,
        })
      }
    }
  }

  const validateBindingCommon = (entry: {
    readonly ontologyId: string
    readonly status: BindingStatus
    readonly visibility: BindingVisibility
    readonly docRef?: SourceAnchor | undefined
    readonly sourceRefs: readonly SourceAnchor[]
    readonly testRefs: readonly string[]
    readonly notes?: string | undefined
  }): void => {
    if (entry.status !== 'implemented') {
      addDiagnostic({
        id: `BIND-STATUS-${entry.ontologyId}`,
        tier: 'STAGE_WARNING',
        code: 'BINDING_NOT_IMPLEMENTED',
        scope: 'BINDINGS',
        elementId: entry.ontologyId,
        messageZh: `绑定「${entry.ontologyId}」当前状态为 ${entry.status}，待实施或核实。`,
        messageEn: `Binding "${entry.ontologyId}" has non-implemented status "${entry.status}".`,
      })
    }
    if (entry.visibility === 'public' && entry.notes && FORBIDDEN_PUBLIC_TEXT_PATH_PATTERN.test(entry.notes)) {
      addDiagnostic({
        id: `BIND-NOTES-LEAK-${entry.ontologyId}`,
        tier: 'ERROR',
        code: 'PUBLIC_VISIBILITY_PRIVACY_LEAK',
        scope: 'BINDINGS',
        elementId: entry.ontologyId,
        messageZh: `公开绑定「${entry.ontologyId}」备注中包含内部私有路径引用。`,
        messageEn: `Public binding "${entry.ontologyId}" notes reference a private internal path.`,
      })
    }
    if (entry.docRef) {
      validateRepoPath(entry.docRef.path, entry.ontologyId, entry.visibility, 'BINDINGS', 'docRef')
    }
    for (const src of entry.sourceRefs) {
      validateRepoPath(src.path, entry.ontologyId, entry.visibility, 'BINDINGS', 'sourceRef')
    }
    for (const testRef of entry.testRefs) {
      validateRepoPath(testRef, entry.ontologyId, entry.visibility, 'BINDINGS', 'testRef')
    }
  }

  const boundOperationBehaviorIds = new Set<string>()
  if (bindings) {
    const checkCategory = (
      category: string,
      entries: readonly { readonly ontologyId: string }[],
      validIds: ReadonlySet<string>,
    ): void => {
      const seen = new Set<string>()
      for (const entry of entries) {
        if (seen.has(entry.ontologyId)) {
          addDiagnostic({
            id: `BIND-DUP-${category}-${entry.ontologyId}`,
            tier: 'ERROR',
            code: 'BINDING_DUPLICATE_ONTOLOGY_ID',
            scope: 'BINDINGS',
            elementId: entry.ontologyId,
            messageZh: `bindings.yaml 的 ${category} 中重复绑定了本体 ID「${entry.ontologyId}」。`,
            messageEn: `Duplicate binding for ontologyId "${entry.ontologyId}" in ${category}.`,
          })
        }
        seen.add(entry.ontologyId)
        if (!validIds.has(entry.ontologyId)) {
          addDiagnostic({
            id: `BIND-DANGLING-${category}-${entry.ontologyId}`,
            tier: 'ERROR',
            code: 'BINDING_DANGLING_ONTOLOGY_ID',
            scope: 'BINDINGS',
            elementId: entry.ontologyId,
            messageZh: `bindings.yaml 的 ${category} 绑定指向不存在的本体 ID「${entry.ontologyId}」。`,
            messageEn: `Binding in ${category} points to non-existent ontologyId "${entry.ontologyId}".`,
          })
        }
      }
    }

    const m1AggIdSet = new Set((suite.M1?.aggregates ?? []).map((a) => a.id))
    checkCategory('objects', bindings.objects, m1AggIdSet)
    checkCategory('operations', bindings.operations, behaviorIds)
    checkCategory('rules', bindings.rules, ruleIds)
    checkCategory('events', bindings.events, eventIds)
    checkCategory('automations', bindings.automations, automationIds)
    checkCategory('flows', bindings.flows, flowIds)
    checkCategory('roles', bindings.roles, roleIds)
    checkCategory('screens', bindings.screens, screenIds)

    for (const obj of bindings.objects) validateBindingCommon(obj)
    for (const op of bindings.operations) {
      boundOperationBehaviorIds.add(op.ontologyId)
      validateBindingCommon(op)
      if (!operationById.has(op.operationId)) {
        addDiagnostic({
          id: `BIND-UNKNOWN-OP-${op.ontologyId}-${op.operationId}`,
          tier: op.status === 'implemented' ? 'ERROR' : 'STAGE_WARNING',
          code: 'BINDING_UNKNOWN_OPERATION_ID',
          scope: 'BINDINGS',
          elementId: op.ontologyId,
          messageZh: `动作绑定「${op.ontologyId}」指向的 operationId「${op.operationId}」在真实 hisOperationCatalog 中不存在。`,
          messageEn: `Operation binding "${op.ontologyId}" references unknown operationId "${op.operationId}" not found in hisOperationCatalog.`,
        })
      }
    }
    for (const rule of bindings.rules) validateBindingCommon(rule)
    for (const ev of bindings.events) validateBindingCommon(ev)
    for (const auto of bindings.automations) validateBindingCommon(auto)
    for (const flow of bindings.flows) validateBindingCommon(flow)
    for (const role of bindings.roles) validateBindingCommon(role)
    for (const screen of bindings.screens) {
      validateBindingCommon(screen)
      for (const comp of screen.uiComponents) {
        validateRepoPath(
          comp.sourcePath,
          screen.ontologyId,
          screen.visibility,
          'BINDINGS',
          `uiComponent(${comp.componentName})`,
        )
      }
    }

    if (suite.M2) {
      for (const b of suite.M2.behaviors) {
        if (b.behaviorType === 'COMMAND' && !boundOperationBehaviorIds.has(b.id)) {
          addDiagnostic({
            id: `BIND-UNBOUND-CMD-${b.id}`,
            tier: 'STAGE_WARNING',
            code: 'UNBOUND_COMMAND_BEHAVIOR',
            scope: 'BINDINGS',
            elementId: b.id,
            messageZh: `M2 命令动作「${b.id}」尚未在 bindings.yaml 中绑定真实 hisOperationCatalog 操作。`,
            messageEn: `M2 COMMAND behavior "${b.id}" is not yet bound in bindings.yaml.`,
          })
        }
      }
    }
  }

  // ─── ActionPlayground Fixtures Contract Validation ──────────────────────────
  if (actionFixtures) {
    const seenFixtureIds = new Set<string>()
    for (const fixture of actionFixtures.fixtures) {
      if (seenFixtureIds.has(fixture.id)) {
        addDiagnostic({
          id: `FIX-DUP-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_DUPLICATE_ID',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `ActionFixture ID「${fixture.id}」重复。`,
          messageEn: `Duplicate ActionFixture id "${fixture.id}".`,
        })
      }
      seenFixtureIds.add(fixture.id)

      if (fixture.status !== 'implemented') {
        addDiagnostic({
          id: `FIX-STATUS-${fixture.id}`,
          tier: 'STAGE_WARNING',
          code: 'FIXTURE_NOT_IMPLEMENTED',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `演练样例「${fixture.id}」状态为 ${fixture.status}。`,
          messageEn: `ActionFixture "${fixture.id}" has status "${fixture.status}".`,
        })
      }

      if (suite.M2 && !behaviorIds.has(fixture.behaviorId)) {
        addDiagnostic({
          id: `FIX-DANGLING-BEH-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_DANGLING_BEHAVIOR_ID',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `演练样例「${fixture.id}」引用了不存在的 M2 业务动作「${fixture.behaviorId}」。`,
          messageEn: `ActionFixture "${fixture.id}" references unknown M2 behavior "${fixture.behaviorId}".`,
        })
      }

      if (suite.M3) {
        for (const ruleId of fixture.relatedRuleIds) {
          if (!ruleIds.has(ruleId)) {
            addDiagnostic({
              id: `FIX-DANGLING-RULE-${fixture.id}-${ruleId}`,
              tier: 'ERROR',
              code: 'FIXTURE_DANGLING_RULE_ID',
              scope: 'FIXTURES',
              elementId: fixture.id,
              messageZh: `演练样例「${fixture.id}」引用了不存在的 M3 规则「${ruleId}」。`,
              messageEn: `ActionFixture "${fixture.id}" references unknown M3 rule "${ruleId}".`,
            })
          }
        }
      }

      validateRepoPath(
        fixture.sourceTestRef,
        fixture.id,
        fixture.visibility,
        'FIXTURES',
        'sourceTestRef',
      )

      if (fixture.visibility === 'public') {
        const leakedRequestKeys = findForbiddenKeysDeep(fixture.request, 'request')
        const leakedResponseKeys = findForbiddenKeysDeep(
          fixture.expectedOutcome.sampleResponse,
          'expectedOutcome.sampleResponse',
        )
        for (const leakedKey of [...leakedRequestKeys, ...leakedResponseKeys]) {
          addDiagnostic({
            id: `FIX-LEAK-${fixture.id}-${leakedKey}`,
            tier: 'ERROR',
            code: 'PUBLIC_VISIBILITY_PRIVACY_LEAK',
            scope: 'FIXTURES',
            elementId: fixture.id,
            path: leakedKey,
            messageZh: `公开演练样例「${fixture.id}」的载荷字段「${leakedKey}」涉嫌泄露 Case Truth 或隐藏事实。`,
            messageEn: `Public ActionFixture "${fixture.id}" exposes forbidden private key "${leakedKey}".`,
          })
        }
      }

      const operation = operationById.get(fixture.operationId)
      if (!operation) {
        addDiagnostic({
          id: `FIX-UNKNOWN-OP-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_UNKNOWN_OPERATION_ID',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `演练样例「${fixture.id}」引用了不在 hisOperationCatalog 中的操作「${fixture.operationId}」。`,
          messageEn: `ActionFixture "${fixture.id}" references unknown operationId "${fixture.operationId}".`,
        })
        continue
      }

      // Validate fixture input against the REAL hisOperationCatalog Zod input schema
      const parsedInput = operation.input.safeParse(fixture.request.input)
      if (!parsedInput.success) {
        const issueText = parsedInput.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')
        addDiagnostic({
          id: `FIX-INVALID-INPUT-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_INVALID_OPERATION_INPUT',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `演练样例「${fixture.id}」的请求 input 不满足操作「${fixture.operationId}」的真实 Zod Schema：${issueText}`,
          messageEn: `ActionFixture "${fixture.id}" input violates "${fixture.operationId}" Zod schema: ${issueText}`,
        })
      }

      // Verify actor role against real operation roles
      const roleAllowed = (operation.roles as readonly string[]).includes(
        fixture.actorContext.roleCode,
      )
      if (fixture.scenarioKind === 'authorization-rejection') {
        const isResponsibilityRejection = fixture.actorContext.responsibilityMatch === false
        if (roleAllowed && !isResponsibilityRejection) {
          addDiagnostic({
            id: `FIX-AUTH-MISMATCH-${fixture.id}`,
            tier: 'ERROR',
            code: 'FIXTURE_ROLE_CONTRACT_MISMATCH',
            scope: 'FIXTURES',
            elementId: fixture.id,
            messageZh: `越权拒绝样例「${fixture.id}」使用的岗位「${fixture.actorContext.roleCode}」在真实合同中具备权限且未声明 responsibilityMatch=false。`,
            messageEn: `Authorization-rejection fixture "${fixture.id}" uses allowed role "${fixture.actorContext.roleCode}" without responsibilityMatch=false.`,
          })
        }
      } else if (!roleAllowed) {
        addDiagnostic({
          id: `FIX-ROLE-MISMATCH-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_ROLE_CONTRACT_MISMATCH',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `演练样例「${fixture.id}」的岗位「${fixture.actorContext.roleCode}」不在真实操作「${fixture.operationId}」的允许岗位 [${operation.roles.join(', ')}] 中。`,
          messageEn: `Fixture "${fixture.id}" role "${fixture.actorContext.roleCode}" is not in "${fixture.operationId}" allowed roles [${operation.roles.join(', ')}].`,
        })
      }

      // Verify expectedOutcome aligns with scenarioKind
      if (
        (fixture.scenarioKind === 'gate-rejection' ||
          fixture.scenarioKind === 'authorization-rejection' ||
          fixture.scenarioKind === 'concurrency-conflict') &&
        (fixture.expectedOutcome.httpStatus < 400 || !fixture.expectedOutcome.errorCode)
      ) {
        addDiagnostic({
          id: `FIX-OUTCOME-ERR-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_OUTCOME_MISMATCH',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `拒绝/冲突样例「${fixture.id}」必须声明 >=400 HTTP 状态码及稳定 errorCode。`,
          messageEn: `Rejection/conflict fixture "${fixture.id}" must specify httpStatus >= 400 and errorCode.`,
        })
      }
      if (fixture.scenarioKind === 'happy-path' && fixture.expectedOutcome.httpStatus >= 400) {
        addDiagnostic({
          id: `FIX-OUTCOME-OK-${fixture.id}`,
          tier: 'ERROR',
          code: 'FIXTURE_OUTCOME_MISMATCH',
          scope: 'FIXTURES',
          elementId: fixture.id,
          messageZh: `正常路径样例「${fixture.id}」的 httpStatus 必须为成功状态码（<400）。`,
          messageEn: `Happy-path fixture "${fixture.id}" must specify httpStatus < 400.`,
        })
      }
    }
  }

  const errorCount = diagnostics.filter((d) => d.tier === 'ERROR').length
  const warningCount = diagnostics.filter((d) => d.tier === 'STAGE_WARNING').length

  return {
    valid: errorCount === 0,
    errorCount,
    warningCount,
    diagnostics,
    presentModels,
    missingModels,
    summary: {
      aggregates: suite.M1?.aggregates.length ?? 0,
      behaviors: suite.M2?.behaviors.length ?? 0,
      rules: suite.M3?.rules.length ?? 0,
      events: suite.ME?.events.length ?? 0,
      automations: suite.M4?.event_scenarios.length ?? 0,
      actors: suite.M5?.actors.length ?? 0,
      roles: suite.M5?.roles.length ?? 0,
      permissions: suite.M5?.permissions.length ?? 0,
      flows: suite.M6?.flows.length ?? 0,
      queryReports: suite.M7?.query_reports.length ?? 0,
      screens: suite.MU?.screens.length ?? 0,
      mappings: suite.MM?.mappings.length ?? 0,
      interfaces: suite.MI?.interfaces.length ?? 0,
      boundObjects: bindings?.objects.length ?? 0,
      boundOperations: bindings?.operations.length ?? 0,
      fixtures: actionFixtures?.fixtures.length ?? 0,
    },
  }
}
