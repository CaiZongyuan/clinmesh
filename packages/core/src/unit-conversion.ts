import { resolveCanonicalItemCode } from './clinical-fact-ledger.ts'

const UNIT_TOKEN_ALIASES: ReadonlyMap<string, string> = new Map([
  ['mg/dl', 'mg/dL'],
  ['mg/l', 'mg/L'],
  ['umol/l', 'umol/L'],
  ['mmol/l', 'mmol/L'],
  ['pmol/l', 'pmol/L'],
  ['meq/l', 'mEq/L'],
  ['g/dl', 'g/dL'],
  ['g/l', 'g/L'],
  ['ng/l', 'ng/L'],
  ['pg/ml', 'ng/L'],
  ['ng/ml', 'ng/mL'],
  ['ug/l', 'ng/mL'],
  ['ug/ml', 'ug/mL'],
  ['iu/l', 'U/L'],
  ['u/l', 'U/L'],
  ['miu/ml', 'mIU/mL'],
  ['miu/l', 'mIU/L'],
  ['uiu/ml', 'mIU/L'],
  ['l/l', 'L/L'],
  ['10*9/l', '10*9/L'],
  ['10^9/l', '10*9/L'],
  ['x10^9/l', '10*9/L'],
  ['k/ul', '10*9/L'],
  ['10*12/l', '10*12/L'],
  ['10^12/l', '10*12/L'],
  ['mm[hg]', 'mmHg'],
  ['mmhg', 'mmHg'],
  ['cel', 'Cel'],
  ['°c', 'Cel'],
  ['c', 'Cel'],
  ['/min', '/min'],
  ['beats/min', '/min'],
  ['bpm', '/min'],
  ['breaths/min', '/min'],
  ['次/分', '/min'],
  ['%', '%'],
  ['kg', 'kg'],
  ['g', 'g'],
  ['mg', 'mg'],
  ['cm', 'cm'],
  ['m', 'm'],
])

interface UnitConversionRule {
  readonly fromUnit: string
  readonly toUnit: string
  readonly factor: number
}

const UNIVERSAL_UCUM_BASE_RULES: readonly UnitConversionRule[] = [
  { fromUnit: 'g/dL', toUnit: 'g/L', factor: 10 },
  { fromUnit: 'ng/mL', toUnit: 'ng/L', factor: 1000 },
  { fromUnit: 'mg/L', toUnit: 'ng/mL', factor: 1000 },
  { fromUnit: 'mg/L', toUnit: 'ug/mL', factor: 1 },
  { fromUnit: 'ug/mL', toUnit: 'ng/mL', factor: 1000 },
  { fromUnit: 'mg/dL', toUnit: 'mg/L', factor: 10 },
  { fromUnit: 'mIU/mL', toUnit: 'mIU/L', factor: 1000 },
  { fromUnit: 'mmol/L', toUnit: 'umol/L', factor: 1000 },
  { fromUnit: '%', toUnit: 'L/L', factor: 0.01 },
  { fromUnit: 'g', toUnit: 'kg', factor: 0.001 },
  { fromUnit: 'mg', toUnit: 'g', factor: 0.001 },
  { fromUnit: 'cm', toUnit: 'm', factor: 0.01 },
]

function buildBidirectionalConversionMap(
  rules: readonly UnitConversionRule[],
): ReadonlyMap<string, number> {
  const map = new Map<string, number>()
  for (const rule of rules) {
    map.set(`${rule.fromUnit}::${rule.toUnit}`, rule.factor)
    map.set(`${rule.toUnit}::${rule.fromUnit}`, 1 / rule.factor)
  }
  return map
}

const UNIVERSAL_UCUM_CONVERSION_MAP = buildBidirectionalConversionMap(UNIVERSAL_UCUM_BASE_RULES)

interface AnalyteConversionEntry {
  readonly canonicalCodes: readonly string[]
  readonly rules: readonly UnitConversionRule[]
}

const ANALYTE_UCUM_CONVERSION_ENTRIES: readonly AnalyteConversionEntry[] = [
  {
    canonicalCodes: ['2160-0'],
    rules: [{ fromUnit: 'mg/dL', toUnit: 'umol/L', factor: 88.4 }],
  },
  {
    canonicalCodes: ['2093-3', '13457-7', '2085-9'],
    rules: [{ fromUnit: 'mmol/L', toUnit: 'mg/dL', factor: 38.67 }],
  },
  {
    canonicalCodes: ['2571-8'],
    rules: [{ fromUnit: 'mmol/L', toUnit: 'mg/dL', factor: 88.57 }],
  },
  {
    canonicalCodes: ['2345-7', '14749-6'],
    rules: [{ fromUnit: 'mmol/L', toUnit: 'mg/dL', factor: 18.016 }],
  },
  {
    canonicalCodes: ['2823-3', '2951-2', '2075-0'],
    rules: [{ fromUnit: 'mmol/L', toUnit: 'mEq/L', factor: 1 }],
  },
  {
    canonicalCodes: ['3094-0', '22664-7', '1700204A'],
    rules: [{ fromUnit: 'mmol/L', toUnit: 'mg/dL', factor: 2.801 }],
  },
  {
    canonicalCodes: ['3084-1', '14933-6'],
    rules: [{ fromUnit: 'mg/dL', toUnit: 'umol/L', factor: 59.48 }],
  },
  {
    canonicalCodes: ['17861-6', '2000-8', '1400705A'],
    rules: [{ fromUnit: 'mmol/L', toUnit: 'mg/dL', factor: 4.008 }],
  },
]

const ANALYTE_UCUM_CONVERSION_BY_CODE: ReadonlyMap<string, ReadonlyMap<string, number>> = (() => {
  const byCode = new Map<string, ReadonlyMap<string, number>>()
  for (const entry of ANALYTE_UCUM_CONVERSION_ENTRIES) {
    const map = buildBidirectionalConversionMap(entry.rules)
    for (const code of entry.canonicalCodes) {
      byCode.set(code, map)
    }
  }
  return byCode
})()

export function normalizeUnitToken(rawUnit: string): string {
  const trimmed = rawUnit.trim().replaceAll('µ', 'u').replaceAll('μ', 'u')
  return UNIT_TOKEN_ALIASES.get(trimmed.toLowerCase()) ?? trimmed
}

export function convertNumericUnit(
  value: number,
  fromUnit: string | null,
  toUnit: string | null,
  canonicalCodeOrCandidates: string | readonly string[] | null,
): number | null {
  if (fromUnit === null || toUnit === null) {
    return fromUnit === toUnit ? value : null
  }
  const normFrom = normalizeUnitToken(fromUnit)
  const normTo = normalizeUnitToken(toUnit)
  if (normFrom === normTo) return value

  const pairKey = `${normFrom}::${normTo}`
  const universalFactor = UNIVERSAL_UCUM_CONVERSION_MAP.get(pairKey)
  if (universalFactor !== undefined) {
    return value * universalFactor
  }

  const candidateCodes = canonicalCodeOrCandidates === null
    ? []
    : typeof canonicalCodeOrCandidates === 'string'
      ? [canonicalCodeOrCandidates, resolveCanonicalItemCode(canonicalCodeOrCandidates)]
      : canonicalCodeOrCandidates.flatMap(code => [code, resolveCanonicalItemCode(code)])

  for (const code of candidateCodes) {
    const factor = ANALYTE_UCUM_CONVERSION_BY_CODE.get(code)?.get(pairKey)
    if (factor !== undefined) {
      return value * factor
    }
  }
  return null
}
