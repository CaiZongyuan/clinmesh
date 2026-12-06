import { createHash } from 'node:crypto'
import { lookup as dnsLookupPromises } from 'node:dns/promises'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import http, { type IncomingMessage, type RequestOptions as HttpRequestOptions } from 'node:http'
import https, { type RequestOptions as HttpsRequestOptions } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  clinMeshAssetManifestSchema,
  safeRelativePosixPathSchema,
  type AssetOrigin,
  type ClinMeshAssetManifest,
  type DataClassification,
} from '@clinmesh/contracts/data-foundation'
import {
  DEFAULT_POLICY_ENFORCEMENT_MODE,
  type PolicyEnforcementMode,
  type PolicyEvaluationResult,
} from '@clinmesh/contracts/data-policy'
import {
  dataSourceConfigSchema,
  dataSourceSyncRequestSchema,
  dataSourceSyncResultSchema,
  type DataSourceConfig,
  type DataSourceSyncRequest,
  type DataSourceSyncResult,
  type ParsedDataSourceSyncRequest,
} from '@clinmesh/contracts/data-sources'
import type { DataCatalogStore } from './catalog.ts'
import {
  evaluateDataPolicy,
  inferEffectiveDataNature,
  resolveEffectiveUsagePolicy,
} from './policy-evaluator.ts'
import type { HuggingFaceCredential, RemoteCredentialStore, S3Credential } from './secrets.ts'
import {
  computeSha256Hex,
  contentAddressedBlobKey,
  signAwsV4Request,
  type BlobStorePort,
} from './storage.ts'

export type DataSourceConnectorErrorCode =
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_CONFIG_INVALID'
  | 'SOURCE_PATH_ESCAPE'
  | 'SOURCE_SYMLINK_FORBIDDEN'
  | 'SOURCE_SQLITE_FORBIDDEN'
  | 'SOURCE_FILE_NOT_FOUND'
  | 'SOURCE_URL_BLOCKED'
  | 'SOURCE_DNS_BLOCKED'
  | 'SOURCE_REDIRECT_BLOCKED'
  | 'SOURCE_FETCH_FAILED'
  | 'SOURCE_MAX_SIZE_EXCEEDED'
  | 'SOURCE_SHA256_MISMATCH'
  | 'SOURCE_POLICY_DENIED'
  | 'SOURCE_CREDENTIALS_MISSING'

export class DataSourceConnectorError extends Error {
  readonly code: DataSourceConnectorErrorCode
  readonly policyResult?: PolicyEvaluationResult

  constructor(
    code: DataSourceConnectorErrorCode,
    message: string,
    options?: {
      readonly policyResult?: PolicyEvaluationResult
      readonly cause?: unknown
    },
  ) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DataSourceConnectorError'
    this.code = code
    if (options?.policyResult !== undefined) {
      this.policyResult = options.policyResult
    }
  }
}

export interface DnsResolvedAddress {
  readonly address: string
  readonly family?: number | undefined
}

export interface ValidatedDnsAddress {
  readonly address: string
  readonly family: 4 | 6
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsResolvedAddress[]>

async function defaultDnsLookup(hostname: string): Promise<readonly DnsResolvedAddress[]> {
  const results = await dnsLookupPromises(hostname, { all: true })
  return results.map(entry => ({ address: entry.address, family: entry.family }))
}

export interface DataSourceConnectorOptions {
  readonly blobStore: BlobStorePort
  readonly catalog: DataCatalogStore
  readonly allowedLocalRoots: readonly string[]
  readonly protectedPaths?: readonly string[]
  readonly credentialStore?: RemoteCredentialStore
  readonly fetchImpl?: typeof fetch
  readonly dnsLookup?: DnsLookupFn
  readonly timeoutMs?: number
  readonly defaultMaxBytes?: number
  readonly enforcementMode?: PolicyEnforcementMode
  readonly now?: () => Date
}

export interface ResolveContainedLocalFileOptions {
  readonly rootDir: string
  readonly relativePath?: string
  readonly allowedLocalRoots: readonly string[]
  readonly protectedPaths?: readonly string[]
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000
const DEFAULT_MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024

const SQLITE_FORBIDDEN_FILE_RE = /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$/i

const METADATA_HOSTNAMES = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'fd00:ec2::254',
])

const MEDIA_TYPES_BY_FORMAT: Readonly<Record<string, string>> = {
  parquet: 'application/vnd.apache.parquet',
  csv: 'text/csv',
  'csv.gz': 'application/gzip',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  ndjson: 'application/x-ndjson',
  jsonl: 'application/x-ndjson',
  gzip: 'application/gzip',
  binary: 'application/octet-stream',
}

const DNS_BUCKET_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{1,61}[a-z0-9])?$/

function normalizePathForCompare(pathValue: string): string {
  return process.platform === 'win32' ? pathValue.toLowerCase() : pathValue
}

function isRelativeContained(rel: string): boolean {
  return rel.length > 0 && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

function isEqualOrDescendant(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizePathForCompare(rootDir)
  const normCandidate = normalizePathForCompare(candidatePath)
  if (normRoot === normCandidate) return true
  return isRelativeContained(relative(normRoot, normCandidate))
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

function isForbiddenSqliteOrProtectedPath(
  realTarget: string,
  protectedPaths: readonly string[],
): boolean {
  const fileName = basename(realTarget)
  if (SQLITE_FORBIDDEN_FILE_RE.test(fileName)) {
    return true
  }

  const normTarget = normalizePathForCompare(realTarget)
  for (const rawProtected of protectedPaths) {
    if (rawProtected.trim().length === 0 || rawProtected === ':memory:') continue
    const absProtected = resolve(rawProtected)
    const canonicalProtected = existsSync(absProtected) ? realpathSync(absProtected) : absProtected
    const normProtected = normalizePathForCompare(canonicalProtected)
    if (
      normTarget === normProtected
      || normTarget === `${normProtected}-wal`
      || normTarget === `${normProtected}-shm`
      || normTarget === `${normProtected}-journal`
    ) {
      return true
    }
  }
  return false
}

function walkSegmentsNoSymlinks(
  baseDir: string,
  segments: readonly string[],
  expectFinalFile: boolean,
  displayTarget: string,
): string {
  let cursor = baseDir
  for (let idx = 0; idx < segments.length; idx += 1) {
    const segment = segments[idx]
    if (segment === undefined || segment.length === 0 || segment === '.' || segment === '..') {
      throw new DataSourceConnectorError(
        'SOURCE_PATH_ESCAPE',
        `Illegal path segment in "${displayTarget}"`,
      )
    }
    cursor = resolve(cursor, segment)
    const isFinal = idx === segments.length - 1
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(cursor)
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        throw new DataSourceConnectorError(
          'SOURCE_FILE_NOT_FOUND',
          `Local source path "${displayTarget}" does not exist`,
          { cause: error },
        )
      }
      throw error
    }

    if (stat.isSymbolicLink()) {
      throw new DataSourceConnectorError(
        'SOURCE_SYMLINK_FORBIDDEN',
        `Local source path "${displayTarget}" traverses forbidden symlink or NTFS junction at "${segments.slice(0, idx + 1).join('/')}"`,
      )
    }

    if (!isFinal && !stat.isDirectory()) {
      throw new DataSourceConnectorError(
        'SOURCE_PATH_ESCAPE',
        `Local source path "${displayTarget}" contains non-directory intermediate segment "${segments.slice(0, idx + 1).join('/')}"`,
      )
    }

    if (isFinal && expectFinalFile && !stat.isFile()) {
      throw new DataSourceConnectorError(
        'SOURCE_CONFIG_INVALID',
        `Local source target "${displayTarget}" must be a regular non-symlink file`,
      )
    }
  }
  return cursor
}

/**
 * Strictly validates that a local file path resides inside one of `allowedLocalRoots`,
 * walking every segment with `lstatSync` to reject symlinks and NTFS junctions, confirming
 * `realpathSync` containment, and blocking Operational SQLite files (`.sqlite`, `-wal`, `-shm`).
 */
export function resolveContainedLocalFile(options: ResolveContainedLocalFileOptions): string {
  if (options.rootDir.includes('\0')) {
    throw new DataSourceConnectorError('SOURCE_PATH_ESCAPE', 'Local source rootDir contains NUL byte')
  }
  if (options.allowedLocalRoots.length === 0) {
    throw new DataSourceConnectorError(
      'SOURCE_PATH_ESCAPE',
      'No allowedLocalRoots configured for local file access',
    )
  }

  const normalizedRel = options.relativePath !== undefined
    ? safeRelativePosixPathSchema.parse(options.relativePath)
    : undefined

  const absRootDir = resolve(options.rootDir)
  let matchedAllowedReal: string | undefined
  let rootSegmentsFromAllowed: string[] = []

  for (const rawAllowed of options.allowedLocalRoots) {
    if (rawAllowed.trim().length === 0 || rawAllowed.includes('\0')) continue
    const absAllowed = resolve(rawAllowed)
    if (!existsSync(absAllowed)) continue
    let realAllowed: string
    try {
      realAllowed = realpathSync(absAllowed)
    } catch {
      continue
    }

    const relFromLogical = relative(absAllowed, absRootDir)
    const relFromReal = relative(realAllowed, absRootDir)
    const chosenRel =
      relFromLogical === '' || isRelativeContained(relFromLogical)
        ? relFromLogical
        : (relFromReal === '' || isRelativeContained(relFromReal) ? relFromReal : undefined)

    if (chosenRel !== undefined) {
      matchedAllowedReal = realAllowed
      rootSegmentsFromAllowed = chosenRel.length === 0 ? [] : chosenRel.split(sep).filter(part => part.length > 0)
      break
    }
  }

  if (matchedAllowedReal === undefined) {
    throw new DataSourceConnectorError(
      'SOURCE_PATH_ESCAPE',
      `Local source path "${options.rootDir}" escapes allowedLocalRoots`,
    )
  }

  const displayTarget = normalizedRel !== undefined
    ? `${options.rootDir}/${normalizedRel}`
    : options.rootDir

  // Walk from matchedAllowedReal to rootDir (verifying zero symlinks along rootDir itself).
  const rootCursor = rootSegmentsFromAllowed.length === 0
    ? matchedAllowedReal
    : walkSegmentsNoSymlinks(
        matchedAllowedReal,
        rootSegmentsFromAllowed,
        normalizedRel === undefined,
        displayTarget,
      )

  if (rootSegmentsFromAllowed.length === 0) {
    let rootStat: ReturnType<typeof lstatSync>
    try {
      rootStat = lstatSync(absRootDir)
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        throw new DataSourceConnectorError(
          'SOURCE_FILE_NOT_FOUND',
          `Local source root "${options.rootDir}" does not exist`,
          { cause: error },
        )
      }
      throw error
    }
    if (rootStat.isSymbolicLink()) {
      throw new DataSourceConnectorError(
        'SOURCE_SYMLINK_FORBIDDEN',
        `Local source root "${options.rootDir}" must not be a symlink or junction`,
      )
    }
    if (normalizedRel === undefined && !rootStat.isFile()) {
      throw new DataSourceConnectorError(
        'SOURCE_CONFIG_INVALID',
        `Local source "${options.rootDir}" is a directory; provide relativePath or defaultRelativePath`,
      )
    }
  }

  const realRoot = realpathSync(rootCursor)
  if (!isEqualOrDescendant(matchedAllowedReal, realRoot)) {
    throw new DataSourceConnectorError(
      'SOURCE_PATH_ESCAPE',
      `Local source root "${options.rootDir}" resolves outside allowedLocalRoots`,
    )
  }

  let targetPath = realRoot
  if (normalizedRel !== undefined) {
    if (!lstatSync(realRoot).isDirectory()) {
      throw new DataSourceConnectorError(
        'SOURCE_CONFIG_INVALID',
        `Local source root "${options.rootDir}" must be a directory when relativePath is specified`,
      )
    }
    const relSegments = normalizedRel.split('/')
    targetPath = walkSegmentsNoSymlinks(realRoot, relSegments, true, displayTarget)
  }

  const realTarget = realpathSync(targetPath)
  if (!isEqualOrDescendant(realRoot, realTarget) || !isEqualOrDescendant(matchedAllowedReal, realTarget)) {
    throw new DataSourceConnectorError(
      'SOURCE_PATH_ESCAPE',
      `Local source target "${displayTarget}" resolves outside allowedLocalRoots`,
    )
  }

  if (isForbiddenSqliteOrProtectedPath(realTarget, options.protectedPaths ?? [])) {
    throw new DataSourceConnectorError(
      'SOURCE_SQLITE_FORBIDDEN',
      `Refusing to ingest protected or Operational SQLite file "${basename(realTarget)}"`,
    )
  }

  return realTarget
}

// ── SSRF & DNS Guard ─────────────────────────────────────────────────────────

function stripBracketsAndTrailingDots(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
}

type ParsedIpAddress =
  | {
      readonly family: 4
      readonly octets: readonly [number, number, number, number]
      readonly canonical: string
    }
  | {
      readonly family: 6
      readonly hextets: readonly number[]
      readonly canonical: string
    }

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw)
  if (match === null) return null
  const parts = [match[1]!, match[2]!, match[3]!, match[4]!] as const
  for (const part of parts) {
    if (part.length > 1 && part.startsWith('0')) return null
  }
  const a = Number(parts[0])
  const b = Number(parts[1])
  const c = Number(parts[2])
  const d = Number(parts[3])
  if (
    !Number.isInteger(a) || a < 0 || a > 255
    || !Number.isInteger(b) || b < 0 || b > 255
    || !Number.isInteger(c) || c < 0 || c > 255
    || !Number.isInteger(d) || d < 0 || d > 255
  ) {
    return null
  }
  return [a, b, c, d]
}

function isPrivateOrReservedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets
  // 0.0.0.0/8 (unspecified / this network)
  if (a === 0) return true
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true
  // 100.64.0.0/10 (RFC 6598 CGNAT, includes 100.100.100.200)
  if (a === 100 && b >= 64 && b <= 127) return true
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true
  // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 169 && b === 254) return true
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true
  // 192.0.0.0/24 & 192.0.2.0/24 (IETF / TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true
  return false
}

function parseIpv6Hextets(raw: string): readonly number[] | null {
  if (raw.includes('%')) return null
  if (!raw.includes(':')) return null

  let working = raw
  let trailingHextets: number[] = []

  const lastColon = working.lastIndexOf(':')
  const tail = working.slice(lastColon + 1)
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail)
    if (octets === null) return null
    trailingHextets = [((octets[0] << 8) | octets[1]), ((octets[2] << 8) | octets[3])]
    working = working.slice(0, lastColon)
    if (working === ':') {
      working = '::'
    }
  }

  const doubleColonParts = working.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSegmentList = (segment: string): number[] | null => {
    if (segment.length === 0) return []
    const parts = segment.split(':')
    const nums: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
      nums.push(Number.parseInt(part, 16))
    }
    return nums
  }

  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0] ?? '')
    const right = parseSegmentList(doubleColonParts[1] ?? '')
    if (left === null || right === null) return null
    const rightCombined = [...right, ...trailingHextets]
    const missing = 8 - (left.length + rightCombined.length)
    if (missing < 1) return null
    return [...left, ...Array<number>(missing).fill(0), ...rightCombined]
  }

  const single = parseSegmentList(working)
  if (single === null) return null
  const all = [...single, ...trailingHextets]
  return all.length === 8 ? all : null
}

function isPrivateOrReservedIpv6(hextets: readonly number[]): boolean {
  const h0 = hextets[0] ?? 0
  const h1 = hextets[1] ?? 0
  const h2 = hextets[2] ?? 0
  const h3 = hextets[3] ?? 0
  const h4 = hextets[4] ?? 0
  const h5 = hextets[5] ?? 0
  const h6 = hextets[6] ?? 0
  const h7 = hextets[7] ?? 0

  // Unspecified ::/128
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 0) return true
  // Loopback ::1/128
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) return true
  // IPv4-mapped ::ffff:0:0/96 (both dotted ::ffff:a.b.c.d and WHATWG hex ::ffff:a9fe:a9fe / ::ffff:7f00:1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) return true
  // IPv4-translated ::ffff:0:0:0/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true
  // Deprecated IPv4-compatible ::/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) return true
  // Discard prefix 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
  // 6to4 2002::/16 (check embedded IPv4)
  if (h0 === 0x2002) {
    const embedded: readonly [number, number, number, number] = [
      (h1 >> 8) & 0xff,
      h1 & 0xff,
      (h2 >> 8) & 0xff,
      h2 & 0xff,
    ]
    return isPrivateOrReservedIpv4(embedded)
  }
  // Teredo 2001:0000::/32 & Documentation 2001:db8::/32
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true
  // Unique Local Addresses fc00::/7
  if ((h0 & 0xfe00) === 0xfc00) return true
  // Link-Local fe80::/10
  if ((h0 & 0xffc0) === 0xfe80) return true
  // Deprecated Site-Local fec0::/10
  if ((h0 & 0xffc0) === 0xfec0) return true
  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) return true
  return false
}

function parseStrictIpAddress(raw: string): ParsedIpAddress | null {
  if (raw.length === 0 || raw !== raw.trim()) return null
  if (raw.includes('%') || raw.includes('[') || raw.includes(']')) return null
  const lower = raw.toLowerCase()
  if (lower.includes(':')) {
    const hextets = parseIpv6Hextets(lower)
    if (hextets === null) return null
    const canonical = hextets.map(h => h.toString(16)).join(':')
    if (isIP(canonical) !== 6) return null
    return { family: 6, hextets, canonical }
  }
  const octets = parseIpv4Octets(lower)
  if (octets === null) return null
  const canonical = `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`
  if (isIP(canonical) !== 4) return null
  return { family: 4, octets, canonical }
}

export function isPrivateOrReservedIpAddress(ip: string): boolean {
  const cleaned = stripBracketsAndTrailingDots(ip)
  const parsed = parseStrictIpAddress(cleaned)
  // Fail closed: any unrecognized or unparseable IP string is treated as private/reserved.
  if (parsed === null) return true
  return parsed.family === 4
    ? isPrivateOrReservedIpv4(parsed.octets)
    : isPrivateOrReservedIpv6(parsed.hextets)
}

function isBlockedHostname(hostname: string): boolean {
  const cleaned = stripBracketsAndTrailingDots(hostname)
  if (cleaned.length === 0) return true
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return true
  if (cleaned.endsWith('.local') || cleaned.endsWith('.internal')) return true
  if (METADATA_HOSTNAMES.has(cleaned)) return true
  const parsedIp = parseStrictIpAddress(cleaned)
  if (parsedIp !== null) {
    return parsedIp.family === 4
      ? isPrivateOrReservedIpv4(parsedIp.octets)
      : isPrivateOrReservedIpv6(parsedIp.hextets)
  }
  if (cleaned.includes(':') || cleaned.includes('%')) return true
  return false
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  options: {
    readonly httpsOnly: boolean
    readonly dnsLookup: DnsLookupFn
  },
): Promise<{
  readonly url: URL
  readonly normalizedHostname: string
  readonly isLiteralIp: boolean
  readonly resolvedAddresses: readonly ValidatedDnsAddress[]
}> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch (error: unknown) {
    throw new DataSourceConnectorError('SOURCE_URL_BLOCKED', `Invalid remote URL "${rawUrl}"`, { cause: error })
  }

  if (options.httpsOnly) {
    if (parsed.protocol !== 'https:') {
      throw new DataSourceConnectorError(
        'SOURCE_URL_BLOCKED',
        `Remote URL must use https:// (received "${parsed.protocol}")`,
      )
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DataSourceConnectorError(
      'SOURCE_URL_BLOCKED',
      `Remote URL protocol "${parsed.protocol}" is forbidden (only http/https permitted)`,
    )
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new DataSourceConnectorError(
      'SOURCE_URL_BLOCKED',
      'Remote URL must not contain embedded username or password credentials',
    )
  }

  const normalizedHostname = stripBracketsAndTrailingDots(parsed.hostname)
  if (isBlockedHostname(normalizedHostname)) {
    throw new DataSourceConnectorError(
      'SOURCE_URL_BLOCKED',
      `Remote host "${parsed.hostname}" is blocked by SSRF protection`,
    )
  }

  // If the hostname is a literal public IP, pin to that canonical IP directly; otherwise resolve and validate ALL DNS records.
  const literalIp = parseStrictIpAddress(normalizedHostname)
  if (literalIp !== null) {
    return {
      url: parsed,
      normalizedHostname,
      isLiteralIp: true,
      resolvedAddresses: [{ address: literalIp.canonical, family: literalIp.family }],
    }
  }

  let resolved: readonly DnsResolvedAddress[]
  try {
    resolved = await options.dnsLookup(normalizedHostname)
  } catch (error: unknown) {
    throw new DataSourceConnectorError(
      'SOURCE_DNS_BLOCKED',
      `DNS resolution failed for "${normalizedHostname}" (fail-closed SSRF guard)`,
      { cause: error },
    )
  }
  if (resolved.length === 0) {
    throw new DataSourceConnectorError(
      'SOURCE_DNS_BLOCKED',
      `DNS resolution returned zero addresses for "${normalizedHostname}"`,
    )
  }

  const validatedAddresses: ValidatedDnsAddress[] = []
  for (const record of resolved) {
    const parsedIp = typeof record.address === 'string'
      ? parseStrictIpAddress(record.address)
      : null
    if (parsedIp === null) {
      throw new DataSourceConnectorError(
        'SOURCE_DNS_BLOCKED',
        `DNS resolution for "${normalizedHostname}" returned unrecognized IP address "${String(record.address)}"`,
      )
    }
    if (record.family !== undefined && record.family !== parsedIp.family) {
      throw new DataSourceConnectorError(
        'SOURCE_DNS_BLOCKED',
        `DNS resolution for "${normalizedHostname}" returned mismatched address family for "${record.address}"`,
      )
    }
    const isPrivate = parsedIp.family === 4
      ? isPrivateOrReservedIpv4(parsedIp.octets)
      : isPrivateOrReservedIpv6(parsedIp.hextets)
    if (isPrivate) {
      throw new DataSourceConnectorError(
        'SOURCE_DNS_BLOCKED',
        `DNS resolution for "${normalizedHostname}" returned private/reserved address "${record.address}"`,
      )
    }
    validatedAddresses.push({
      address: parsedIp.canonical,
      family: parsedIp.family,
    })
  }

  return {
    url: parsed,
    normalizedHostname,
    isLiteralIp: false,
    resolvedAddresses: validatedAddresses,
  }
}

export function buildHuggingFaceDatasetResolveUrl(input: {
  readonly hubBaseUrl: string
  readonly repoId: string
  readonly revision: string
  readonly filePath: string
}): string {
  const safePath = safeRelativePosixPathSchema.parse(input.filePath)
  const base = input.hubBaseUrl.replace(/\/+$/, '')
  const [owner, name] = input.repoId.split('/')
  if (owner === undefined || name === undefined) {
    throw new DataSourceConnectorError(
      'SOURCE_CONFIG_INVALID',
      `Invalid Hugging Face repoId "${input.repoId}"`,
    )
  }
  const encodedPath = safePath.split('/').map(encodeURIComponent).join('/')
  return `${base}/datasets/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resolve/${encodeURIComponent(input.revision)}/${encodedPath}`
}

function encodeS3UriComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function buildS3ObjectUrl(input: {
  readonly endpoint: string
  readonly bucket: string
  readonly key: string
  readonly forcePathStyle: boolean
}): URL {
  const base = new URL(input.endpoint.replace(/\/+$/, ''))
  const encodedKey = input.key.split('/').map(encodeS3UriComponent).join('/')
  const basePath = base.pathname.replace(/\/+$/, '')
  if (input.forcePathStyle) {
    base.pathname = `${basePath}/${encodeS3UriComponent(input.bucket)}/${encodedKey}`
  } else {
    if (!DNS_BUCKET_NAME_RE.test(input.bucket) || input.bucket.includes('..')) {
      throw new DataSourceConnectorError(
        'SOURCE_CONFIG_INVALID',
        `S3 bucket "${input.bucket}" must be a valid DNS-safe bucket name when forcePathStyle is false`,
      )
    }
    base.hostname = `${input.bucket}.${base.hostname}`
    base.pathname = `${basePath}/${encodedKey}`
  }
  return base
}

function inferDatasetFormat(pathOrUrl: string, explicitFormat?: string): string {
  if (explicitFormat !== undefined) return explicitFormat
  const stripped = pathOrUrl.split('?', 1)[0]?.split('#', 1)[0] ?? pathOrUrl
  const lower = stripped.toLowerCase()
  if (lower.endsWith('.parquet')) return 'parquet'
  if (lower.endsWith('.csv')) return 'csv'
  if (lower.endsWith('.tsv')) return 'tsv'
  if (lower.endsWith('.ndjson')) return 'ndjson'
  if (lower.endsWith('.jsonl')) return 'jsonl'
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.gz')) return 'gzip'
  const ext = extname(lower).replace(/^\./, '')
  return ext.length > 0 ? ext : 'binary'
}

async function cancelBodySafely(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Ignore close errors on already-drained streams
  }
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  targetLabel: string,
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await cancelBodySafely(response)
      throw new DataSourceConnectorError(
        'SOURCE_MAX_SIZE_EXCEEDED',
        `Remote payload "${targetLabel}" declares ${declaredLength} bytes, exceeding maxBytes (${maxBytes})`,
      )
    }
  }

  if (response.body !== null) {
    const reader = response.body.getReader()
    const hash = createHash('sha256')
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const result = await reader.read()
        if (result.done) break
        const chunk = result.value
        if (chunk === undefined || chunk.byteLength === 0) continue
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel()
          throw new DataSourceConnectorError(
            'SOURCE_MAX_SIZE_EXCEEDED',
            `Remote payload "${targetLabel}" exceeded maxBytes (${maxBytes})`,
          )
        }
        hash.update(chunk)
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }

    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { bytes: merged, sha256: hash.digest('hex') }
  }

  const buffer = await response.arrayBuffer()
  if (buffer.byteLength > maxBytes) {
    throw new DataSourceConnectorError(
      'SOURCE_MAX_SIZE_EXCEEDED',
      `Remote payload "${targetLabel}" exceeded maxBytes (${maxBytes})`,
    )
  }
  const bytes = new Uint8Array(buffer)
  return { bytes, sha256: computeSha256Hex(bytes) }
}

function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  const causeMsg = error.cause instanceof Error ? error.cause.message.toLowerCase() : ''
  return message.includes('redirect') || causeMsg.includes('redirect')
}

function createPinnedLookup(
  resolvedAddresses: readonly ValidatedDnsAddress[],
): LookupFunction {
  const first = resolvedAddresses[0]
  if (first === undefined) {
    throw new DataSourceConnectorError(
      'SOURCE_DNS_BLOCKED',
      'Cannot create pinned DNS lookup without validated addresses',
    )
  }
  return (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all === true) {
      callback(
        null,
        resolvedAddresses.map(entry => ({ address: entry.address, family: entry.family })),
      )
      return
    }
    const requestedFamily = lookupOptions.family === 4 || lookupOptions.family === 6
      ? lookupOptions.family
      : undefined
    const chosen = requestedFamily !== undefined
      ? (resolvedAddresses.find(entry => entry.family === requestedFamily) ?? first)
      : first
    callback(null, chosen.address, chosen.family)
  }
}

function fetchPinnedRemoteBytes(input: {
  readonly url: URL
  readonly normalizedHostname: string
  readonly isLiteralIp: boolean
  readonly resolvedAddresses: readonly ValidatedDnsAddress[]
  readonly headers?: Readonly<Record<string, string>>
  readonly maxBytes: number
  readonly timeoutMs: number
}): Promise<{ readonly bytes: Uint8Array; readonly sha256: string; readonly resolvedUrl: string }> {
  const { url, normalizedHostname, isLiteralIp, resolvedAddresses, maxBytes, timeoutMs } = input
  const targetLabel = `${url.hostname}${url.pathname}`
  const isHttps = url.protocol === 'https:'
  const pinnedLookup = createPinnedLookup(resolvedAddresses)

  const requestHeaders: Record<string, string> = {}
  let hasHostHeader = false
  if (input.headers !== undefined) {
    for (const [key, value] of Object.entries(input.headers)) {
      requestHeaders[key] = value
      if (key.toLowerCase() === 'host') {
        hasHostHeader = true
      }
    }
  }
  if (!hasHostHeader) {
    requestHeaders.host = url.host
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const finishResolve = (
      result: { readonly bytes: Uint8Array; readonly sha256: string; readonly resolvedUrl: string },
    ): void => {
      if (settled) return
      settled = true
      resolvePromise(result)
    }
    const finishReject = (error: DataSourceConnectorError): void => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }

    const signal = AbortSignal.timeout(timeoutMs)
    const port = url.port.length > 0 ? Number(url.port) : (isHttps ? 443 : 80)
    const pathWithQuery = `${url.pathname}${url.search}`

    const handleResponse = (res: IncomingMessage): void => {
      const statusCode = res.statusCode ?? 0

      if (statusCode >= 300 && statusCode < 400) {
        finishReject(
          new DataSourceConnectorError(
            'SOURCE_REDIRECT_BLOCKED',
            `Remote source "${targetLabel}" returned HTTP ${statusCode} redirect (blocked)`,
          ),
        )
        res.destroy()
        return
      }

      if (statusCode === 401 || statusCode === 403) {
        finishReject(
          new DataSourceConnectorError(
            'SOURCE_CREDENTIALS_MISSING',
            `Remote source "${targetLabel}" rejected access with HTTP ${statusCode}`,
          ),
        )
        res.destroy()
        return
      }

      if (statusCode < 200 || statusCode >= 300) {
        finishReject(
          new DataSourceConnectorError(
            'SOURCE_FETCH_FAILED',
            `Remote source "${targetLabel}" failed with HTTP ${statusCode}`,
          ),
        )
        res.destroy()
        return
      }

      const rawContentLength = res.headers['content-length']
      const contentLengthHeader = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength
      if (contentLengthHeader !== undefined && contentLengthHeader.trim().length > 0) {
        const declaredLength = Number(contentLengthHeader)
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          finishReject(
            new DataSourceConnectorError(
              'SOURCE_MAX_SIZE_EXCEEDED',
              `Remote payload "${targetLabel}" declares ${declaredLength} bytes, exceeding maxBytes (${maxBytes})`,
            ),
          )
          res.destroy()
          return
        }
      }

      const hash = createHash('sha256')
      const chunks: Uint8Array[] = []
      let totalBytes = 0

      res.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (buf.byteLength === 0) return
        if (totalBytes + buf.byteLength > maxBytes) {
          finishReject(
            new DataSourceConnectorError(
              'SOURCE_MAX_SIZE_EXCEEDED',
              `Remote payload "${targetLabel}" exceeded maxBytes (${maxBytes})`,
            ),
          )
          res.destroy()
          return
        }
        totalBytes += buf.byteLength
        hash.update(buf)
        chunks.push(buf)
      })

      res.on('end', () => {
        if (settled) return
        if (!res.complete) {
          finishReject(
            new DataSourceConnectorError(
              'SOURCE_FETCH_FAILED',
              `Remote source "${targetLabel}" connection closed before response completed`,
            ),
          )
          return
        }
        const merged = new Uint8Array(totalBytes)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        finishResolve({
          bytes: merged,
          sha256: hash.digest('hex'),
          resolvedUrl: url.toString(),
        })
      })

      res.on('error', (error: Error) => {
        finishReject(
          new DataSourceConnectorError(
            'SOURCE_FETCH_FAILED',
            `Failed to read remote source "${targetLabel}": ${error.message}`,
            { cause: error },
          ),
        )
      })

      res.on('close', () => {
        if (!settled) {
          finishReject(
            new DataSourceConnectorError(
              'SOURCE_FETCH_FAILED',
              `Remote source "${targetLabel}" stream closed prematurely`,
            ),
          )
        }
      })
    }

    const req = isHttps
      ? https.request(
          {
            protocol: 'https:',
            hostname: normalizedHostname,
            port,
            path: pathWithQuery,
            method: 'GET',
            headers: requestHeaders,
            agent: false,
            lookup: pinnedLookup,
            signal,
            ...(isLiteralIp ? {} : { servername: normalizedHostname }),
          } satisfies HttpsRequestOptions,
          handleResponse,
        )
      : http.request(
          {
            protocol: 'http:',
            hostname: normalizedHostname,
            port,
            path: pathWithQuery,
            method: 'GET',
            headers: requestHeaders,
            agent: false,
            lookup: pinnedLookup,
            signal,
          } satisfies HttpRequestOptions,
          handleResponse,
        )

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`))
    })

    req.on('error', (error: Error) => {
      finishReject(
        new DataSourceConnectorError(
          'SOURCE_FETCH_FAILED',
          `Failed to fetch remote source "${targetLabel}": ${error.message}`,
          { cause: error },
        ),
      )
    })

    req.end()
  })
}

export function dataSourceCredentialKey(sourceId: string): string {
  return `data-source:${sourceId}`
}

/**
 * Unified Zone 2 Data Source Connector supporting:
 * - `local`: symlink/junction/SQLite-hardened local file ingestion
 * - `http`: SSRF/DNS-pinned/redirect/timeout/size/SHA-256 guarded HTTP(S) download
 * - `s3`: HTTPS S3-compatible endpoint (SigV4 via RemoteCredentialStore) or offline local mirror
 * - `huggingface`: HTTPS Hugging Face Hub dataset resolver with optional HF_TOKEN
 * - `physionet-local`: Zone 2 controlled local import requiring explicit DeidentificationAttestation
 */
export class DataSourceConnector {
  readonly #blobStore: BlobStorePort
  readonly #catalog: DataCatalogStore
  readonly #allowedLocalRoots: readonly string[]
  readonly #protectedPaths: readonly string[]
  readonly #credentialStore: RemoteCredentialStore | undefined
  readonly #fetchImpl: typeof fetch | undefined
  readonly #dnsLookup: DnsLookupFn
  readonly #timeoutMs: number
  readonly #defaultMaxBytes: number
  readonly #enforcementMode: PolicyEnforcementMode
  readonly #now: () => Date

  constructor(options: DataSourceConnectorOptions) {
    this.#blobStore = options.blobStore
    this.#catalog = options.catalog
    this.#allowedLocalRoots = [...options.allowedLocalRoots]
    this.#protectedPaths = [...(options.protectedPaths ?? [])]
    this.#credentialStore = options.credentialStore
    this.#fetchImpl = options.fetchImpl
    this.#dnsLookup = options.dnsLookup ?? defaultDnsLookup
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    this.#defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES
    this.#enforcementMode = options.enforcementMode ?? DEFAULT_POLICY_ENFORCEMENT_MODE
    this.#now = options.now ?? (() => new Date())
  }

  async #resolveS3Credential(sourceId: string): Promise<S3Credential | undefined> {
    if (this.#credentialStore === undefined) return undefined
    return this.#credentialStore.getS3(dataSourceCredentialKey(sourceId))
  }

  async #resolveHuggingFaceCredential(sourceId: string): Promise<HuggingFaceCredential | undefined> {
    if (this.#credentialStore === undefined) return undefined
    return this.#credentialStore.getHuggingFace(dataSourceCredentialKey(sourceId))
  }

  async #fetchSafeBytes(input: {
    readonly rawUrl: string
    readonly httpsOnly: boolean
    readonly headers?: Readonly<Record<string, string>>
    readonly maxBytes: number
  }): Promise<{ readonly bytes: Uint8Array; readonly sha256: string; readonly resolvedUrl: string }> {
    const { url, normalizedHostname, isLiteralIp, resolvedAddresses } = await assertSafeRemoteUrl(input.rawUrl, {
      httpsOnly: input.httpsOnly,
      dnsLookup: this.#dnsLookup,
    })

    if (this.#fetchImpl === undefined) {
      return fetchPinnedRemoteBytes({
        url,
        normalizedHostname,
        isLiteralIp,
        resolvedAddresses,
        ...(input.headers === undefined ? {} : { headers: input.headers }),
        maxBytes: input.maxBytes,
        timeoutMs: this.#timeoutMs,
      })
    }

    let response: Response
    try {
      response = await this.#fetchImpl(url.toString(), {
        method: 'GET',
        ...(input.headers === undefined ? {} : { headers: input.headers }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
    } catch (error: unknown) {
      if (isRedirectFetchError(error)) {
        throw new DataSourceConnectorError(
          'SOURCE_REDIRECT_BLOCKED',
          `HTTP redirects are blocked when syncing "${url.hostname}${url.pathname}"`,
          { cause: error },
        )
      }
      throw new DataSourceConnectorError(
        'SOURCE_FETCH_FAILED',
        `Failed to fetch remote source "${url.hostname}${url.pathname}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      )
    }

    if (response.status >= 300 && response.status < 400) {
      await cancelBodySafely(response)
      throw new DataSourceConnectorError(
        'SOURCE_REDIRECT_BLOCKED',
        `Remote source "${url.hostname}${url.pathname}" returned HTTP ${response.status} redirect (blocked)`,
      )
    }

    if (response.status === 401 || response.status === 403) {
      await cancelBodySafely(response)
      throw new DataSourceConnectorError(
        'SOURCE_CREDENTIALS_MISSING',
        `Remote source "${url.hostname}${url.pathname}" rejected access with HTTP ${response.status}`,
      )
    }

    if (!response.ok) {
      await cancelBodySafely(response)
      throw new DataSourceConnectorError(
        'SOURCE_FETCH_FAILED',
        `Remote source "${url.hostname}${url.pathname}" failed with HTTP ${response.status}`,
      )
    }

    const { bytes, sha256 } = await readBoundedResponseBytes(
      response,
      input.maxBytes,
      `${url.hostname}${url.pathname}`,
    )

    return {
      bytes,
      sha256,
      resolvedUrl: url.toString(),
    }
  }

  async #readLocalBytes(input: {
    readonly rootDir: string
    readonly relativePath?: string
    readonly maxBytes: number
  }): Promise<{ readonly bytes: Uint8Array; readonly sha256: string; readonly resolvedPath: string }> {
    const resolvedPath = resolveContainedLocalFile({
      rootDir: input.rootDir,
      ...(input.relativePath === undefined ? {} : { relativePath: input.relativePath }),
      allowedLocalRoots: this.#allowedLocalRoots,
      protectedPaths: this.#protectedPaths,
    })
    const fileStat = await lstat(resolvedPath)
    if (fileStat.isSymbolicLink()) {
      throw new DataSourceConnectorError(
        'SOURCE_SYMLINK_FORBIDDEN',
        `Local source target "${basename(resolvedPath)}" must not be a symlink or junction`,
      )
    }
    if (!fileStat.isFile()) {
      throw new DataSourceConnectorError(
        'SOURCE_CONFIG_INVALID',
        `Local source target "${basename(resolvedPath)}" must be a regular non-symlink file`,
      )
    }
    if (fileStat.size > input.maxBytes) {
      throw new DataSourceConnectorError(
        'SOURCE_MAX_SIZE_EXCEEDED',
        `Local file "${basename(resolvedPath)}" (${fileStat.size} bytes) exceeds maxBytes (${input.maxBytes})`,
      )
    }
    const buffer = await readFile(resolvedPath)
    if (buffer.byteLength > input.maxBytes) {
      throw new DataSourceConnectorError(
        'SOURCE_MAX_SIZE_EXCEEDED',
        `Local file "${basename(resolvedPath)}" (${buffer.byteLength} bytes) exceeds maxBytes (${input.maxBytes})`,
      )
    }
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    return {
      bytes,
      sha256: computeSha256Hex(bytes),
      resolvedPath,
    }
  }

  async syncSource(
    sourceInput: DataSourceConfig,
    requestInput: DataSourceSyncRequest,
    options?: {
      readonly enforcementMode?: PolicyEnforcementMode
    },
  ): Promise<DataSourceSyncResult> {
    const source = dataSourceConfigSchema.parse(sourceInput)
    const req: ParsedDataSourceSyncRequest = dataSourceSyncRequestSchema.parse(requestInput)
    const nowIso = this.#now().toISOString()

    // 1. Validate source-specific metadata & Data Policy BEFORE downloading/writing any bytes.
    const classification: DataClassification =
      source.kind === 'physionet-local'
        ? (req.classification ?? source.defaultClassification)
        : (req.classification ?? (source.kind === 'local' ? 'synthetic' : 'public-deidentified'))

    const origin: AssetOrigin =
      source.kind === 'physionet-local'
        ? (req.origin ?? source.defaultOrigin)
        : (req.origin ?? (source.kind === 'local' ? 'authored-synthetic' : 'open-dataset'))

    if (source.kind === 'physionet-local') {
      if (origin !== 'deidentified-real' && origin !== 'open-dataset') {
        throw new DataSourceConnectorError(
          'SOURCE_CONFIG_INVALID',
          `PhysioNet local source requires origin "deidentified-real" or "open-dataset" (received "${origin}")`,
        )
      }
      if (classification !== 'controlled-deidentified' && classification !== 'public-deidentified') {
        throw new DataSourceConnectorError(
          'SOURCE_CONFIG_INVALID',
          `PhysioNet local source requires classification "controlled-deidentified" or "public-deidentified" (received "${classification}")`,
        )
      }
    }

    const deidentification =
      req.deidentification
      ?? (source.kind === 'physionet-local' ? source.defaultDeidentification : undefined)

    const effectiveNature = inferEffectiveDataNature({
      classification,
      origin,
      nature: req.nature,
    })

    const license = req.license ?? (
      source.kind === 'physionet-local'
        ? {
            id: source.accessTier === 'credentialed'
              ? 'PhysioNet-Credentialed-Health-Data-License-1.5.0'
              : 'Open-Data-Commons-Open-Database-License-1.0',
            redistribution: source.accessTier === 'open' && classification === 'public-deidentified',
          }
        : {
            id: classification === 'synthetic' ? 'CC0-1.0' : 'LicenseRef-Open-Dataset',
            redistribution: classification !== 'controlled-deidentified' && classification !== 'reference-licensed',
          }
    )

    const effectiveUsagePolicy = req.usagePolicy ?? resolveEffectiveUsagePolicy({
      classification,
      origin,
      nature: effectiveNature,
      license,
    })

    const policyDecision = evaluateDataPolicy({
      asset: {
        assetId: req.assetId,
        assetVersion: req.version,
        classification,
        origin,
        nature: effectiveNature,
        usagePolicy: effectiveUsagePolicy,
        license,
        ...(deidentification === undefined ? {} : { deidentification }),
        ...(req.containsCaseTruth === undefined ? {} : { containsCaseTruth: req.containsCaseTruth }),
        ...(req.containsRawPhi === undefined ? {} : { containsRawPhi: req.containsRawPhi }),
      },
      operation: 'read',
      enforcementMode: options?.enforcementMode ?? this.#enforcementMode,
      ...(req.containsCaseTruth === undefined ? {} : { containsCaseTruth: req.containsCaseTruth }),
      ...(req.containsRawPhi === undefined ? {} : { containsRawPhi: req.containsRawPhi }),
      evaluatedAt: nowIso,
    })

    if (!policyDecision.allowed) {
      throw new DataSourceConnectorError(
        'SOURCE_POLICY_DENIED',
        `${policyDecision.reasonCode}: ${policyDecision.message}`,
        { policyResult: policyDecision },
      )
    }

    // 2. Fetch or read source payload according to connector kind.
    // Clamp maxBytes across default, source-level, and request-level limits so callers can never raise a tighter configured limit.
    const maxBytesCandidates = [
      this.#defaultMaxBytes,
      ...(source.kind === 'http' && source.maxBytes !== undefined ? [source.maxBytes] : []),
      ...(req.maxBytes !== undefined ? [req.maxBytes] : []),
    ]
    const maxBytes = Math.min(...maxBytesCandidates)

    let bytes: Uint8Array
    let sha256: string
    let sourceRefPathOrUrl: string
    let publicSourceUrl: string | undefined
    let defaultPublisher: string

    switch (source.kind) {
      case 'local': {
        const relativePath = req.relativePath ?? source.defaultRelativePath
        const localResult = await this.#readLocalBytes({
          rootDir: source.rootDir,
          ...(relativePath === undefined ? {} : { relativePath }),
          maxBytes,
        })
        bytes = localResult.bytes
        sha256 = localResult.sha256
        sourceRefPathOrUrl = localResult.resolvedPath
        defaultPublisher = 'Local Zone 2 Import'
        break
      }

      case 'physionet-local': {
        const relativePath = req.relativePath
        const localResult = await this.#readLocalBytes({
          rootDir: source.rootDir,
          ...(relativePath === undefined ? {} : { relativePath }),
          maxBytes,
        })
        bytes = localResult.bytes
        sha256 = localResult.sha256
        sourceRefPathOrUrl = localResult.resolvedPath
        publicSourceUrl = `https://physionet.org/content/${encodeURIComponent(source.datasetSlug)}/${encodeURIComponent(source.datasetVersion)}/`
        defaultPublisher = 'PhysioNet (Zone 2 Controlled Local Import)'
        break
      }

      case 'http': {
        let targetUrl: string
        if (req.url !== undefined) {
          const baseOrigin = new URL(source.baseUrl).origin
          const overrideOrigin = new URL(req.url).origin
          if (overrideOrigin !== baseOrigin) {
            throw new DataSourceConnectorError(
              'SOURCE_URL_BLOCKED',
              `Sync override URL origin "${overrideOrigin}" does not match configured source baseUrl origin "${baseOrigin}"`,
            )
          }
          targetUrl = req.url
        } else {
          const relPath = req.relativePath ?? source.defaultRelativePath
          targetUrl = relPath !== undefined
            ? `${source.baseUrl.replace(/\/+$/, '')}/${relPath}`
            : source.baseUrl
        }
        const httpResult = await this.#fetchSafeBytes({
          rawUrl: targetUrl,
          httpsOnly: false,
          maxBytes,
        })
        bytes = httpResult.bytes
        sha256 = httpResult.sha256
        sourceRefPathOrUrl = httpResult.resolvedUrl
        publicSourceUrl = httpResult.resolvedUrl
        defaultPublisher = new URL(httpResult.resolvedUrl).hostname
        break
      }

      case 's3': {
        const relPath = req.relativePath
        if (relPath === undefined) {
          throw new DataSourceConnectorError(
            'SOURCE_CONFIG_INVALID',
            'S3 data source sync requires a relativePath (object key)',
          )
        }
        const safeRel = safeRelativePosixPathSchema.parse(relPath)
        const objectKey = source.prefix !== undefined ? `${source.prefix}/${safeRel}` : safeRel

        if (source.localMirrorRootDir !== undefined) {
          const mirrorRel = `${source.bucket}/${objectKey}`
          const localResult = await this.#readLocalBytes({
            rootDir: source.localMirrorRootDir,
            relativePath: mirrorRel,
            maxBytes,
          })
          bytes = localResult.bytes
          sha256 = localResult.sha256
          sourceRefPathOrUrl = localResult.resolvedPath
          defaultPublisher = `S3 Mirror (${source.bucket})`
        } else {
          if (source.endpoint === undefined) {
            throw new DataSourceConnectorError(
              'SOURCE_CONFIG_INVALID',
              'S3 data source requires either endpoint or localMirrorRootDir',
            )
          }
          const objectUrl = buildS3ObjectUrl({
            endpoint: source.endpoint,
            bucket: source.bucket,
            key: objectKey,
            forcePathStyle: source.forcePathStyle,
          })
          const s3Cred = await this.#resolveS3Credential(source.sourceId)
          const headers = s3Cred !== undefined
            ? signAwsV4Request({
                method: 'GET',
                url: objectUrl,
                region: source.region,
                service: 's3',
                credentials: {
                  accessKeyId: s3Cred.accessKeyId,
                  secretAccessKey: s3Cred.secretAccessKey,
                  ...(s3Cred.sessionToken === undefined ? {} : { sessionToken: s3Cred.sessionToken }),
                },
              }).headers
            : undefined

          const s3Result = await this.#fetchSafeBytes({
            rawUrl: objectUrl.toString(),
            httpsOnly: true,
            ...(headers === undefined ? {} : { headers }),
            maxBytes,
          })
          bytes = s3Result.bytes
          sha256 = s3Result.sha256
          sourceRefPathOrUrl = s3Result.resolvedUrl
          publicSourceUrl = s3Result.resolvedUrl
          defaultPublisher = `S3 (${source.bucket})`
        }
        break
      }

      case 'huggingface': {
        const filePath = req.relativePath ?? source.defaultFilePath
        if (filePath === undefined) {
          throw new DataSourceConnectorError(
            'SOURCE_CONFIG_INVALID',
            'Hugging Face data source sync requires relativePath or defaultFilePath',
          )
        }
        const resolveUrl = buildHuggingFaceDatasetResolveUrl({
          hubBaseUrl: source.hubBaseUrl,
          repoId: source.repoId,
          revision: source.revision,
          filePath,
        })
        const hfCred = await this.#resolveHuggingFaceCredential(source.sourceId)
        const headers = hfCred !== undefined
          ? { authorization: `Bearer ${hfCred.token}` }
          : undefined

        const hfResult = await this.#fetchSafeBytes({
          rawUrl: resolveUrl,
          httpsOnly: true,
          ...(headers === undefined ? {} : { headers }),
          maxBytes,
        })
        bytes = hfResult.bytes
        sha256 = hfResult.sha256
        sourceRefPathOrUrl = hfResult.resolvedUrl
        publicSourceUrl = hfResult.resolvedUrl
        defaultPublisher = `Hugging Face (${source.repoId})`
        break
      }
    }

    // 3. Verify expected SHA-256 BEFORE storing into Zone 2 BlobStore or DataCatalogStore.
    const expectedSha256 = req.expectedSha256 ?? (source.kind === 'http' ? source.expectedSha256 : undefined)
    if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== sha256) {
      throw new DataSourceConnectorError(
        'SOURCE_SHA256_MISMATCH',
        `Downloaded payload SHA-256 mismatch: expected ${expectedSha256.toLowerCase()}, computed ${sha256}`,
      )
    }

    const format = inferDatasetFormat(sourceRefPathOrUrl, req.format)
    const blobKey = contentAddressedBlobKey(sha256)
    const storageUri = `blob://${blobKey}`
    const contentType = MEDIA_TYPES_BY_FORMAT[format] ?? 'application/octet-stream'

    // 4. Validate full clinmesh.asset.v1 manifest BEFORE writing blob or catalog record.
    const manifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: req.assetId,
      version: req.version,
      category: req.category,
      packKind: req.packKind,
      title: req.title,
      ...(req.description === undefined ? {} : { description: req.description }),
      classification,
      origin,
      nature: effectiveNature,
      usagePolicy: effectiveUsagePolicy,
      source: {
        publisher: req.publisher ?? defaultPublisher,
        sourceId: source.sourceId,
        ...(publicSourceUrl === undefined ? {} : { url: publicSourceUrl }),
        retrievedAt: nowIso,
      },
      license,
      ...(deidentification !== undefined && deidentification.noDirectIdentifiers === true
        ? {
            deidentification: {
              attestedBy: deidentification.attestedBy,
              attestedAt: deidentification.attestedAt,
              method: deidentification.method,
              noDirectIdentifiers: true,
              ...(deidentification.notes === undefined ? {} : { notes: deidentification.notes }),
            },
          }
        : {}),
      storage: {
        format,
        uri: storageUri,
        sha256,
        byteLength: bytes.byteLength,
      },
      createdAt: nowIso,
    })

    // 5. Commit verified content-addressed blob & register manifest in DataCatalogStore.
    const existingBlob = await this.#blobStore.head(blobKey)
    if (existingBlob === undefined) {
      await this.#blobStore.put(blobKey, bytes, {
        contentType,
        expectedSha256: sha256,
      })
    }

    this.#catalog.registerAsset(manifest)

    return dataSourceSyncResultSchema.parse({
      sourceId: source.sourceId,
      sourceKind: source.kind,
      assetId: manifest.id,
      version: manifest.version,
      blobKey,
      storageUri,
      format,
      sha256,
      byteLength: bytes.byteLength,
      classification: manifest.classification,
      nature: effectiveNature,
      policyDecision,
      manifest,
      syncedAt: nowIso,
    })
  }
}
