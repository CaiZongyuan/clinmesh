import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  operatorParamValueSchema,
  type DiseasePackOperatorDeclaration,
  type OperatorParamValue,
  type PlatformOperatorSubject,
  type ScorableFact,
} from '@clinmesh/contracts/disease-pack-operators'
import { parseIsoTimestampMs } from '@clinmesh/core/as-of-cutoff'
import { ageAt } from '../../../kernel/patient-age.ts'
import { DiseasePackRuntimeError } from './errors.ts'

/** 墙钟兜底超时连续达到该次数时，在该包版本上禁用算子并标记包降级。 */
export const CONSECUTIVE_WALL_CLOCK_TIMEOUT_DISABLE_THRESHOLD = 3 as const

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function effectiveTimestampRank(effectiveAt: string | null): number | null {
  if (effectiveAt === null) return null
  return parseIsoTimestampMs(effectiveAt)
}

/**
 * 过滤并确定性截取算子可评分事实：
 * - 存在态采用白名单，仅保留 `present` 与 `absent`（`not-asked` 与 `unknown` 自动排除）；
 * - 仅保留 `eligibleForScoringAndRedLine === true`（未采信外院资料、过期与冲突事实自动排除）；
 * - 记录状态排除 `entered-in-error`（保持 `final`、`amended` 及后续 W4-2 `corrected` 可评分）；
 * - 仅保留属于算子声明 `inputCategories` 的事实；
 * - 超出 `maxInputFacts` 时按生效时间从新到旧（缺生效时间的排在后）、再按 `factId` 字典序确定性截取。
 */
export function selectScorableFactsForOperator(
  facts: readonly ClinicalFact[],
  declaration: Pick<DiseasePackOperatorDeclaration, 'inputCategories' | 'maxInputFacts'>,
): ScorableFact[] {
  const allowedCategories = new Set(declaration.inputCategories)
  const scorable: ScorableFact[] = []

  for (const fact of facts) {
    if (!allowedCategories.has(fact.category)) continue
    if (fact.presence !== 'present' && fact.presence !== 'absent') continue
    if (fact.eligibleForScoringAndRedLine !== true) continue
    if (fact.recordStatus === 'entered-in-error') continue

    scorable.push({
      ...(fact.abnormal === undefined ? {} : { abnormal: fact.abnormal }),
      ...(fact.medicationExposure === undefined ? {} : { medicationExposure: fact.medicationExposure }),
      ...(fact.sourceStatus === undefined ? {} : { sourceStatus: fact.sourceStatus }),
      ...(fact.sourceContext === undefined ? {} : { sourceContext: fact.sourceContext }),
      category: fact.category,
      effectiveAt: fact.effectiveAt,
      eligibleForScoringAndRedLine: true,
      factId: fact.factId,
      ingestedAt: fact.ingestedAt,
      institutionScope: fact.institutionScope,
      itemCode: fact.itemCode,
      presence: fact.presence,
      recordStatus: fact.recordStatus,
      reportedAt: fact.reportedAt,
      specimenOrSite: fact.specimenOrSite,
      value: fact.value,
    })
  }

  scorable.sort((left, right) => {
    const leftTime = effectiveTimestampRank(left.effectiveAt)
    const rightTime = effectiveTimestampRank(right.effectiveAt)
    if (leftTime !== rightTime) {
      if (leftTime === null) return 1
      if (rightTime === null) return -1
      return rightTime - leftTime
    }
    return compareCodeUnits(left.factId, right.factId)
  })

  return scorable.slice(0, declaration.maxInputFacts)
}

/**
 * 合并算子声明默认值与调用参数，并按声明逐项严格校验类型与范围：
 * - 未声明的参数键一律拒绝；
 * - `safety-threshold` 须为有限数值且落在 `[minValue, maxValue]` 内；
 * - `localization` 须严格匹配声明的 `valueType`。
 */
export function resolveOperatorParams(
  declaration: Pick<DiseasePackOperatorDeclaration, 'id' | 'params' | 'version'>,
  rawCallParams?: Readonly<Record<string, unknown>>,
): Record<string, OperatorParamValue> {
  const declaredByKey = new Map(declaration.params.map(param => [param.key, param]))
  const merged = new Map<string, OperatorParamValue>()

  for (const param of declaration.params) {
    merged.set(param.key, param.defaultValue)
  }

  if (rawCallParams !== undefined) {
    if (rawCallParams === null || typeof rawCallParams !== 'object' || Array.isArray(rawCallParams)) {
      throw new DiseasePackRuntimeError(
        'OPERATOR_PARAM_INVALID',
        `算子 ${declaration.id}@${declaration.version} 调用参数必须为键值对象`,
        400,
      )
    }

    for (const [key, rawValue] of Object.entries(rawCallParams)) {
      const param = declaredByKey.get(key)
      if (param === undefined) {
        throw new DiseasePackRuntimeError(
          'OPERATOR_PARAM_INVALID',
          `算子 ${declaration.id}@${declaration.version} 不接受未声明的参数键 '${key}'`,
          400,
        )
      }

      if (param.role === 'safety-threshold') {
        if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
          throw new DiseasePackRuntimeError(
            'OPERATOR_PARAM_INVALID',
            `安全阈值参数 '${key}' 必须为有限数值`,
            400,
          )
        }
        if (param.minValue !== undefined && rawValue < param.minValue) {
          throw new DiseasePackRuntimeError(
            'OPERATOR_PARAM_INVALID',
            `安全阈值参数 '${key}' 取值 ${rawValue} 低于声明下限 ${param.minValue}`,
            400,
          )
        }
        if (param.maxValue !== undefined && rawValue > param.maxValue) {
          throw new DiseasePackRuntimeError(
            'OPERATOR_PARAM_INVALID',
            `安全阈值参数 '${key}' 取值 ${rawValue} 超过声明上限 ${param.maxValue}`,
            400,
          )
        }
        merged.set(key, rawValue)
        continue
      }

      if (typeof rawValue !== param.valueType) {
        throw new DiseasePackRuntimeError(
          'OPERATOR_PARAM_INVALID',
          `本地化参数 '${key}' 类型必须为 ${param.valueType}`,
          400,
        )
      }
      const parsed = operatorParamValueSchema.safeParse(rawValue)
      if (!parsed.success) {
        throw new DiseasePackRuntimeError(
          'OPERATOR_PARAM_INVALID',
          `本地化参数 '${key}' 取值非法`,
          400,
        )
      }
      merged.set(key, parsed.data)
    }
  }

  const ordered: Record<string, OperatorParamValue> = {}
  for (const key of [...merged.keys()].sort(compareCodeUnits)) {
    ordered[key] = merged.get(key)!
  }
  return ordered
}

/**
 * 从患者 FHIR `Patient` 资源派生算子输入主体信息：
 * 仅暴露判断时点整岁年龄（`ageYears`）与性别（`male | female | unknown`），严禁透出任何其他身份字段。
 */
export function deriveOperatorSubject(
  patientResource: Readonly<Record<string, unknown>> | null | undefined,
  asOf: string,
): PlatformOperatorSubject | undefined {
  if (patientResource === null || patientResource === undefined) {
    return undefined
  }
  const rawGender = typeof patientResource['gender'] === 'string' ? patientResource['gender'] : undefined
  const sex = rawGender === 'male' ? 'male' : rawGender === 'female' ? 'female' : 'unknown'
  const rawBirthDate = typeof patientResource['birthDate'] === 'string' ? patientResource['birthDate'] : undefined
  let ageYears: number | null = null
  if (rawBirthDate !== undefined) {
    const computed = ageAt(rawBirthDate, asOf)
    ageYears = computed.ageYears >= 0 ? computed.ageYears : null
  }
  return { ageYears, sex }
}
