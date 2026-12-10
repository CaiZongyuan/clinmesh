export function hasPositiveStDeviationText(text: string): boolean {
  return positiveStText(text, /ST\s*段?\s*(?:抬高|压低|下移|上抬|偏移|移位)|ST[- ]?(?:segment\s*)?(?:elevation|depression|deviation)/gi, false)
}

export function hasPositiveStElevationText(text: string): boolean {
  return positiveStText(text, /ST\s*段?\s*(?:抬高|上抬|弓背向上)|ST[- ]?(?:segment\s*)?elevation/gi, true)
}

function positiveStText(text: string, pattern: RegExp, elevation: boolean): boolean {
  for (const clause of text.split(/[，。；,;！!\r\n]+/)) {
    const trimmed = clause.trim()
    if (!trimmed) continue
    for (const match of trimmed.matchAll(pattern)) {
      const prefix = trimmed.slice(0, match.index ?? 0)
      if (elevation && /(?:非|non[- ]?)\s*$/i.test(prefix)) continue
      const lastNegative = [...prefix.matchAll(/(?:无|未见|否认|排除|\bno\b|\bwithout\b)/gi)].at(-1)
      if (lastNegative !== undefined && !/(?:但|而|可见|伴|提示|呈|\bbut\b|\bwith\b)/i.test(prefix.slice(lastNegative.index ?? 0))) continue
      return true
    }
  }
  return false
}

export function isExplicitNormalStLead(value: unknown, interpretation?: string): boolean {
  if (typeof value !== 'string') return false
  if (['abnormal', 'high', 'low', 'critical'].includes(interpretation ?? '')) return false
  const trimmed = value.trim()
  if (!trimmed || hasPositiveStDeviationText(trimmed)) return false
  return /^(?:未见明显异常|正常|大致正常|(?:未见|无|否认)(?:明显)?\s*ST(?:[- ]?T|\s*段)?(?:\s*(?:改变|异常|抬高|压低|下移|上抬|偏移|移位|或|及|、|ST(?:\s*段)?))+)$/i.test(trimmed)
}
