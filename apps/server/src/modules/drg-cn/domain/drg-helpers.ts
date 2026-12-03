import type { DrgGroupingResult } from '@clinmesh/contracts/drg'
import type { InpatientDrgSimulation } from '@clinmesh/contracts/inpatient-drg-simulation'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import { z } from 'zod'

export const DRG_CLINICAL_CODING_NOTE = '病案首页为临床版编码（nhc-icd10-clinical@2022.r4），分组规则字典为医保版口径；'
  + '两套码同码直通，未同码的诊断/操作如实报告为无法入组，不做名称模糊映射。'

export const DRG_PROJECTED_NOTE = 'projected 为「若计划手术按当前计划实施」的推演分组，不构成临床事实或正式病组；'
  + '草稿与预留只参与计价对照，不改变分组。'

export const DRG_GROUPING_ISSUE_KINDS: ReadonlySet<string> = new Set([
  'grouping-incomplete',
  'primary-procedure-difference',
  'grouping-difference',
])

const calendarDateSchema = z.iso.date()

export interface DrgPaymentParameterSet {
  readonly parameterSetId: string
  readonly version: string
  readonly baseRateFen: number
  readonly weightsBp: Readonly<Record<string, number>>
  readonly note: string
}

export interface DrgPaymentParameterSets {
  readonly defaultParameters: DrgPaymentParameterSet
  readonly pciParameters: DrgPaymentParameterSet
  readonly angiographyParameters: DrgPaymentParameterSet
}

/** 年龄：以医院当地（Asia/Shanghai）日期计算整岁和日龄；非法、缺失或晚于参考日期时返回 ageYears: -1。 */
export function ageAtForDrg(birthDate: string, at: string | undefined): { ageYears: number; ageDays: number | null } {
  if (!calendarDateSchema.safeParse(birthDate).success) return { ageYears: -1, ageDays: null }
  let referenceDate: string
  if (at !== undefined && calendarDateSchema.safeParse(at).success) {
    referenceDate = at
  } else {
    const referenceTime = at === undefined ? new Date() : new Date(at)
    if (Number.isNaN(referenceTime.getTime())) return { ageYears: -1, ageDays: null }
    referenceDate = shanghaiBusinessDate(referenceTime.toISOString())
  }
  const birth = new Date(birthDate)
  const reference = new Date(referenceDate)
  if (birth > reference) return { ageYears: -1, ageDays: null }
  const days = Math.max(0, Math.floor((reference.getTime() - birth.getTime()) / 86_400_000))
  let years = reference.getUTCFullYear() - birth.getUTCFullYear()
  if (
    reference.getUTCMonth() < birth.getUTCMonth()
    || (reference.getUTCMonth() === birth.getUTCMonth() && reference.getUTCDate() < birth.getUTCDate())
  ) {
    years -= 1
  }
  return { ageYears: Math.min(150, Math.max(0, years)), ageDays: years === 0 ? days : null }
}

export function genderOf(rawGender: string | undefined): 'male' | 'female' | 'unknown' {
  return rawGender === 'male' ? 'male' : rawGender === 'female' ? 'female' : 'unknown'
}

/** 首页快照与在院 live 诊断共用的分组入口映射：primary→main，其余→secondary。 */
export function groupingDiagnoses(entries: ReadonlyArray<{ coding: { code: string }; role: string }>) {
  return entries.map((entry) => ({
    code: entry.coding.code,
    role: entry.role === 'primary' ? ('main' as const) : ('secondary' as const),
  }))
}

/** 离院时点口径的人口与住院属性：年龄、出院方式与住院天数（缺时点记 0 天）。 */
export function stayDemographics(
  birthDate: string,
  admittedAt: string | undefined,
  departedAt: string | undefined,
  dischargeMode: string,
) {
  return {
    ...ageAtForDrg(birthDate, departedAt ?? admittedAt),
    birthWeightGrams: null,
    dischargeMode,
    inpatientDays: admittedAt === undefined || departedAt === undefined
      ? 0
      : Math.min(3650, Math.max(0, Math.floor((new Date(departedAt).getTime() - new Date(admittedAt).getTime()) / 86_400_000))),
  }
}

export function computeDrgPaymentReference(
  result: DrgGroupingResult,
  sets: DrgPaymentParameterSets,
): InpatientDrgSimulation['paymentReference'] {
  const code = result.status === 'grouped' ? result.drgCode : null
  const parameters = code === 'FM39'
    ? sets.pciParameters
    : code === 'FM59'
      ? sets.angiographyParameters
      : sets.defaultParameters
  const weights: Readonly<Record<string, number>> = parameters.weightsBp
  const weight = code === null ? undefined : weights[code]
  return code === null || weight === undefined
    ? null
    : {
        parameterSetId: parameters.parameterSetId,
        parameterVersion: parameters.version,
        drgCode: code,
        referenceFen: Math.round(parameters.baseRateFen * weight / 10_000),
        note: parameters.note,
      }
}

export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entryValue]) => [key, canonicalizeJsonValue(entryValue)]),
    )
  }
  return value
}
