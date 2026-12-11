import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { z } from 'zod'

export { default as StaffVoiceSocket } from 'ws'

const controlSchema = z.object({ mode: z.literal('2pass').optional(), wav_name: z.string().optional(), is_speaking: z.boolean().optional() })

export async function startOnPremVoiceProtocols(options: { tail?: boolean } = {}) {
  const requests: Array<{ text: string | null; speaker: string | null }> = []
  const services = { endpoints: [] as string[], starts: 0, audioFrames: 0, synthesis: 0, failSynthesis: false, requests }
  const asr = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: () => false })
  await once(asr, 'listening')
  asr.on('connection', socket => {
    let name = ''
    let emitted = false
    let audioBytes = 0
    socket.on('message', (data, binary) => {
      if (binary) {
        services.audioFrames += 1
        audioBytes += Array.isArray(data) ? data.reduce((sum, buffer) => sum + buffer.byteLength, 0) : data.byteLength
        if (!emitted && audioBytes >= 19_200) {
          emitted = true
          for (const event of [
            { mode: '2pass-online', index: 0, text: '院内口述' },
            { mode: '2pass-offline', index: 0, text: '院内口述。', timestamp: '[[0,600]]' },
            ...(options.tail === false ? [] : [{ mode: '2pass-online', index: 1, text: '未定稿尾句' }]),
          ]) socket.send(JSON.stringify({ ...event, wav_name: name, is_final: false }))
        }
        return
      }
      const control = controlSchema.parse(JSON.parse(String(data)))
      if (control.mode === '2pass') { services.starts += 1; name = control.wav_name! }
      if (control.is_speaking === false) socket.send(JSON.stringify({ wav_name: name, text: '', is_final: true }))
    })
  })
  const tts = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += String(chunk)
    const form = new URLSearchParams(body)
    if (req.url !== '/inference_sft' || form.get('spk_id') !== '中文女' || !form.get('tts_text')) { res.writeHead(400); res.end(); return }
    services.synthesis += 1
    requests.push({ text: form.get('tts_text'), speaker: form.get('spk_id') })
    res.writeHead(services.failSynthesis ? 500 : 200, { 'Content-Type': 'application/octet-stream' })
    res.end(Buffer.alloc(44_100))
  })
  tts.listen(0, '127.0.0.1')
  await once(tts, 'listening')
  services.endpoints = [`asr=ws://127.0.0.1:${(asr.address() as AddressInfo).port}`, `tts=http://127.0.0.1:${(tts.address() as AddressInfo).port}/inference_sft`]
  return Object.assign(services, {
    async close() {
      for (const socket of asr.clients) socket.terminate()
      await new Promise<void>(resolve => asr.close(() => resolve()))
      tts.closeAllConnections()
      await new Promise<void>(resolve => tts.close(() => resolve()))
    },
  })
}
