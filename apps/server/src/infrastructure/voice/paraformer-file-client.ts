import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { VoiceServiceError, type ResolvedBailianCredentials } from './bailian-voice-config.ts'

const api = 'https://dashscope.aliyuncs.com/api/v1'
const model = 'paraformer-v2'
const field = z.string().min(1).max(8192)
const policySchema = z.object({ data: z.object({
  upload_host: field.regex(/^https:\/\/dashscope-file-[a-z0-9-]+\.oss-cn-beijing\.aliyuncs\.com\/?$/),
  upload_dir: field.regex(/^dashscope-instant\/[a-zA-Z0-9_/-]+$/),
  oss_access_key_id: field, signature: field, policy: field,
  x_oss_object_acl: z.literal('private'), x_oss_forbid_overwrite: z.literal('true'),
}) })
const submitted = z.object({ output: z.object({ task_id: field.regex(/^[a-zA-Z0-9-]{1,128}$/) }) })
const progress = z.object({ output: z.object({
  task_status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED']),
  results: z.unknown(),
}) })
const completed = z.tuple([z.object({
  subtask_status: z.literal('SUCCEEDED'),
  transcription_url: field.regex(/^https:\/\/dashscope-result-bj\.oss-cn-beijing\.aliyuncs\.com\//),
})])
const transcript = z.object({ transcripts: z.tuple([z.object({ text: z.string().trim().min(1).max(4096) })]) })

async function json(response: Response): Promise<unknown> {
  if (!response.body) throw new Error()
  const chunks: Uint8Array[] = []
  let bytes = 0
  const reader = response.body.getReader()
  for (;;) {
    const { value: chunk, done } = await reader.read()
    if (done) break
    bytes += chunk.length
    if (bytes > 512 * 1024) {
      await reader.cancel()
      throw new Error()
    }
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

export async function transcribeRecording(
  wav: ArrayBuffer,
  credentials: ResolvedBailianCredentials,
  cancel: AbortSignal,
  check: () => void,
  modelOverride?: string | undefined,
) {
  const activeModel = modelOverride && /^[A-Za-z0-9._-]{1,64}$/.test(modelOverride.trim())
    ? modelOverride.trim()
    : model
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(60_000)])
  const headers = {
    Authorization: 'Bearer ' + credentials.token,
    ...(credentials.workspace ? { 'X-DashScope-WorkSpace': credentials.workspace } : {}),
  }
  const request = async (url: string, init: RequestInit = {}) => {
    signal.throwIfAborted()
    check()
    const response = await fetch(url, { ...init, redirect: 'error', signal })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error()
    }
    return response
  }
  try {
    const { data } = policySchema.parse(await json(await request(api + '/uploads?action=getPolicy&model=' + encodeURIComponent(activeModel), { headers })))
    const filename = randomUUID() + '.wav'
    const key = data.upload_dir + '/' + filename
    const form = new FormData()
    form.set('OSSAccessKeyId', data.oss_access_key_id)
    form.set('Signature', data.signature)
    form.set('policy', data.policy)
    form.set('x-oss-object-acl', data.x_oss_object_acl)
    form.set('x-oss-forbid-overwrite', data.x_oss_forbid_overwrite)
    form.set('key', key)
    form.set('success_action_status', '200')
    form.set('file', new Blob([wav], { type: 'audio/wav' }), filename)
    await (await request(data.upload_host, { method: 'POST', body: form })).body?.cancel()
    const task = submitted.parse(await json(await request(api + '/services/audio/asr/transcription', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'X-DashScope-Async': 'enable', 'X-DashScope-OssResourceResolve': 'enable' },
      body: JSON.stringify({ model: activeModel, input: { file_urls: ['oss://' + key] }, parameters: { channel_id: [0] } }),
    })))
    for (;;) {
      const { output } = progress.parse(await json(await request(api + '/tasks/' + task.output.task_id, { headers })))
      if (output.task_status === 'SUCCEEDED') {
        const [result] = completed.parse(output.results)
        const { transcripts } = transcript.parse(await json(await request(result.transcription_url)))
        signal.throwIfAborted()
        check()
        return transcripts[0].text
      }
      await wait(1500, undefined, { signal })
    }
  } catch {
    if (cancel.aborted) throw new VoiceServiceError('VOICE_SESSION_ABORTED', '听写授权失效')
    if (signal.aborted) throw new VoiceServiceError('VOICE_UPSTREAM_TIMEOUT', '录音转写超时')
    throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', '录音转写失败')
  }
}
