import { createServer } from 'node:http'
import { once } from 'node:events'
import { getRequestListener } from '@hono/node-server'
import { onTestFinished } from 'vitest'
import { checkPatientPage, checkPrevisitPage } from '../../../scripts/verify/patient-browser.ts'

export async function patientBrowser() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => { server.close() })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('缺少测试地址')
  const origin = 'http://127.0.0.1:' + address.port
  return {
    origin,
    async upload(fetch: Parameters<typeof getRequestListener>[0], issue: () => Promise<string>, expire: () => void) {
      server.on('request', getRequestListener(fetch))
      await checkPrevisitPage(origin, issue, expire)
    },
    async check(fetch: Parameters<typeof getRequestListener>[0], issue: (otherPatient?: boolean) => Promise<string>, correct: (otherPatient?: boolean) => Promise<void>) {
      server.on('request', getRequestListener(fetch))
      await checkPatientPage(origin, issue, correct)
    },
  }
}
