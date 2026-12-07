import { isIP } from 'node:net'
import { decodeXmlEntities } from '../rss-parser.ts'

export function stripXmlTags(input: string): string {
  return decodeXmlEntities(input.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractTagText(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i')
  const match = re.exec(xml)
  if (!match?.[1]) return null
  const text = stripXmlTags(match[1])
  return text.length > 0 ? text : null
}

export function extractAllTagBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tagName}>`, 'gi')
  const blocks: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[0]) blocks.push(match[0])
  }
  return blocks
}

export function isPrivateOrUnsafeHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true
  }
  const ipKind = isIP(lower)
  if (ipKind === 4) {
    const parts = lower.split('.').map(n => Number.parseInt(n, 10))
    const [a, b] = parts
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true
  }
  if (ipKind === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
      return true
    }
  }
  return false
}

export function assertSafeExternalUrl(rawUrl: string, allowLoopback = false): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials in URLs are not allowed.')
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
  if (parsed.protocol !== 'https:' && !(allowLoopback && parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`Unsupported or insecure protocol "${parsed.protocol}" for external fetch.`)
  }
  if (!isLoopback && isPrivateOrUnsafeHost(parsed.hostname)) {
    throw new Error(`Blocked private/internal host "${parsed.hostname}".`)
  }
  return parsed
}

/**
 * Strips potentially identifying patient patterns before sending any clinical question
 * to an external public medical API.
 */
export function sanitizeExternalClinicalQuery(raw: string): string {
  return raw
    .replace(/\b\d{17}[\dXx]\b/g, '') // 18-digit resident ID
    .replace(/\b1[3-9]\d{9}\b/g, '') // mobile number
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '') // email address
    .replace(/\b(?:MZ|ZY|IP|OP|ENC|PAT|MRN|ADM|CASE)[-_]?\d{4,}[-_]?\d*\b/gi, '') // hospital encounter/patient IDs
    .replace(/\s+/g, ' ')
    .trim()
}
