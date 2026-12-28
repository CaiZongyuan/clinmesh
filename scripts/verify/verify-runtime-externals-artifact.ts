import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const MINIMAL_ONE_PAGE_PDF = Buffer.from(
  '%PDF-1.4\n'
  + '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
  + '2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n'
  + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>endobj\n'
  + 'xref\n0 4\n'
  + '0000000000 65535 f \n'
  + '0000000009 00000 n \n'
  + '0000000052 00000 n \n'
  + '0000000101 00000 n \n'
  + 'trailer<</Size 4/Root 1 0 R>>\n'
  + 'startxref\n169\n%%EOF\n',
  'utf8',
)

function generateEphemeralIpCert(dir: string, ip: string): { key: string; cert: string; certPath: string } {
  const keyPath = join(dir, 'h2-key.pem')
  const certPath = join(dir, 'h2-cert.pem')
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '2',
    '-subj',
    `/CN=${ip}`,
    '-addext',
    `subjectAltName=IP:${ip}`,
  ], { stdio: 'ignore' })
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
    certPath,
  }
}

/**
 * 在无源码树访问的隔离目录中，直接执行生产构建产物并验证 4 类曾因内联打包而失效的外置运行时能力：
 * 1. 通过真实生产 `dist/runtime.js` + `NODE_USE_ENV_PROXY=1` 经 HTTP CONNECT 代理访问纯 HTTP/2 TLS 上游（验证外置 `undici` + `node:http2`）；
 * 2. 通过外置 `pdfjs-dist/legacy/build/pdf.mjs` 完整校验 1 页 PDF（验证配套 `pdf.worker.mjs` 可加载）；
 * 3. 通过外置 `@cornerstonejs/codec-openjpeg/decodewasmjs` 初始化 WASM 解码器；
 * 4. 直接加载生产 `dist/drg-rules-prepare.js` 验证无 `__filename`/`require` ESM 崩溃。
 */
export async function verifyBuiltRuntimeExternals(rootDir: string): Promise<void> {
  const isolated = mkdtempSync(join(tmpdir(), 'clinmesh-artifact-externals-'))
  const openSockets = new Set<net.Socket>()
  let h2Server: http2.Http2SecureServer | undefined
  let proxyServer: http.Server | undefined

  try {
    const dist = join(isolated, 'dist')
    cpSync(resolve(rootDir, 'apps/server/dist'), dist, { recursive: true })
    writeFileSync(join(isolated, 'package.json'), '{"type":"module"}\n', 'utf8')
    symlinkSync(resolve(rootDir, 'apps/server/node_modules'), join(isolated, 'node_modules'), 'dir')

    const preload = join(isolated, 'forbid-source.mjs')
    writeFileSync(
      preload,
      `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith(${JSON.stringify('file://' + rootDir + '/')}) && /\\/(?:apps|packages)\\/[^/]+\\/src\\//.test(result.url)) {
      throw new Error('ARTIFACT_SOURCE_IMPORT_FORBIDDEN:' + result.url);
    }
    return result;
  },
});\n`,
      'utf8',
    )

    // 1. 纯 HTTP/2 TLS 上游（allowHTTP1: false）+ 本地 HTTP CONNECT 代理
    const publicIp = '93.184.216.34'
    const tlsCert = generateEphemeralIpCert(isolated, publicIp)
    let h2Requests = 0
    h2Server = http2.createSecureServer({ key: tlsCert.key, cert: tlsCert.cert, allowHTTP1: false })
    h2Server.on('stream', (stream: http2.ServerHttp2Stream) => {
      h2Requests += 1
      stream.respond({ ':status': 200, 'content-type': 'text/event-stream' })
      stream.end(
        `data: ${JSON.stringify({
          id: 'chatcmpl-prod-h2-smoke',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'synthetic-h2-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }],
        })}\n\n`
        + `data: ${JSON.stringify({
          id: 'chatcmpl-prod-h2-smoke',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'synthetic-h2-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
        })}\n\n`
        + 'data: [DONE]\n\n',
      )
    })
    await new Promise<void>(resolveListen => h2Server!.listen(0, '127.0.0.1', () => resolveListen()))
    const h2Port = (h2Server.address() as AddressInfo).port

    const proxyTargets: string[] = []
    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405)
      res.end('CONNECT only')
    })
    proxyServer.on('connect', (req, clientSocket, head) => {
      const socket = clientSocket as net.Socket
      openSockets.add(socket)
      socket.once('close', () => openSockets.delete(socket))
      const target = req.url ?? ''
      proxyTargets.push(target)
      if (target !== `${publicIp}:${h2Port}`) {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        socket.end()
        return
      }
      const upstream = net.connect(h2Port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      openSockets.add(upstream)
      upstream.once('close', () => openSockets.delete(upstream))
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
    })
    await new Promise<void>(resolveListen => proxyServer!.listen(0, '127.0.0.1', () => resolveListen()))
    const proxyPort = (proxyServer.address() as AddressInfo).port

    // 2. 在隔离进程中通过真实生产 dist/runtime.js 跑通：
    //    - POST /api/agents/providers/test 经环境代理访问 HTTP/2 上游
    //    - pdfjs-dist 校验最小 1 页 PDF
    //    - @cornerstonejs/codec-openjpeg/decodewasmjs 初始化 WASM
    const smokeScript = join(isolated, 'smoke-runtime-externals.mjs')
    const pdfBase64 = MINIMAL_ONE_PAGE_PDF.toString('base64')
    writeFileSync(
      smokeScript,
      `import assert from 'node:assert/strict';
import { createClinMeshRuntime } from './dist/runtime.js';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import openJpegFactory from '@cornerstonejs/codec-openjpeg/decodewasmjs';

const origin = 'http://localhost';
const password = 'Synthetic-Artifact-H2-2026!';
const runtime = await createClinMeshRuntime({
  authBaseUrl: origin,
  authSecret: 'synthetic-artifact-h2-auth-secret-at-least-32-chars',
  cursorSecret: 'synthetic-artifact-h2-cursor-secret-at-least-32-chars',
  databasePath: ':memory:',
  databaseSynchronous: 'NORMAL',
  demoPassword: password,
  migrationMode: 'apply',
  skipStartupExamVerification: true,
  trustedOrigins: [origin],
  dataGovernance: { runtimeDataDir: './runtime-data', syncOnBoot: false },
});
try {
  const login = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password }),
  });
  assert.equal(login.status, 200, 'doctor login failed');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const ctxRes = await runtime.app.request('/api/auth/context', { headers: { cookie } });
  assert.equal(ctxRes.status, 200, 'auth context failed');
  const ctxBody = await ctxRes.json();
  const roleId = ctxBody.actor?.practitionerRoleId;
  assert.ok(roleId, 'missing doctor practitionerRoleId');
  const probe = await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin,
      'x-clinmesh-practitioner-role': roleId,
      'x-clinmesh-llm-api-key': 'sk-synthetic-h2-probe-key',
    },
    body: JSON.stringify({
      mode: 'live',
      provider: 'openai-compatible',
      baseUrl: 'https://${publicIp}:${h2Port}/v1',
      modelId: 'synthetic-h2-model',
    }),
  });
  const probeText = await probe.text();
  assert.equal(probe.status, 200, 'provider connection test HTTP status mismatch: ' + probeText);
  const body = JSON.parse(probeText);
  assert.equal(body.ok, true, 'provider connection test over HTTP/2 proxy failed: ' + JSON.stringify(body));
} finally {
  await runtime.close();
}

const pdfBytes = Buffer.from(${JSON.stringify(pdfBase64)}, 'base64');
const pdfTask = getDocument({ data: Uint8Array.from(pdfBytes), useWorkerFetch: false, stopAtErrors: true, verbosity: 0 });
try {
  const pdf = await pdfTask.promise;
  assert.equal(pdf.numPages, 1, 'expected 1-page PDF');
  await pdf.getPage(1);
} finally {
  await pdfTask.destroy();
}

const openjpeg = await openJpegFactory();
assert.equal(typeof openjpeg.J2KDecoder, 'function', 'openjpeg J2KDecoder missing');
`,
      'utf8',
    )

    const smokeResult = await new Promise<{
      readonly status: number | null
      readonly stdout: string
      readonly stderr: string
      readonly error?: Error | undefined
    }>((resolveSpawn) => {
      const child = spawn(process.execPath, ['--import', preload, smokeScript], {
        cwd: isolated,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          NODE_PATH: '',
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
          NO_PROXY: 'localhost,127.0.0.1',
          NODE_EXTRA_CA_CERTS: tlsCert.certPath,
        },
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        resolveSpawn({ status: null, stdout, stderr, error: new Error('runtime externals smoke timed out') })
      }, 45_000)
      child.stdout?.on('data', chunk => { stdout += String(chunk) })
      child.stderr?.on('data', chunk => { stderr += String(chunk) })
      child.once('error', error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveSpawn({ status: null, stdout, stderr, error })
      })
      child.once('exit', code => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveSpawn({ status: code, stdout, stderr })
      })
    })
    if (smokeResult.error !== undefined || smokeResult.status !== 0) {
      throw new Error(
        `隔离生产外置依赖冒烟失败（status=${smokeResult.status}）：${smokeResult.error?.message ?? ''}\n${smokeResult.stdout}\n${smokeResult.stderr}`,
      )
    }
    if (proxyTargets.length === 0 || h2Requests === 0) {
      throw new Error(`生产 HTTP/2 代理冒烟未经过本地代理与 HTTP/2 上游（proxyTargets=${proxyTargets.length}, h2Requests=${h2Requests}）`)
    }

    // 3. 验证 dist/drg-rules-prepare.js 可正常作为 ESM CLI 启动到参数解析（不再因内联 typescript 抛 __filename/require ReferenceError）
    const drgCliResult = spawnSync(
      process.execPath,
      ['--import', preload, join(dist, 'drg-rules-prepare.js'), '--unknown-smoke-flag'],
      {
        cwd: isolated,
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          NODE_PATH: '',
        },
      },
    )
    const combined = `${drgCliResult.stdout}\n${drgCliResult.stderr}`
    if (!combined.includes('ERR_PARSE_ARGS_UNKNOWN_OPTION')) {
      throw new Error(`dist/drg-rules-prepare.js 未正常到达 CLI 参数解析阶段：\n${combined}`)
    }
  } finally {
    for (const sock of openSockets) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    if (proxyServer !== undefined) {
      await new Promise<void>(resolveClose => proxyServer!.close(() => resolveClose()))
    }
    if (h2Server !== undefined) {
      await new Promise<void>(resolveClose => h2Server!.close(() => resolveClose()))
    }
    rmSync(isolated, { force: true, recursive: true })
  }
}
