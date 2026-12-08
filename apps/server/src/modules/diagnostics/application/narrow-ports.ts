import {
  criticalAlertCurrentStatusResultSchema,
  criticalAlertStatusPollResultSchema,
  criticalAlertStatusQueryInputSchema,
  diagnosticReportAuthoritativeFetchResultSchema,
  diagnosticReportFeedPullResultSchema,
  inboundAuthoritativeFetchInputSchema,
  inboundFeedHandshakeInputSchema,
  inboundFeedHandshakeResultSchema,
  inboundFeedPullInputSchema,
  resolveInboundFeedAfterSequence,
  serviceRequestAuthoritativeFetchResultSchema,
  serviceRequestFeedPullResultSchema,
  type CriticalAlertCurrentStatusResult,
  type CriticalAlertStatusEnvelope,
  type CriticalAlertStatusPayload,
  type CriticalAlertStatusPollResult,
  type CriticalAlertStatusPort,
  type CriticalAlertStatusQueryInput,
  type DiagnosticReportAuthoritativeFetchResult,
  type DiagnosticReportFeedEnvelope,
  type DiagnosticReportFeedPayload,
  type DiagnosticReportFeedPort,
  type DiagnosticReportFeedPullResult,
  type DiagnosticReportObservationItem,
  type InboundAuthoritativeFetchInput,
  type InboundFeedHandshakeInput,
  type InboundFeedHandshakeResult,
  type InboundFeedPullInput,
  type ServiceRequestAuthoritativeFetchResult,
  type ServiceRequestFeedEnvelope,
  type ServiceRequestFeedPayload,
  type ServiceRequestFeedPort,
  type ServiceRequestFeedPullResult,
} from '@clinmesh/contracts/narrow-ports'
import {
  FhirRepositoryError,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'

export interface InternalDiagnosticsFeedProviderOptions {
  readonly fhir: FhirRepository
  readonly resolveScope?: (() => Pick<RepositoryContext, 'workspaceId' | 'epoch'> | undefined) | undefined
  readonly now?: (() => Date) | undefined
  readonly heartbeatIntervalMs?: number | undefined
}

const DEFAULT_INTERNAL_HEARTBEAT_MS = 30_000

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function extractRefId(reference: unknown, expectedPrefix: string): string | undefined {
  const ref = safeString(reference)
  if (ref === undefined) return undefined
  if (ref.startsWith(`${expectedPrefix}/`)) {
    const id = ref.slice(expectedPrefix.length + 1).trim()
    return id.length > 0 ? id : undefined
  }
  return ref
}

function inferCategoryFromCodingOrText(
  codeRaw: string | undefined,
  displayRaw: string | undefined,
  systemRaw: string | undefined,
  allowProcedure: boolean,
): ServiceRequestFeedPayload['category'] | undefined {
  const code = codeRaw?.toLowerCase()
  const display = displayRaw?.toLowerCase()
  const system = systemRaw?.toLowerCase()

  if (
    code === 'sp' || code === 'pat' || code === 'cp' || code === 'cy' || code === 'pathology'
    || system?.includes('pathology')
    || display?.includes('pathology') || displayRaw?.includes('病理')
  ) {
    return 'pathology'
  }
  if (
    code === 'ecg' || code === 'ec' || code === 'ecq' || code === 'echo' || code === 'card' || code === 'examination' || code === 'exam'
    || system?.includes('examination')
    || display?.includes('examination') || display?.includes('ecg') || displayRaw?.includes('心电') || displayRaw?.includes('超声') || displayRaw?.includes('功能检查')
  ) {
    return 'examination'
  }
  if (
    code === 'rad' || code === 'ct' || code === 'nmr' || code === 'rus' || code === 'ous' || code === 'xrc' || code === 'cus' || code === 'ang' || code === 'imaging' || code === '363679005'
    || system?.includes('imaging')
    || display?.includes('radiology') || display?.includes('imaging') || displayRaw?.includes('影像') || displayRaw?.includes('放射') || displayRaw?.includes('冠脉造影')
  ) {
    return 'imaging'
  }
  if (
    allowProcedure
    && (
      code === '387713003' || code === 'procedure' || code === 'surgery'
      || system?.includes('surgery') || system?.includes('procedure')
      || display?.includes('surgery') || display?.includes('procedure') || displayRaw?.includes('手术')
    )
  ) {
    return 'procedure'
  }
  if (
    code === 'lab' || code === 'ch' || code === 'hm' || code === 'mb' || code === 'laboratory'
    || system?.includes('laboratory')
    || display?.includes('laboratory') || displayRaw?.includes('检验')
  ) {
    return 'laboratory'
  }
  return undefined
}

function resolveServiceRequestCategory(resource: Record<string, unknown>): ServiceRequestFeedPayload['category'] {
  if (Array.isArray(resource.category)) {
    for (const entry of resource.category) {
      if (typeof entry !== 'object' || entry === null) continue
      const cat = entry as { coding?: Array<{ code?: unknown; display?: unknown; system?: unknown }>; text?: unknown }
      if (Array.isArray(cat.coding)) {
        for (const coding of cat.coding) {
          const matched = inferCategoryFromCodingOrText(
            safeString(coding.code),
            safeString(coding.display),
            safeString(coding.system),
            true,
          )
          if (matched !== undefined) return matched
        }
      }
      const matchedText = inferCategoryFromCodingOrText(undefined, safeString(cat.text), undefined, true)
      if (matchedText !== undefined) return matchedText
    }
  }
  const codeObj = typeof resource.code === 'object' && resource.code !== null
    ? resource.code as {
        concept?: { coding?: Array<{ code?: unknown; display?: unknown; system?: unknown }>; text?: unknown }
        coding?: Array<{ code?: unknown; display?: unknown; system?: unknown }>
        text?: unknown
      }
    : undefined
  const codings = codeObj?.concept?.coding ?? codeObj?.coding ?? []
  for (const coding of codings) {
    const matched = inferCategoryFromCodingOrText(
      safeString(coding.code),
      safeString(coding.display),
      safeString(coding.system),
      true,
    )
    if (matched !== undefined) return matched
  }
  const matchedText = inferCategoryFromCodingOrText(
    undefined,
    safeString(codeObj?.concept?.text) ?? safeString(codeObj?.text),
    undefined,
    true,
  )
  return matchedText ?? 'laboratory'
}

function resolveDiagnosticReportCategory(resource: Record<string, unknown>): DiagnosticReportFeedPayload['category'] {
  if (Array.isArray(resource.category)) {
    for (const entry of resource.category) {
      if (typeof entry !== 'object' || entry === null) continue
      const cat = entry as { coding?: Array<{ code?: unknown; display?: unknown; system?: unknown }>; text?: unknown }
      if (Array.isArray(cat.coding)) {
        for (const coding of cat.coding) {
          const matched = inferCategoryFromCodingOrText(
            safeString(coding.code),
            safeString(coding.display),
            safeString(coding.system),
            false,
          )
          if (matched !== undefined && matched !== 'procedure') return matched
        }
      }
      const matchedText = inferCategoryFromCodingOrText(undefined, safeString(cat.text), undefined, false)
      if (matchedText !== undefined && matchedText !== 'procedure') return matchedText
    }
  }
  const codeObj = typeof resource.code === 'object' && resource.code !== null
    ? resource.code as { coding?: Array<{ code?: unknown; display?: unknown; system?: unknown }>; text?: unknown }
    : undefined
  for (const coding of codeObj?.coding ?? []) {
    const matched = inferCategoryFromCodingOrText(
      safeString(coding.code),
      safeString(coding.display),
      safeString(coding.system),
      false,
    )
    if (matched !== undefined && matched !== 'procedure') return matched
  }
  const matchedText = inferCategoryFromCodingOrText(undefined, safeString(codeObj?.text), undefined, false)
  return matchedText !== undefined && matchedText !== 'procedure' ? matchedText : 'laboratory'
}

function extractCriticalAlertFromReport(
  record: Record<string, unknown>,
  sourceSystem: string,
): CriticalAlertStatusPayload | undefined {
  const conclusion = safeString(record.conclusion)
  if (conclusion === undefined || (!conclusion.includes('危急') && !conclusion.toLowerCase().includes('critical'))) {
    return undefined
  }
  const id = safeString(record.id) ?? 'unknown-report'
  const subject = typeof record.subject === 'object' && record.subject !== null
    ? record.subject as { reference?: unknown }
    : undefined
  const patientId = extractRefId(subject?.reference, 'Patient') ?? 'unknown-patient'
  const meta = typeof record.meta === 'object' && record.meta !== null
    ? record.meta as { versionId?: unknown }
    : undefined
  const parsedVersion = Number(safeString(meta?.versionId) ?? '1')
  const diagnosticReportVersion = Number.isInteger(parsedVersion) && parsedVersion > 0 ? parsedVersion : 1
  return {
    sourceSystem,
    alertId: `internal-alert:${id}:v${diagnosticReportVersion}`,
    patientId,
    diagnosticReportId: id,
    diagnosticReportVersion,
    state: record.status === 'entered-in-error' ? 'entered-in-error' : 'raised',
    stateSequence: diagnosticReportVersion,
    severity: 'critical',
    summaryZh: conclusion,
    readOnly: true,
  }
}

function extractResultObservationIds(resource: Record<string, unknown>): string[] {
  if (!Array.isArray(resource.result)) return []
  const ids: string[] = []
  for (const item of resource.result) {
    if (typeof item !== 'object' || item === null) continue
    const id = extractRefId((item as { reference?: unknown }).reference, 'Observation')
    if (id !== undefined) ids.push(id)
  }
  return ids
}

function formatReferenceRangeText(
  ranges: unknown,
): string | undefined {
  if (!Array.isArray(ranges) || ranges.length === 0) return undefined
  const first = ranges[0]
  if (typeof first !== 'object' || first === null) return undefined
  const range = first as {
    text?: unknown
    low?: { value?: unknown; unit?: unknown }
    high?: { value?: unknown; unit?: unknown }
  }
  const explicitText = safeString(range.text)
  if (explicitText !== undefined) return explicitText
  const lowVal = typeof range.low?.value === 'number' && Number.isFinite(range.low.value) ? range.low.value : undefined
  const highVal = typeof range.high?.value === 'number' && Number.isFinite(range.high.value) ? range.high.value : undefined
  const unit = safeString(range.low?.unit) ?? safeString(range.high?.unit)
  if (lowVal !== undefined && highVal !== undefined) {
    return unit === undefined ? `${lowVal}-${highVal}` : `${lowVal}-${highVal} ${unit}`
  }
  if (lowVal !== undefined) {
    return unit === undefined ? `>= ${lowVal}` : `>= ${lowVal} ${unit}`
  }
  if (highVal !== undefined) {
    return unit === undefined ? `<= ${highVal}` : `<= ${highVal} ${unit}`
  }
  return undefined
}

function mapFhirObservationToFeedItem(
  resource: Record<string, unknown>,
): DiagnosticReportObservationItem | undefined {
  const observationId = safeString(resource.id)
  const codeObj = typeof resource.code === 'object' && resource.code !== null
    ? resource.code as { coding?: Array<{ code?: unknown; display?: unknown; system?: unknown }>; text?: unknown }
    : undefined
  const firstCoding = codeObj?.coding?.[0]
  const code = safeString(firstCoding?.code) ?? observationId
  if (code === undefined) return undefined
  const codeSystem = safeString(firstCoding?.system)
  const display = safeString(firstCoding?.display) ?? safeString(codeObj?.text) ?? code

  const rawQuantity = typeof resource.valueQuantity === 'object' && resource.valueQuantity !== null
    ? resource.valueQuantity as { value?: unknown; unit?: unknown; code?: unknown }
    : undefined
  const valueQuantity = typeof rawQuantity?.value === 'number' && Number.isFinite(rawQuantity.value)
    ? {
        value: rawQuantity.value,
        ...(safeString(rawQuantity.unit) ?? safeString(rawQuantity.code)
          ? { unit: (safeString(rawQuantity.unit) ?? safeString(rawQuantity.code))! }
          : {}),
      }
    : undefined
  const valueString = typeof resource.valueString === 'string' ? resource.valueString : undefined

  const firstInterp = Array.isArray(resource.interpretation)
    ? resource.interpretation[0] as { coding?: Array<{ code?: unknown; display?: unknown }>; text?: unknown } | undefined
    : undefined
  const interpretation =
    safeString(firstInterp?.coding?.[0]?.code)
    ?? safeString(firstInterp?.coding?.[0]?.display)
    ?? safeString(firstInterp?.text)

  const referenceRangeText = formatReferenceRangeText(resource.referenceRange)

  const rawStatus = safeString(resource.status)
  const status: DiagnosticReportObservationItem['status'] =
    rawStatus === 'registered'
    || rawStatus === 'preliminary'
    || rawStatus === 'final'
    || rawStatus === 'amended'
    || rawStatus === 'corrected'
    || rawStatus === 'cancelled'
    || rawStatus === 'entered-in-error'
      ? rawStatus
      : 'final'

  return {
    ...(observationId === undefined ? {} : { observationId }),
    ...(codeSystem === undefined ? {} : { codeSystem }),
    code,
    display,
    ...(valueQuantity === undefined ? {} : { valueQuantity }),
    ...(valueString === undefined ? {} : { valueString }),
    ...(interpretation === undefined ? {} : { interpretation }),
    ...(referenceRangeText === undefined ? {} : { referenceRangeText }),
    status,
  }
}

function projectReportObservations(
  resource: Record<string, unknown>,
  observationsById: ReadonlyMap<string, Record<string, unknown>>,
): DiagnosticReportObservationItem[] {
  const items: DiagnosticReportObservationItem[] = []
  for (const obsId of extractResultObservationIds(resource)) {
    const obsRecord = observationsById.get(obsId)
    if (obsRecord === undefined) continue
    const mapped = mapFhirObservationToFeedItem(obsRecord)
    if (mapped !== undefined) items.push(mapped)
  }
  return items
}

function toServiceRequestPayload(
  sourceSystem: string,
  resource: Record<string, unknown>,
  fallbackIso: string,
): { readonly payload: ServiceRequestFeedPayload; readonly occurredAt: string } {
  const id = safeString(resource.id) ?? 'unknown-service-request'
  const subject = typeof resource.subject === 'object' && resource.subject !== null
    ? resource.subject as { reference?: unknown }
    : undefined
  const encounter = typeof resource.encounter === 'object' && resource.encounter !== null
    ? resource.encounter as { reference?: unknown }
    : undefined
  const codeObj = typeof resource.code === 'object' && resource.code !== null
    ? resource.code as { concept?: { text?: unknown; coding?: Array<{ code?: unknown; display?: unknown }> } }
    : undefined
  const firstCoding = codeObj?.concept?.coding?.[0]
  const rawStatus = safeString(resource.status)
  const status: ServiceRequestFeedPayload['status'] =
    rawStatus === 'draft'
    || rawStatus === 'active'
    || rawStatus === 'on-hold'
    || rawStatus === 'completed'
    || rawStatus === 'revoked'
    || rawStatus === 'entered-in-error'
      ? rawStatus
      : 'active'
  const authoredOn = safeString(resource.authoredOn) ?? fallbackIso
  const encounterId = extractRefId(encounter?.reference, 'Encounter')

  return {
    occurredAt: authoredOn,
    payload: {
      sourceSystem,
      placerOrderNo: id,
      externalPatientId: extractRefId(subject?.reference, 'Patient') ?? 'unknown-patient',
      ...(encounterId === undefined ? {} : { externalEncounterId: encounterId }),
      category: resolveServiceRequestCategory(resource),
      status,
      serviceCode: safeString(firstCoding?.code) ?? id,
      serviceDisplay: safeString(firstCoding?.display) ?? safeString(codeObj?.concept?.text) ?? id,
      authoredOn,
      sourceVersion: safeString((resource.meta as { versionId?: unknown } | undefined)?.versionId) ?? '1',
    },
  }
}

/**
 * Built-in `internal` provider for `service-request-feed` owned by `diagnostics`.
 */
export function createInternalServiceRequestFeedProvider(
  options: InternalDiagnosticsFeedProviderOptions,
): ServiceRequestFeedPort {
  const now = options.now ?? (() => new Date())
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_INTERNAL_HEARTBEAT_MS

  return {
    portKey: 'service-request-feed',
    provider: 'internal',
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      const input = inboundFeedHandshakeInputSchema.parse(rawInput)
      return inboundFeedHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: 'active',
        heartbeatIntervalMs,
        supportsFetchById: true,
        supportsSequenceBackfill: true,
        handshookAt: now().toISOString(),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
      })
    },
    async pullEvents(rawInput: InboundFeedPullInput): Promise<ServiceRequestFeedPullResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const scope = options.resolveScope?.()
      const nowIso = now().toISOString()
      const feed = scope === undefined
        ? { entries: [], hasMore: false, latestSequence: undefined }
        : options.fhir.listChangeFeed(scope, 'ServiceRequest', {
            afterSequence: effectiveAfterSequence,
            fromSequence: input.fromSequence,
            toSequence: input.toSequence,
            limit: input.limit ?? 100,
          })
      const events: ServiceRequestFeedEnvelope[] = feed.entries.map((entry) => {
        const record = entry.resource as Record<string, unknown>
        const { payload, occurredAt } = toServiceRequestPayload(input.sourceSystem, record, nowIso)
        return {
          portKey: 'service-request-feed',
          sourceSystem: input.sourceSystem,
          messageId: `internal-sr:${payload.placerOrderNo}:v${entry.versionId}:seq${entry.sequence}`,
          sequence: entry.sequence,
          cursorToken: `seq:${entry.sequence}`,
          occurredAt,
          eventKind: 'event',
          revision: {
            action: 'update',
            sourceRevision: String(entry.versionId),
          },
          payload,
        }
      })

      const lastItem = events[events.length - 1]
      return serviceRequestFeedPullResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        events,
        ...(lastItem === undefined ? {} : { nextCursorToken: `seq:${lastItem.sequence}` }),
        ...(feed.latestSequence === undefined ? {} : { latestSequence: feed.latestSequence }),
        hasMore: feed.hasMore,
      })
    },
    async fetchById(
      rawInput: InboundAuthoritativeFetchInput,
    ): Promise<ServiceRequestAuthoritativeFetchResult> {
      const input = inboundAuthoritativeFetchInputSchema.parse(rawInput)
      const scope = options.resolveScope?.()
      if (scope === undefined) {
        return serviceRequestAuthoritativeFetchResultSchema.parse({
          status: 'not-found',
          provider: 'internal',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
          reason: '当前工作区尚无活跃申请单上下文',
        })
      }
      try {
        const resource = options.fhir.read(scope, 'ServiceRequest', input.sourceId) as Record<string, unknown>
        const nowIso = now().toISOString()
        const { payload } = toServiceRequestPayload(input.sourceSystem, resource, nowIso)
        return serviceRequestAuthoritativeFetchResultSchema.parse({
          status: 'found',
          provider: 'internal',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
          sourceRevision: payload.sourceVersion ?? '1',
          retrievedAt: nowIso,
          payload,
        })
      } catch (error) {
        if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
          return serviceRequestAuthoritativeFetchResultSchema.parse({
            status: 'not-found',
            provider: 'internal',
            sourceSystem: input.sourceSystem,
            sourceId: input.sourceId,
          })
        }
        throw error
      }
    },
  }
}

function toDiagnosticReportPayload(
  sourceSystem: string,
  resource: Record<string, unknown>,
  fallbackIso: string,
  observationsById: ReadonlyMap<string, Record<string, unknown>>,
): { readonly payload: DiagnosticReportFeedPayload; readonly occurredAt: string } {
  const id = safeString(resource.id) ?? 'unknown-report'
  const subject = typeof resource.subject === 'object' && resource.subject !== null
    ? resource.subject as { reference?: unknown }
    : undefined
  const encounter = typeof resource.encounter === 'object' && resource.encounter !== null
    ? resource.encounter as { reference?: unknown }
    : undefined
  const basedOn = Array.isArray(resource.basedOn) ? resource.basedOn[0] as { reference?: unknown } | undefined : undefined
  const rawStatus = safeString(resource.status)
  const reportStatus: DiagnosticReportFeedPayload['reportStatus'] =
    rawStatus === 'registered'
    || rawStatus === 'partial'
    || rawStatus === 'preliminary'
    || rawStatus === 'modified'
    || rawStatus === 'final'
    || rawStatus === 'amended'
    || rawStatus === 'corrected'
    || rawStatus === 'appended'
    || rawStatus === 'cancelled'
    || rawStatus === 'entered-in-error'
      ? rawStatus
      : 'unknown'
  const issuedAt = safeString(resource.issued)
  const meta = typeof resource.meta === 'object' && resource.meta !== null
    ? resource.meta as { versionId?: unknown; lastUpdated?: unknown }
    : undefined
  const occurredAt = issuedAt ?? safeString(meta?.lastUpdated) ?? fallbackIso
  const encounterId = extractRefId(encounter?.reference, 'Encounter')
  const serviceRequestId = extractRefId(basedOn?.reference, 'ServiceRequest')
  const conclusionText = safeString(resource.conclusion)

  return {
    occurredAt,
    payload: {
      sourceSystem,
      fillerReportNo: id,
      ...(serviceRequestId === undefined ? {} : { serviceRequestId }),
      externalPatientId: extractRefId(subject?.reference, 'Patient') ?? 'unknown-patient',
      ...(encounterId === undefined ? {} : { externalEncounterId: encounterId }),
      category: resolveDiagnosticReportCategory(resource),
      reportStatus,
      sourceRevision: safeString(meta?.versionId) ?? '1',
      ...(issuedAt === undefined ? {} : { issuedAt }),
      ...(conclusionText === undefined ? {} : { conclusionText }),
      observations: projectReportObservations(resource, observationsById),
    },
  }
}

/**
 * Built-in `internal` provider for `diagnostic-report-feed` owned by `diagnostics`.
 */
export function createInternalDiagnosticReportFeedProvider(
  options: InternalDiagnosticsFeedProviderOptions,
): DiagnosticReportFeedPort {
  const now = options.now ?? (() => new Date())
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_INTERNAL_HEARTBEAT_MS

  return {
    portKey: 'diagnostic-report-feed',
    provider: 'internal',
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      const input = inboundFeedHandshakeInputSchema.parse(rawInput)
      return inboundFeedHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: 'active',
        heartbeatIntervalMs,
        supportsFetchById: true,
        supportsSequenceBackfill: true,
        handshookAt: now().toISOString(),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
      })
    },
    async pullEvents(rawInput: InboundFeedPullInput): Promise<DiagnosticReportFeedPullResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const scope = options.resolveScope?.()
      const nowIso = now().toISOString()
      const feed = scope === undefined
        ? { entries: [], hasMore: false, latestSequence: undefined }
        : options.fhir.listChangeFeed(scope, 'DiagnosticReport', {
            afterSequence: effectiveAfterSequence,
            fromSequence: input.fromSequence,
            toSequence: input.toSequence,
            limit: input.limit ?? 100,
          })
      const observationIds: string[] = []
      for (const entry of feed.entries) {
        observationIds.push(...extractResultObservationIds(entry.resource as Record<string, unknown>))
      }
      const observationsById = scope === undefined || observationIds.length === 0
        ? new Map<string, Record<string, unknown>>()
        : new Map(
            [...options.fhir.readBatch(scope, 'Observation', observationIds).entries()].map(
              ([id, obs]) => [id, obs as Record<string, unknown>],
            ),
          )
      const events: DiagnosticReportFeedEnvelope[] = feed.entries.map((entry) => {
        const record = entry.resource as Record<string, unknown>
        const { payload, occurredAt } = toDiagnosticReportPayload(
          input.sourceSystem,
          record,
          nowIso,
          observationsById,
        )
        const postFinalRevision = payload.reportStatus === 'amended'
          || payload.reportStatus === 'corrected'
          || payload.reportStatus === 'appended'
          || payload.reportStatus === 'entered-in-error'
        const action = payload.reportStatus === 'amended'
          ? 'amend'
          : payload.reportStatus === 'corrected'
            ? 'correct'
            : payload.reportStatus === 'appended'
              ? 'append'
              : payload.reportStatus === 'entered-in-error'
                ? 'retract'
                : payload.reportStatus === 'cancelled'
                  ? 'cancel'
                  : 'update'
        return {
          portKey: 'diagnostic-report-feed',
          sourceSystem: input.sourceSystem,
          messageId: `internal-report:${payload.fillerReportNo}:v${entry.versionId}:seq${entry.sequence}`,
          sequence: entry.sequence,
          cursorToken: `seq:${entry.sequence}`,
          occurredAt,
          eventKind: 'event',
          revision: {
            action,
            sourceRevision: String(entry.versionId),
            ...(payload.issuedAt === undefined ? {} : { sourceIssuedAt: payload.issuedAt }),
            postFinalRevision,
          },
          payload,
        }
      })

      const lastItem = events[events.length - 1]
      return diagnosticReportFeedPullResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        events,
        ...(lastItem === undefined ? {} : { nextCursorToken: `seq:${lastItem.sequence}` }),
        ...(feed.latestSequence === undefined ? {} : { latestSequence: feed.latestSequence }),
        hasMore: feed.hasMore,
      })
    },
    async fetchById(
      rawInput: InboundAuthoritativeFetchInput,
    ): Promise<DiagnosticReportAuthoritativeFetchResult> {
      const input = inboundAuthoritativeFetchInputSchema.parse(rawInput)
      const scope = options.resolveScope?.()
      if (scope === undefined) {
        return diagnosticReportAuthoritativeFetchResultSchema.parse({
          status: 'not-found',
          provider: 'internal',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
          reason: '当前工作区尚无活跃报告上下文',
        })
      }
      try {
        const resource = options.fhir.read(scope, 'DiagnosticReport', input.sourceId) as Record<string, unknown>
        const nowIso = now().toISOString()
        const obsIds = extractResultObservationIds(resource)
        const observationsById = obsIds.length === 0
          ? new Map<string, Record<string, unknown>>()
          : new Map(
              [...options.fhir.readBatch(scope, 'Observation', obsIds).entries()].map(
                ([id, obs]) => [id, obs as Record<string, unknown>],
              ),
            )
        const { payload } = toDiagnosticReportPayload(input.sourceSystem, resource, nowIso, observationsById)
        return diagnosticReportAuthoritativeFetchResultSchema.parse({
          status: 'found',
          provider: 'internal',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
          sourceRevision: payload.sourceRevision ?? '1',
          retrievedAt: nowIso,
          payload,
        })
      } catch (error) {
        if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
          return diagnosticReportAuthoritativeFetchResultSchema.parse({
            status: 'not-found',
            provider: 'internal',
            sourceSystem: input.sourceSystem,
            sourceId: input.sourceId,
          })
        }
        throw error
      }
    },
  }
}

function extractInternalCriticalAlerts(
  fhir: FhirRepository,
  scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  sourceSystem: string,
  patientIdFilter?: string,
): CriticalAlertStatusPayload[] {
  const params = new URLSearchParams()
  if (patientIdFilter !== undefined) {
    params.set('patient', `Patient/${patientIdFilter}`)
  }
  const resources = fhir.searchAll(scope, 'DiagnosticReport', params)
  const alerts: CriticalAlertStatusPayload[] = []
  for (const entry of resources) {
    const alert = extractCriticalAlertFromReport(entry as Record<string, unknown>, sourceSystem)
    if (alert !== undefined) {
      alerts.push(alert)
    }
  }
  return alerts
}

function collectCriticalAlertHistoryEnvelopes(
  fhir: FhirRepository,
  scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  sourceSystem: string,
  fallbackIso: string,
): CriticalAlertStatusEnvelope[] {
  const envelopes: CriticalAlertStatusEnvelope[] = []
  let afterSequence: number | undefined
  while (true) {
    const page = fhir.listChangeFeed(scope, 'DiagnosticReport', {
      afterSequence,
      limit: 200,
    })
    for (const entry of page.entries) {
      const record = entry.resource as Record<string, unknown>
      const alert = extractCriticalAlertFromReport(record, sourceSystem)
      if (alert === undefined) continue
      const occurredAt = safeString(record.issued) ?? entry.lastUpdated ?? fallbackIso
      const streamSequence = envelopes.length + 1
      envelopes.push({
        portKey: 'critical-alert-status',
        sourceSystem,
        messageId: `internal-critical:${alert.alertId}:seq${streamSequence}`,
        streamSequence,
        cursorToken: `seq:${streamSequence}`,
        occurredAt,
        eventKind: 'status',
        entityId: `internal-alert:${alert.diagnosticReportId}`,
        stateSequence: alert.stateSequence,
        payload: alert,
      })
    }
    if (!page.hasMore || page.entries.length === 0) break
    afterSequence = page.entries[page.entries.length - 1]!.sequence
  }
  return envelopes
}

/**
 * Built-in `internal` provider for `critical-alert-status` owned by `diagnostics`,
 * projecting read-only critical alert statuses from internal diagnostic reports.
 */
export function createInternalCriticalAlertStatusProvider(
  options: InternalDiagnosticsFeedProviderOptions,
): CriticalAlertStatusPort {
  const now = options.now ?? (() => new Date())
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_INTERNAL_HEARTBEAT_MS

  return {
    portKey: 'critical-alert-status',
    provider: 'internal',
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      const input = inboundFeedHandshakeInputSchema.parse(rawInput)
      return inboundFeedHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: 'active',
        heartbeatIntervalMs,
        supportsFetchById: false,
        supportsSequenceBackfill: true,
        handshookAt: now().toISOString(),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
      })
    },
    async pollStatusUpdates(rawInput: InboundFeedPullInput): Promise<CriticalAlertStatusPollResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const scope = options.resolveScope?.()
      const nowIso = now().toISOString()
      const envelopes = scope === undefined
        ? []
        : collectCriticalAlertHistoryEnvelopes(options.fhir, scope, input.sourceSystem, nowIso)
      const filtered = envelopes.filter((env) => {
        if (effectiveAfterSequence !== undefined && env.streamSequence <= effectiveAfterSequence) return false
        if (input.fromSequence !== undefined && env.streamSequence < input.fromSequence) return false
        if (input.toSequence !== undefined && env.streamSequence > input.toSequence) return false
        return true
      })
      const limit = input.limit ?? 100
      const page = filtered.slice(0, limit)
      const last = page[page.length - 1]
      return criticalAlertStatusPollResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        events: page,
        ...(last === undefined ? {} : { nextCursorToken: `seq:${last.streamSequence}` }),
        ...(envelopes.length === 0 ? {} : { latestSequence: envelopes[envelopes.length - 1]!.streamSequence }),
        hasMore: filtered.length > page.length,
      })
    },
    async queryCurrentStatus(
      rawInput: CriticalAlertStatusQueryInput,
    ): Promise<CriticalAlertCurrentStatusResult> {
      const input = criticalAlertStatusQueryInputSchema.parse(rawInput)
      const nowIso = now().toISOString()
      const sourceSystem = input.sourceSystem ?? 'clinmesh-internal'
      const allAlerts = extractInternalCriticalAlerts(
        options.fhir,
        { workspaceId: input.workspaceId, epoch: input.epoch },
        sourceSystem,
        input.patientId,
      )
      const alerts = input.alertId === undefined
        ? allAlerts
        : allAlerts.filter(alert => alert.alertId === input.alertId)

      return criticalAlertCurrentStatusResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        retrievedAt: nowIso,
        sourceSystem,
        data: {
          syncStatus: 'ok',
          lastHeartbeatAt: nowIso,
          alerts,
        },
      })
    },
  }
}
