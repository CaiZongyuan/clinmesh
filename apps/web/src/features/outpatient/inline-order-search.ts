const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['a', '阿'],
  ['b', '八'],
  ['c', '嚓'],
  ['d', '哒'],
  ['e', '婀'],
  ['f', '发'],
  ['g', '旮'],
  ['h', '哈'],
  ['j', '丌'],
  ['k', '咔'],
  ['l', '垃'],
  ['m', '妈'],
  ['n', '拿'],
  ['o', '哦'],
  ['p', '趴'],
  ['q', '七'],
  ['r', '然'],
  ['s', '仨'],
  ['t', '他'],
  ['w', '哇'],
  ['x', '夕'],
  ['y', '丫'],
  ['z', '匝'],
]

const HAN_CHAR_RE = /[\u4e00-\u9fff]/
const pinyinInitialCache = new Map<string, string>()

let zhCollator: Intl.Collator | null | undefined

function getZhPinyinCollator(): Intl.Collator | null {
  if (zhCollator !== undefined) return zhCollator
  try {
    const collator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' })
    // Verify the runtime actually supports Chinese pinyin collation (芭 should sort after 啊 and before 擦).
    if (collator.compare('阿', '八') < 0 && collator.compare('八', '嚓') < 0) {
      zhCollator = collator
    } else {
      zhCollator = null
    }
  } catch {
    zhCollator = null
  }
  return zhCollator
}

/**
 * Resolve the ASCII pinyin initial (`a`–`z`) of a single Han character using the
 * runtime's built-in `zh-CN-u-co-pinyin` collator (zero external dictionary).
 */
function hanCharInitial(char: string): string {
  const cached = pinyinInitialCache.get(char)
  if (cached !== undefined) return cached
  const collator = getZhPinyinCollator()
  if (collator === null) {
    pinyinInitialCache.set(char, '')
    return ''
  }
  let initial = ''
  for (let index = PINYIN_BOUNDARIES.length - 1; index >= 0; index -= 1) {
    const [letter, boundaryChar] = PINYIN_BOUNDARIES[index]!
    if (collator.compare(char, boundaryChar) >= 0) {
      initial = letter
      break
    }
  }
  pinyinInitialCache.set(char, initial)
  return initial
}

/**
 * Extract contiguous ASCII/digit runs and pinyin initials for Han characters so
 * doctors can type abbreviations like `xjt`, `gxb`, `xcg`, `aspl`, or `ctnt`.
 */
export function extractPinyinInitials(text: string): string {
  let out = ''
  for (const char of text) {
    if (HAN_CHAR_RE.test(char)) {
      out += hanCharInitial(char)
    } else if (/[a-zA-Z0-9]/.test(char)) {
      out += char.toLowerCase()
    }
  }
  return out
}

/**
 * Multi-token case-insensitive match across visible labels, codes, and computed
 * Chinese pinyin initials. All whitespace-separated terms must match.
 */
export function matchesInlineCatalogQuery(
  query: string,
  fields: readonly (string | undefined | null)[],
): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const rawParts = fields.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  if (rawParts.length === 0) return false
  const haystack = rawParts.join(' ').toLocaleLowerCase()
  let initialsCache: string | undefined
  return terms.every((term) => {
    if (haystack.includes(term)) return true
    if (!/^[a-z0-9]+$/.test(term)) return false
    if (initialsCache === undefined) {
      initialsCache = rawParts.map(extractPinyinInitials).join(' ')
    }
    return initialsCache.includes(term)
  })
}
