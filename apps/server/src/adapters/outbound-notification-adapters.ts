import {
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto'
import {
  inboundCallbackSignatureInputSchema,
  inboundCallbackVerificationResultSchema,
  outboundNotificationDispatchResultSchema,
  patientChannelCallbackParseInputSchema,
  patientChannelCallbackParseResultSchema,
  patientChannelInboundCallbackPayloadSchema,
  patientChannelNotificationInputSchema,
  patientChannelOutboundCallInputSchema,
  type InboundCallbackSignatureInput,
  type InboundCallbackVerificationResult,
  type OutboundNotificationDispatchResult,
  type PatientChannelCallbackParseInput,
  type PatientChannelCallbackParseResult,
  type PatientChannelNotificationInput,
  type PatientChannelOutboundCallInput,
  type PatientChannelPort,
} from '@clinmesh/contracts/narrow-ports'
import { canonicalJsonHash } from '../kernel/index.ts'
import {
  ProgrammableFaultController,
  faultToSyncQueryUnknown,
} from './fault-injector.ts'

export interface ReferencePatientChannelKeyMaterial {
  readonly keyId: string
  readonly algorithm: 'ed25519' | 'hmac-sha256'
  readonly publicKey?: KeyObject | undefined
  readonly privateKey?: KeyObject | undefined
  readonly hmacSecret?: string | undefined
}

export interface ReferencePatientChannelAdapter extends PatientChannelPort {
  readonly faults: ProgrammableFaultController
  readonly defaultKeyId: string
  registerSigningKey(key: ReferencePatientChannelKeyMaterial): void
  signCallback(input: {
    readonly rawBody: string
    readonly timestampHeader?: string | undefined
    readonly keyId?: string | undefined
  }): string
  listDispatched(): readonly {
    readonly idempotencyKey: string
    readonly externalDeliveryId: string
    readonly kind: 'notification' | 'outbound-call'
    readonly deliveryState: 'queued' | 'delivered' | 'failed'
  }[]
  setDeliveryState(idempotencyKey: string, deliveryState: 'queued' | 'delivered' | 'failed'): void
}

export interface CreateReferencePatientChannelAdapterOptions {
  readonly defaultKeyId?: string | undefined
  readonly hmacSecret?: string | undefined
  readonly now?: (() => Date) | undefined
}

/**
 * Programmable reference external adapter for `patient-channel`.
 * Generates an ephemeral Ed25519 key pair by default for asymmetric callback
 * signing & verification (supporting key rotation via `keyId` and optional
 * HMAC-SHA256 keys). Never sends real notifications or phone calls.
 */
export function createReferencePatientChannelAdapter(
  options: CreateReferencePatientChannelAdapterOptions = {},
): ReferencePatientChannelAdapter {
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  const defaultKeyId = options.defaultKeyId ?? 'ref-ed25519-k1'
  const keys = new Map<string, ReferencePatientChannelKeyMaterial>()

  if (options.hmacSecret !== undefined) {
    keys.set(defaultKeyId, {
      keyId: defaultKeyId,
      algorithm: 'hmac-sha256',
      hmacSecret: options.hmacSecret,
    })
  } else {
    const pair = generateKeyPairSync('ed25519')
    keys.set(defaultKeyId, {
      keyId: defaultKeyId,
      algorithm: 'ed25519',
      publicKey: pair.publicKey,
      privateKey: pair.privateKey,
    })
  }

  const dispatched = new Map<string, {
    readonly payloadHash: string
    readonly externalDeliveryId: string
    readonly acceptedAt: string
    readonly kind: 'notification' | 'outbound-call'
    deliveryState: 'queued' | 'delivered' | 'failed'
  }>()
  let seq = 0

  const handleDispatch = (
    operation: 'sendNotification' | 'initiateOutboundCall',
    notificationId: string,
    idempotencyKey: string,
    kind: 'notification' | 'outbound-call',
    payloadHash: string,
  ): OutboundNotificationDispatchResult => {
    const existing = dispatched.get(idempotencyKey)
    if (existing !== undefined) {
      if (existing.payloadHash !== payloadHash) {
        return outboundNotificationDispatchResultSchema.parse({
          status: 'rejected',
          provider: 'external-adapter',
          notificationId,
          idempotencyKey,
          rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
          reason: '患者通道幂等键已绑定不同载荷',
          retryable: false,
        })
      }
      return outboundNotificationDispatchResultSchema.parse({
        status: 'accepted',
        provider: 'external-adapter',
        notificationId,
        idempotencyKey,
        externalDeliveryId: existing.externalDeliveryId,
        acceptedAt: existing.acceptedAt,
        deliveryState: existing.deliveryState,
        replayed: true,
      })
    }

    const fault = faults.consumeFault(operation)
    if (fault !== undefined) {
      const mapped = faultToSyncQueryUnknown(fault)
      return outboundNotificationDispatchResultSchema.parse({
        status: 'unknown',
        provider: 'external-adapter',
        notificationId,
        idempotencyKey,
        errorCode: mapped.errorCode,
        reason: mapped.reason,
        retryable: mapped.retryable,
      })
    }

    seq += 1
    const acceptedAt = now().toISOString()
    const externalDeliveryId = kind === 'notification' ? `ext-notify-${seq}` : `ext-call-${seq}`
    dispatched.set(idempotencyKey, {
      payloadHash,
      externalDeliveryId,
      acceptedAt,
      kind,
      deliveryState: 'queued',
    })
    return outboundNotificationDispatchResultSchema.parse({
      status: 'accepted',
      provider: 'external-adapter',
      notificationId,
      idempotencyKey,
      externalDeliveryId,
      acceptedAt,
      deliveryState: 'queued',
    })
  }

  return {
    portKey: 'patient-channel',
    provider: 'external-adapter',
    faults,
    defaultKeyId,
    registerSigningKey(key: ReferencePatientChannelKeyMaterial): void {
      keys.set(key.keyId, key)
    },
    signCallback(input): string {
      const key = keys.get(input.keyId ?? defaultKeyId)
      if (key === undefined) {
        throw new Error(`Unknown signing keyId "${input.keyId ?? defaultKeyId}"`)
      }
      const message = input.timestampHeader === undefined
        ? input.rawBody
        : `${input.timestampHeader}.${input.rawBody}`
      if (key.algorithm === 'hmac-sha256') {
        if (key.hmacSecret === undefined) {
          throw new Error(`Missing hmacSecret for keyId "${key.keyId}"`)
        }
        return createHmac('sha256', key.hmacSecret).update(message).digest('hex')
      }
      if (key.privateKey === undefined) {
        throw new Error(`Missing privateKey for Ed25519 keyId "${key.keyId}"`)
      }
      return cryptoSign(null, Buffer.from(message, 'utf8'), key.privateKey).toString('base64')
    },
    listDispatched() {
      return [...dispatched.entries()].map(([idempotencyKey, entry]) => ({
        idempotencyKey,
        externalDeliveryId: entry.externalDeliveryId,
        kind: entry.kind,
        deliveryState: entry.deliveryState,
      }))
    },
    setDeliveryState(idempotencyKey: string, deliveryState: 'queued' | 'delivered' | 'failed'): void {
      const existing = dispatched.get(idempotencyKey)
      if (existing === undefined) {
        throw new Error(`No dispatched patient-channel record found for idempotencyKey "${idempotencyKey}"`)
      }
      existing.deliveryState = deliveryState
    },
    async sendNotification(
      rawInput: PatientChannelNotificationInput,
    ): Promise<OutboundNotificationDispatchResult> {
      const input = patientChannelNotificationInputSchema.parse(rawInput)
      return handleDispatch(
        'sendNotification',
        input.notificationId,
        input.idempotencyKey,
        'notification',
        canonicalJsonHash({
          kind: 'notification',
          patientId: input.patientId,
          channel: input.channel,
          templateCode: input.templateCode,
          title: input.title,
          bodySummary: input.bodySummary,
          variables: input.variables ?? null,
        }),
      )
    },
    async initiateOutboundCall(
      rawInput: PatientChannelOutboundCallInput,
    ): Promise<OutboundNotificationDispatchResult> {
      const input = patientChannelOutboundCallInputSchema.parse(rawInput)
      return handleDispatch(
        'initiateOutboundCall',
        input.callId,
        input.idempotencyKey,
        'outbound-call',
        canonicalJsonHash({
          kind: 'outbound-call',
          patientId: input.patientId,
          scriptCode: input.scriptCode,
          scheduledAt: input.scheduledAt ?? null,
        }),
      )
    },
    async verifyInboundCallbackSignature(
      rawInput: InboundCallbackSignatureInput,
    ): Promise<InboundCallbackVerificationResult> {
      const input = inboundCallbackSignatureInputSchema.parse(rawInput)
      if (input.signatureHeader.trim().length === 0) {
        return inboundCallbackVerificationResultSchema.parse({
          valid: false,
          provider: 'external-adapter',
          reasonCode: 'signature-missing',
          reason: '入站回调缺少签名头',
        })
      }

      if (input.timestampHeader !== undefined) {
        const tsMs = Date.parse(input.timestampHeader)
        const maxSkewMs = (input.maxClockSkewSeconds ?? 300) * 1_000
        if (!Number.isFinite(tsMs) || Math.abs(now().getTime() - tsMs) > maxSkewMs) {
          return inboundCallbackVerificationResultSchema.parse({
            valid: false,
            provider: 'external-adapter',
            reasonCode: 'timestamp-expired',
            reason: '入站回调时间戳过期或时钟偏差超限',
          })
        }
      }

      const keyId = input.keyId ?? defaultKeyId
      const key = keys.get(keyId)
      if (key === undefined) {
        return inboundCallbackVerificationResultSchema.parse({
          valid: false,
          provider: 'external-adapter',
          reasonCode: 'unknown-key',
          reason: `未知回调验签密钥标识 "${keyId}"`,
        })
      }

      const message = input.timestampHeader === undefined
        ? input.rawBody
        : `${input.timestampHeader}.${input.rawBody}`

      let verified = false
      if (key.algorithm === 'hmac-sha256') {
        if (key.hmacSecret !== undefined) {
          const expected = createHmac('sha256', key.hmacSecret).update(message).digest('hex')
          const actualBuf = Buffer.from(input.signatureHeader.trim(), 'utf8')
          const expectedBuf = Buffer.from(expected, 'utf8')
          verified = actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)
        }
      } else if (key.publicKey !== undefined) {
        try {
          const sigBuf = Buffer.from(input.signatureHeader.trim(), 'base64')
          verified = cryptoVerify(null, Buffer.from(message, 'utf8'), key.publicKey, sigBuf)
        } catch {
          verified = false
        }
      }

      if (!verified) {
        return inboundCallbackVerificationResultSchema.parse({
          valid: false,
          provider: 'external-adapter',
          reasonCode: 'signature-invalid',
          reason: '入站回调签名校验失败',
        })
      }

      return inboundCallbackVerificationResultSchema.parse({
        valid: true,
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        verifiedAt: now().toISOString(),
        keyId,
        algorithm: key.algorithm,
      })
    },
    parseVerifiedCallback(
      rawInput: PatientChannelCallbackParseInput,
    ): PatientChannelCallbackParseResult {
      const input = patientChannelCallbackParseInputSchema.parse(rawInput)
      if (!input.verification.valid) {
        return patientChannelCallbackParseResultSchema.parse({
          status: 'rejected',
          failureKind: 'signature-invalid',
          reason: input.verification.reason,
        })
      }
      let decoded: unknown
      try {
        decoded = JSON.parse(input.rawBody)
      } catch {
        return patientChannelCallbackParseResultSchema.parse({
          status: 'rejected',
          failureKind: 'parse-error',
          reason: '回调正文不是合法 JSON',
        })
      }
      const parsed = patientChannelInboundCallbackPayloadSchema.safeParse(decoded)
      if (!parsed.success) {
        return patientChannelCallbackParseResultSchema.parse({
          status: 'rejected',
          failureKind: 'schema-invalid',
          reason: parsed.error.issues.map(issue => issue.message).join('; ') || '回调载荷不符合 schema',
        })
      }
      return patientChannelCallbackParseResultSchema.parse({
        status: 'parsed',
        payload: parsed.data,
      })
    },
  }
}
