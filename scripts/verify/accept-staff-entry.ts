import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function acceptStaffEntry(webRoot?: string) {
  const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli')
  execFileSync(process.execPath, [playwright, 'test', '--project=web', '--workers=1', '--grep=@staff-entry-budget'], {
    env: webRoot ? { ...process.env, CLINMESH_E2E_WEB_ROOT: webRoot } : process.env,
    stdio: 'inherit',
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  acceptStaffEntry()
}
