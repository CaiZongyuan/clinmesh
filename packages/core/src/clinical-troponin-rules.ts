interface TroponinObservationInput {
  valueBoolean?: boolean | undefined
  interpretation?: readonly { text?: string | undefined; coding?: readonly { code?: string | undefined }[] | undefined }[] | undefined
  valueQuantity?: { value?: number | undefined } | undefined
  referenceRange?: readonly { high?: { value?: number | undefined } | undefined }[] | undefined
}

export function evaluateTroponinElevation(obs: TroponinObservationInput): boolean | undefined {
  if (obs.valueBoolean !== undefined) return obs.valueBoolean
  const codes = (obs.interpretation ?? []).flatMap(item => [item.text, ...(item.coding ?? []).map(c => c.code)])
    .filter((code): code is string => Boolean(code)).map(code => code.trim().toUpperCase())
  if (codes.some(code => ['H', 'HH', 'HU', 'A', 'AA', 'POS', 'POSITIVE', 'HIGH', 'CRITICAL', 'ABNORMAL'].includes(code))) return true
  if (codes.some(code => ['N', 'NORMAL', 'NEG', 'NEGATIVE', 'L', 'LL', 'LOW'].includes(code))) return false
  const value = obs.valueQuantity?.value
  const high = obs.referenceRange?.[0]?.high?.value
  return value !== undefined && high !== undefined ? value > high : undefined
}
