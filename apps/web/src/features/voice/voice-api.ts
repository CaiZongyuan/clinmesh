import {
  type AmbientSession,
  VOICE_TTS_MAX_TEXT_LENGTH,
  voiceConfigResponseSchema,
  voiceSynthesisMetadataSchema,
  type VoiceConfigResponse,
  type VoiceSynthesizeRequest,
} from '@clinmesh/contracts/voice'
import { WEB_BUILD_VERSION_HEADER } from '@clinmesh/contracts/workspace-error'
import { isModuleDisabledError, markModuleDisabled } from '../../shell/module-availability.ts'
import { buildPractitionerRoleHeader } from '../../shell/page-practitioner-role.ts'
import { beginApiMutation, endApiMutation, observeServerBuildVersion } from '../../shell/web-version-sync.ts'
import { buildVoiceRequestHeaders, readVoiceSettings, type StoredVoiceSettings } from './voice-settings-storage.ts'

export class VoiceApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'VoiceApiError'
    this.code = code
    this.status = status
  }
}

async function parseErrorResponse(response: Response): Promise<VoiceApiError> {
  try {
    const json = await response.json() as { error?: { code?: unknown; message?: unknown } }
    const code = typeof json.error?.code === 'string' ? json.error.code : 'VOICE_REQUEST_FAILED'
    const message = typeof json.error?.message === 'string' ? json.error.message : `Voice request failed (${response.status})`
    const error = new VoiceApiError(code, message, response.status)
    if (isModuleDisabledError(error)) markModuleDisabled('voice')
    return error
  } catch {
    return new VoiceApiError('VOICE_REQUEST_FAILED', `Voice request failed (${response.status})`, response.status)
  }
}

export async function getVoiceConfig(
  signal?: AbortSignal,
  settings: StoredVoiceSettings = readVoiceSettings(),
): Promise<VoiceConfigResponse> {
  let serverBuild: string | null = null
  try {
    const response = await fetch('/api/voice/config', {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        ...buildPractitionerRoleHeader(),
        ...buildVoiceRequestHeaders(settings),
      },
      ...(signal === undefined ? {} : { signal }),
    })
    serverBuild = response.headers.get(WEB_BUILD_VERSION_HEADER)
    if (!response.ok) {
      throw await parseErrorResponse(response)
    }
    return voiceConfigResponseSchema.parse(await response.json())
  } finally {
    if (serverBuild !== null) observeServerBuildVersion(serverBuild)
  }
}

export async function synthesizeSpeechWav(
  request: VoiceSynthesizeRequest,
  signal?: AbortSignal,
  settings: StoredVoiceSettings = readVoiceSettings(),
): Promise<Blob> {
  let serverBuild: string | null = null
  beginApiMutation()
  try {
    const response = await fetch('/api/voice/tts', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...buildPractitionerRoleHeader(),
        ...buildVoiceRequestHeaders(settings),
      },
      body: JSON.stringify(request),
      ...(signal === undefined ? {} : { signal }),
    })
    serverBuild = response.headers.get(WEB_BUILD_VERSION_HEADER)
    if (!response.ok) {
      throw await parseErrorResponse(response)
    }
    voiceSynthesisMetadataSchema.parse({
      voice: response.headers.get('x-clinmesh-voice'),
      rate: Number(response.headers.get('x-clinmesh-voice-rate')),
      format: response.headers.get('content-type')?.split(';')[0] === 'audio/wav' ? 'wav' : undefined,
    })
    return await response.blob()
  } finally {
    endApiMutation()
    if (serverBuild !== null) observeServerBuildVersion(serverBuild)
  }
}

export function buildVoiceSttWebSocketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/voice/stt`
}

/**
 * Splits long text into natural sentence chunks under the shared synthesis limit so
 * the first sentence begins playing quickly and long replies never fail length validation.
 */
export function splitIntoSpeechChunks(
  rawText: string,
  maxChars = 360,
): string[] {
  const limit = Math.max(40, Math.min(maxChars, VOICE_TTS_MAX_TEXT_LENGTH))
  const normalized = rawText
    .replaceAll(/\r\n?/g, '\n')
    .replaceAll(/[ \t]+/g, ' ')
    .trim()
  if (normalized.length === 0) return []
  if (normalized.length <= limit) return [normalized]

  const sentences = normalized
    .split(/(?<=[。！？；.!?\n])/)
    .map(part => part.trim())
    .filter(part => part.length > 0)

  const chunks: string[] = []
  let current = ''

  const pushOversized = (segment: string) => {
    for (let offset = 0; offset < segment.length; offset += limit) {
      chunks.push(segment.slice(offset, offset + limit))
    }
  }

  for (const sentence of sentences) {
    if (sentence.length > limit) {
      if (current.length > 0) {
        chunks.push(current)
        current = ''
      }
      pushOversized(sentence)
      continue
    }
    if (current.length === 0) {
      current = sentence
    } else if (current.length + 1 + sentence.length <= limit) {
      current = `${current}${/[a-zA-Z0-9]$/.test(current) ? ' ' : ''}${sentence}`
    } else {
      chunks.push(current)
      current = sentence
    }
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export async function uploadRecording(
  { caseId, sessionId, revision }: AmbientSession, file: File, signal: AbortSignal,
) {
  const query = new URLSearchParams({ caseId, sessionId, revision: String(revision) })
  let serverBuild: string | null = null
  beginApiMutation()
  try {
    const response = await fetch('/api/voice/recording?' + query, {
      method: 'POST', credentials: 'same-origin', signal, redirect: 'error',
      headers: {
        ...buildPractitionerRoleHeader(),
        ...buildVoiceRequestHeaders(readVoiceSettings()),
        'Content-Type': 'audio/wav',
      },
      body: file,
    })
    serverBuild = response.headers.get(WEB_BUILD_VERSION_HEADER)
    if (response.status !== 204) throw await parseErrorResponse(response)
  } finally {
    endApiMutation()
    if (serverBuild !== null) observeServerBuildVersion(serverBuild)
  }
}
