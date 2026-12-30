import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOWED_CROSS_MODULE_FOREIGN_KEY_TARGET_OWNERS,
  LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST,
  LEGACY_SCENARIO_EPOCH_STATE_SQL_ALLOWLIST,
  LEGACY_WORLD_IMPORT_ALLOWLIST,
  OPTIONAL_SERVER_MODULES,
  SANDBOX_ONLY_SERVER_MODULES,
  SCENARIO_EPOCH_STATE_OWNER_FILES,
  WEB_PLUGIN_IDS,
  extractSqlTableReferences,
  matchForbiddenHospitalProtocolDependency,
  verifyPackageBoundaries,
} from './verify-package-boundaries.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

const tempDirs: string[] = []

function createFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-boundaries-'))
  tempDirs.push(dir)
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, relPath)
    mkdirSync(dirname(absPath), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('verifyPackageBoundaries', () => {
  it('内核只允许直接访问登记给内核的表，拒绝跨模块读取、写入和未知表', () => {
    const fixture = createFixture({
      'apps/server/src/kernel/clock-calibration.ts': `
        const reports = 'SELECT content_json FROM fhir_resource'
        const events = 'SELECT arrived_at FROM outpatient_case UNION ALL SELECT signed_at FROM prescription'
        const advance = 'INSERT INTO coronary_time_advance (minutes) VALUES (?)'
        const unknown = 'UPDATE unregistered_event SET occurred_at = ?'
      `,
    })
    const errors = verifyPackageBoundaries(fixture).errors
    expect(errors).toHaveLength(4)
    for (const table of ['outpatient_case', 'prescription', 'coronary_time_advance', 'unregistered_event']) {
      expect(errors).toContainEqual(expect.stringContaining('kernel (L0) must not directly query table "' + table + '"'))
    }
  })

  it('运行时拒绝作者构建签名及源码审计入口，离线作者可复用只读运行时', () => {
    const fixture = createFixture({
      'apps/server/src/disease-pack-author.ts': "import { verify } from './modules/clinical-evidence/index.ts'\nexport const author = verify\n",
      'apps/server/src/disease-pack-check.ts': 'export const check = 1\n',
      'apps/server/src/disease-pack-repository-exam.ts': 'export const scan = 1\n',
      'apps/server/src/runtime.ts': "import { author } from './disease-pack-author.ts'\nexport { check } from './disease-pack-check.ts'\nexport async function bad() { return import('./disease-pack-repository-exam.ts') }\n",
      'apps/server/src/modules/clinical-evidence/index.ts': 'export const verify = 1\n',
    })
    const errors = verifyPackageBoundaries(fixture).errors
    expect(errors.filter(error => error.includes('authoring or repository-only'))).toHaveLength(3)
    expect(errors.some(error => error.startsWith('apps/server/src/disease-pack-author.ts:'))).toBe(false)
  })

  it('passes against the real ClinMesh repository with zero violations', () => {
    const result = verifyPackageBoundaries(REPO_ROOT)
    expect(result.errors).toEqual([])
    expect(result.checkedFiles).toBeGreaterThan(0)
  }, 45_000)

  it('passes on a valid modular monolith and package layout (including non-module server files and prose strings)', () => {
    const fixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE workspace (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE user (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE charge_record (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE inpatient_drg_review (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE outpatient_case (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE session (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE legacy_temp (id TEXT PRIMARY KEY) STRICT;',
        'DROP TABLE legacy_temp;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [
  { prefix: 'pi_', owner: 'agent-runtime', subModule: 'pi-durable', runtimeCreated: true },
] as const

export const TABLE_OWNERSHIP_MANIFEST = {
  workspace: { owner: 'kernel' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
  user: { owner: 'identity' },
  session: { owner: 'identity' },
  charge_record: { owner: 'billing' },
  inpatient_drg_review: { owner: 'billing', subModule: 'drg-cn' },
  outpatient_case: { owner: 'outpatient' },
} as const
`,
      'apps/server/src/kernel/unit.ts': `
export interface Unit { readonly id: string }
`,
      'apps/server/src/modules/identity/ports.ts': `
export interface IdentityPort { verify(id: string): boolean }
`,
      'apps/server/src/modules/identity/index.ts': `
export type { IdentityPort } from './ports.ts'
`,
      'apps/server/src/modules/identity/infra/user-repo.ts': `
export function findUserSql(): string {
  return 'SELECT id FROM user WHERE id = ?'
}
`,
      'apps/server/src/modules/billing/ports.ts': `
export interface BillingPort { charge(amountFen: number): void }
`,
      'apps/server/src/modules/billing/domain/calc.ts': `
// Comments mentioning process.env or SELECT * FROM user must be ignored.
export const uiHelpA = 'Select item from user'
export const uiHelpB = 'Please update session state'
export const uiHelpC = 'Update user set to active'
export const uiHelpD = 'Insert into user profile'
export const uiHelpE = 'Cannot delete from user settings'
export function addFen(a: number, b: number): number { return a + b }
`,
      'apps/server/src/modules/billing/infra/charge-repo.ts': `
export function findChargeSql(): string {
  return \`
    WITH recent_charges AS (
      SELECT id FROM charge_record
    )
    SELECT id FROM recent_charges
  \`
}
`,
      'apps/server/src/modules/billing/index.ts': `
export type { BillingPort } from './ports.ts'
`,
      'apps/server/src/modules/drg-cn/infra/drg-repo.ts': `
export function findDrgSql(): string {
  return 'SELECT id FROM inpatient_drg_review WHERE id = ?'
}
`,
      'apps/server/src/modules/outpatient/application/visit.ts': `
import type { Unit } from '../../../kernel/unit.ts'
import type { IdentityPort } from '../../identity/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
export type VisitDeps = { unit: Unit; identity: IdentityPort; billing: BillingPort }
`,
      'apps/server/src/modules/outpatient/index.ts': `
export type { VisitDeps } from './application/visit.ts'
`,
      'apps/server/src/modules/case-simulation/application/sim.ts': `
import type { VisitDeps } from '../../outpatient/index.ts'
export type SimDeps = { visit: VisitDeps }
`,
      'apps/server/src/modules/case-simulation/index.ts': `
export type { SimDeps } from './application/sim.ts'
`,
      'apps/server/src/modules/agent-runtime/ports.ts': `
export interface AgentRuntimePort { run(): void }
`,
      'apps/server/src/modules/agent-runtime/application/agent.ts': `
import type { VisitDeps } from '../../outpatient/index.ts'
export type AgentDeps = { visit: VisitDeps }
`,
      'apps/server/src/modules/agent-mirage/application/mirage.ts': `
import type { AgentRuntimePort } from '../../agent-runtime/ports.ts'
import type { SimDeps } from '../../case-simulation/index.ts'
export type MirageDeps = { runtime: AgentRuntimePort; sim: SimDeps }
`,
      'apps/server/src/app.ts': `
import type { BillingPort } from './modules/billing/index.ts'
import type { IdentityPort } from './modules/identity/ports.ts'
export type AppDeps = { billing: BillingPort; identity: IdentityPort }
`,
      'packages/data-foundation/src/catalog.ts': `
import type { SomeContract } from '@clinmesh/contracts/his'
export type CatalogEntry = SomeContract
`,
      'packages/agent-mirage/src/vfs.ts': `
import type { SomeContract } from '@clinmesh/contracts/his'
export type VfsNode = { contract: SomeContract }
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors).toEqual([])
    expect(result.checkedFiles).toBeGreaterThanOrEqual(18)
  })

  it('rejects cross-module deep imports (static, export-from, dynamic import, import type, ImportTypeNode) and same-layer index imports across L1..L4', () => {
    const fixture = createFixture({
      'apps/server/src/modules/identity/index.ts': 'export const idApi = 1\n',
      'apps/server/src/modules/hospital-catalog/application/cat.ts': `
import { idApi } from '../../identity/index.ts'
export const usesL1Index = idApi
`,
      'apps/server/src/modules/billing/infra/repo.ts': 'export const repo = 1\nexport interface RepoRow { id: string }\n',
      'apps/server/src/modules/billing/domain/calc.ts': 'export const calc = 2\n',
      'apps/server/src/modules/billing/application/internal.ts': 'export interface Secret { x: number }\n',
      'apps/server/src/modules/billing/index.ts': 'export const api = 3\n',
      'apps/server/src/modules/outpatient/application/service.ts': `
import { repo } from '../../billing/infra/repo.ts'
import type { Secret } from '../../billing/application/internal.ts'
export { calc } from '../../billing/domain/calc.ts'
import { api } from '../../billing/index.ts'
export type InlineDeep = import('../../billing/infra/repo.ts').RepoRow
export async function lazy(): Promise<unknown> {
  return import('../../billing/infra/repo.ts')
}
export type Uses = [typeof repo, Secret, typeof api, InlineDeep]
`,
      'apps/server/src/modules/agent-runtime/index.ts': 'export const agentApi = 4\n',
      'apps/server/src/modules/agent-mirage/application/mirage.ts': `
import { agentApi } from '../../agent-runtime/index.ts'
export const usesL4Index = agentApi
`,
    })

    const result = verifyPackageBoundaries(fixture)
    // static, dynamic, and ImportTypeNode deep imports into billing/infra/repo.ts
    expect(result.errors.filter(e => e.includes('billing/infra/repo.ts')).length).toBe(3)
    expect(result.errors.some(e => e.includes('deep import') && e.includes('billing/application/internal.ts'))).toBe(true)
    expect(result.errors.some(e => e.includes('deep import') && e.includes('billing/domain/calc.ts'))).toBe(true)
    // Same-layer index.ts forbidden across L1, L2, and L4
    expect(result.errors.some(e => e.includes('same-layer L1 import') && e.includes('ports.ts'))).toBe(true)
    expect(result.errors.some(e => e.includes('same-layer L2 import') && e.includes('ports.ts'))).toBe(true)
    expect(result.errors.some(e => e.includes('same-layer L4 import') && e.includes('ports.ts'))).toBe(true)
  })

  it('rejects deep imports into modules/<X>/** from non-module server files (app.ts, runtime.ts, composition/**) and forbids files in retired application/**', () => {
    const fixture = createFixture({
      'apps/server/src/modules/billing/infra/repo.ts': 'export const secretRepo = 1\n',
      'apps/server/src/modules/billing/domain/rules.ts': 'export type SecretRule = string\n',
      'apps/server/src/app.ts': `
import { secretRepo } from './modules/billing/infra/repo.ts'
export const a = secretRepo
`,
      'apps/server/src/runtime.ts': `
export type R = import('./modules/billing/domain/rules.ts').SecretRule
`,
      'apps/server/src/composition/legacy-adapter.ts': `
import { secretRepo } from '../modules/billing/infra/repo.ts'
export const c = secretRepo
`,
      'apps/server/src/application/retired-service.ts': `
export const retired = 1
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.startsWith('apps/server/src/app.ts') && e.includes('billing/infra/repo.ts'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('apps/server/src/runtime.ts') && e.includes('billing/domain/rules.ts'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('apps/server/src/composition/legacy-adapter.ts') && e.includes('billing/infra/repo.ts'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('apps/server/src/application/retired-service.ts') && e.includes('retired'))).toBe(true)
  })

  it('rejects kernel importing modules and upward layer imports', () => {
    const fixture = createFixture({
      'apps/server/src/kernel/bad-kernel.ts': `
import { idApi } from '../modules/identity/index.ts'
export const x = idApi
`,
      'apps/server/src/modules/identity/index.ts': `
import type { BillingPort } from '../billing/ports.ts'
export const idApi = 1
export type BadUpward = BillingPort
`,
      'apps/server/src/modules/billing/ports.ts': `
import type { SimPort } from '../case-simulation/ports.ts'
export interface BillingPort { sim: SimPort }
`,
      'apps/server/src/modules/case-simulation/ports.ts': `
import type { AgentPort } from '../agent-runtime/ports.ts'
export interface SimPort { agent: AgentPort }
`,
      'apps/server/src/modules/agent-runtime/ports.ts': `
export interface AgentPort { run(): void }
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.includes('kernel (L0) must not import from server modules'))).toBe(true)
    expect(result.errors.some(e => e.includes('"identity" L1 -> "billing" L2'))).toBe(true)
    expect(result.errors.some(e => e.includes('"billing" L2 -> "case-simulation" L3'))).toBe(true)
    expect(result.errors.some(e => e.includes('"case-simulation" L3 -> "agent-runtime" L4'))).toBe(true)
  })

  it('detects cross-module cycles, intra-module file cycles, and kernel file cycles', () => {
    const fixture = createFixture({
      'apps/server/src/kernel/a.ts': `import { b } from './b.ts'\nexport const a = b\n`,
      'apps/server/src/kernel/b.ts': `import { a } from './a.ts'\nexport const b = a\n`,
      'apps/server/src/modules/billing/ports.ts': `
import type { OutpatientPort } from '../outpatient/ports.ts'
export interface BillingPort { o: OutpatientPort }
`,
      'apps/server/src/modules/outpatient/ports.ts': `
import type { BillingPort } from '../billing/ports.ts'
export interface OutpatientPort { b: BillingPort }
`,
      'apps/server/src/modules/inpatient/application/one.ts': `
import { two } from './two.ts'
export const one = () => two()
`,
      'apps/server/src/modules/inpatient/application/two.ts': `
import { one } from './one.ts'
export const two = () => one()
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.includes('cyclic dependency across server modules'))).toBe(true)
    expect(result.errors.some(e => e.includes('modules/inpatient: cyclic file dependency inside module'))).toBe(true)
    expect(result.errors.some(e => e.includes('kernel: cyclic file dependency inside kernel'))).toBe(true)
  })

  it('enforces pure domain/ rules including ImportTypeNode and indirect env access', () => {
    const fixture = createFixture({
      'apps/server/src/infrastructure/sqlite/database.ts': 'export class ClinMeshDatabase {}\n',
      'apps/server/src/modules/billing/domain/impure.ts': `
import { Hono } from 'hono'
import React from 'react'
import Database from 'better-sqlite3'
import { sqliteTable } from 'drizzle-orm/sqlite-core'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { ClinMeshDatabase } from '../../../infrastructure/sqlite/database.ts'

export type InlineHono = import('hono').Context
export const envA = process.env.SECRET
export const envB = import.meta.env.MODE
export const envC = process['env'].SECRET
export const envD = globalThis.process.env.SECRET
export const envE = globalThis['process']['env'].SECRET
export const refs = [Hono, React, Database, sqliteTable, readFileSync, process, ClinMeshDatabase]
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.filter(e => e.includes('"hono"')).length).toBe(2)
    expect(result.errors.some(e => e.includes('"react"'))).toBe(true)
    expect(result.errors.some(e => e.includes('"better-sqlite3"'))).toBe(true)
    expect(result.errors.some(e => e.includes('"drizzle-orm/sqlite-core"'))).toBe(true)
    expect(result.errors.some(e => e.includes('"node:fs"'))).toBe(true)
    expect(result.errors.some(e => e.includes('"node:process"'))).toBe(true)
    expect(result.errors.some(e => e.includes('infrastructure/sqlite/database.ts'))).toBe(true)
    expect(result.errors.some(e => e.includes('"process.env"'))).toBe(true)
    expect(result.errors.some(e => e.includes('"import.meta.env"'))).toBe(true)
    expect(result.errors.some(e => e.includes(`"process['env']"`))).toBe(true)
    expect(result.errors.some(e => e.includes('"globalThis.process.env"'))).toBe(true)
    expect(result.errors.some(e => e.includes(`"globalThis['process']['env']"`))).toBe(true)
  })

  it('enforces package rules for contracts, core, ontology, ui, data-foundation, and agent-mirage (including ImportTypeNode)', () => {
    const fixture = createFixture({
      'apps/server/src/runtime.ts': 'export const runtime = 1\n',
      'packages/contracts/src/bad.ts': `
export type BadHono = import('hono').Context
export type BadServer = import('@clinmesh/server').Runtime
export const loc = window.location.href
export const envIndirect = globalThis.process.env.FOO
`,
      'packages/core/src/bad.ts': `
import type { Server } from '@clinmesh/server'
export type S = Server
`,
      'packages/ontology/src/bad.ts': `
import { calc } from '@clinmesh/core/calc'
import type { Server } from '@clinmesh/server'
export const x = calc
export type S = Server
`,
      'packages/ui/src/bad.ts': `
import { something } from '@clinmesh/core/something'
export const x = something
`,
      'packages/data-foundation/src/bad.ts': `
import React from 'react'
import { Hono } from 'hono'
import { runtime } from '../../../apps/server/src/runtime.ts'
export const bad = [React, Hono, runtime]
`,
      'packages/agent-mirage/src/bad.ts': `
import { Hono } from 'hono'
import Database from 'better-sqlite3'
import { Button } from '@clinmesh/ui'
import { DataCatalogStore } from '@clinmesh/data-foundation'
import type { CatalogAssetRecord } from '@clinmesh/data-foundation/catalog'
import { runtime } from '../../../apps/server/src/runtime.ts'
export const bad = [Hono, Database, Button, DataCatalogStore, runtime]
export type BadCatalog = CatalogAssetRecord
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.startsWith('packages/contracts/src/bad.ts') && e.includes('"hono"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/contracts/src/bad.ts') && e.includes('"@clinmesh/server"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/contracts/src/bad.ts') && e.includes('"window"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/contracts/src/bad.ts') && e.includes('"globalThis.process.env"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/core/src/bad.ts') && e.includes('"@clinmesh/server"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/ontology/src/bad.ts') && e.includes('@clinmesh/core'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/ontology/src/bad.ts') && e.includes('"@clinmesh/server"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/ui/src/bad.ts') && e.includes('@clinmesh/core'))).toBe(true)
    expect(result.errors.filter(e => e.startsWith('packages/data-foundation/src/bad.ts')).length).toBe(3)
    expect(result.errors.filter(e => e.startsWith('packages/agent-mirage/src/bad.ts')).length).toBe(6)
    expect(result.errors.some(e => e.startsWith('packages/agent-mirage/src/bad.ts') && e.includes('"better-sqlite3"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/agent-mirage/src/bad.ts') && e.includes('"@clinmesh/data-foundation"'))).toBe(true)
    expect(result.errors.some(e => e.startsWith('packages/agent-mirage/src/bad.ts') && e.includes('"@clinmesh/data-foundation/catalog"'))).toBe(true)
  })

  it('rejects cross-module SQL (including concat, comma-joins, aliased UPDATE, DDL) and SQL outside infra/', () => {
    const fixture = createFixture({
      'apps/server/src/modules/billing/infra/bad-repo.ts': `
export const q1 = 'SELECT * ' + 'FROM outpatient_case WHERE case_id = ?'
export const q2 = 'SELECT a.id FROM charge_record a, registration b WHERE a.id = b.id'
export const q3 = 'UPDATE outpatient_case oc SET oc.status = ? WHERE oc.case_id = ?'
export const q4 = 'ALTER TABLE outbox_event ADD COLUMN extra TEXT'
export const q5 = 'DROP TABLE IF EXISTS pi_durable_state'
export const q6 = 'CREATE TABLE triage_record (id TEXT PRIMARY KEY)'
`,
      'apps/server/src/modules/billing/application/bad-service.ts': `
export const q7 = 'INSERT INTO charge_record (id) VALUES (?)'
`,
      'apps/server/src/modules/billing/http/bad-routes.ts': `
export const q8 = 'DELETE FROM charge_record WHERE id = ?'
`,
      'apps/server/src/modules/outpatient/infra/leak-truth.ts': `
export const q9 = 'SELECT * FROM synthetic_case_truth WHERE case_id = ?'
export const q10 = 'SELECT * FROM scenario_hidden_fact WHERE case_id = ?'
`,
      'apps/server/src/modules/case-simulation/application/leak-app.ts': `
export const q11 = 'SELECT * FROM synthetic_case_truth WHERE case_id = ?'
`,
      'apps/server/src/modules/case-simulation/infra/allowed-truth.ts': `
export const q12 = 'SELECT * FROM synthetic_case_truth WHERE case_id = ?'
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.includes('bad-repo.ts') && e.includes('"outpatient_case"') && e.includes('"outpatient"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-repo.ts') && e.includes('"registration"') && e.includes('"outpatient"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-repo.ts') && e.includes('"outbox_event"') && e.includes('"kernel"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-repo.ts') && e.includes('"pi_durable_state"') && e.includes('"agent-runtime"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-repo.ts') && e.includes('"triage_record"') && e.includes('"outpatient"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-service.ts') && e.includes('"charge_record"') && e.includes('outside modules/billing/infra/'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-routes.ts') && e.includes('"charge_record"') && e.includes('outside modules/billing/infra/'))).toBe(true)
    expect(result.errors.some(e => e.includes('leak-truth.ts') && e.includes('"synthetic_case_truth"') && e.includes('"case-simulation"'))).toBe(true)
    expect(result.errors.some(e => e.includes('leak-truth.ts') && e.includes('"scenario_hidden_fact"') && e.includes('"case-simulation"'))).toBe(true)
    expect(result.errors.some(e => e.includes('leak-app.ts') && e.includes('"synthetic_case_truth"') && e.includes('outside modules/case-simulation/infra/'))).toBe(true)
    expect(result.errors.some(e => e.includes('allowed-truth.ts'))).toBe(false)
  })

  it('enforces strict subModule SQL isolation: rejects billing/infra/ querying drg-cn tables while allowing drg-cn/infra/', () => {
    const fixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE charge_record (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE inpatient_drg_review (id TEXT PRIMARY KEY) STRICT;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  charge_record: { owner: 'billing' },
  inpatient_drg_review: { owner: 'billing', subModule: 'drg-cn' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
      'apps/server/src/modules/billing/infra/leak-drg.ts': `
export const leakedQuery = 'SELECT id FROM inpatient_drg_review WHERE id = ?'
`,
      'apps/server/src/modules/billing/infra/own-billing.ts': `
export const ownQuery = 'SELECT id FROM charge_record WHERE id = ?'
`,
      'apps/server/src/modules/drg-cn/infra/own-drg.ts': `
export const drgQuery = 'SELECT id FROM inpatient_drg_review WHERE id = ?'
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('modules/billing/infra/leak-drg.ts')
    expect(result.errors[0]).toContain('"inpatient_drg_review"')
    expect(result.errors[0]).toContain('subModule "drg-cn"')
    expect(result.errors.some(e => e.includes('own-billing.ts'))).toBe(false)
    expect(result.errors.some(e => e.includes('own-drg.ts'))).toBe(false)
  })

  it('flags unowned active migration tables and phantom manifest tables', () => {
    const fixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE owned_table (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE mystery_table (id TEXT PRIMARY KEY) STRICT;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  owned_table: { owner: 'billing' },
  phantom_table: { owner: 'billing' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.includes('active migration table "mystery_table" has no registered owner'))).toBe(true)
    expect(result.errors.some(e => e.includes('manifest table "phantom_table" does not exist in active migrations'))).toBe(true)
    expect(result.errors.some(e => e.includes('schema_migration'))).toBe(false)
  })

  it('rejects table-ownership.ts owners outside CLINMESH_MODULE_CATALOG + kernel and non-constant owners', () => {
    const fixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE valid_kernel_table (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE valid_module_table (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE typo_owner_table (id TEXT PRIMARY KEY) STRICT;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [
  { prefix: 'orphan_', owner: 'ghost-module', runtimeCreated: true },
] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  valid_kernel_table: { owner: 'kernel' },
  valid_module_table: { owner: 'billing' },
  typo_owner_table: { owner: 'billings' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors).toHaveLength(2)
    expect(result.errors.some(e => e.includes('typo_owner_table') && e.includes('"billings"'))).toBe(true)
    expect(result.errors.some(e => e.includes('orphan_') && e.includes('"ghost-module"'))).toBe(true)
    expect(result.errors.some(e => e.includes('valid_kernel_table'))).toBe(false)
    expect(result.errors.some(e => e.includes('valid_module_table'))).toBe(false)

    const nonConstantFixture = createFixture({
      'apps/server/src/kernel/table-ownership.ts': `
const dynamicOwner = 'billing'
export const TABLE_PREFIX_OWNERSHIP = [
  { prefix: 'dyn_', owner: dynamicOwner, runtimeCreated: true },
] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  dynamic_table: { owner: dynamicOwner },
} as const
`,
    })
    const nonConstantResult = verifyPackageBoundaries(nonConstantFixture)
    expect(nonConstantResult.errors).toHaveLength(2)
    expect(nonConstantResult.errors.some(e => e.includes('dynamic_table') && e.includes('non-constant owner'))).toBe(true)
    expect(nonConstantResult.errors.some(e => e.includes('dyn_') && e.includes('non-constant owner'))).toBe(true)
  })

  it('extracts SQL table references for CTEs, comma-joins, aliased UPDATEs, and DDL while ignoring prose strings', () => {
    const cteAndJoinSql = `
      -- SELECT * FROM fake_comment_table
      WITH active_cases AS (
        SELECT c.case_id FROM outpatient_case c, triage_record t
        WHERE c.case_id = t.case_id
      )
      SELECT * FROM active_cases
      JOIN "charge_record" cr ON cr.case_id = active_cases.case_id
    `
    expect(extractSqlTableReferences(cteAndJoinSql)).toEqual(['charge_record', 'outpatient_case', 'triage_record'])

    expect(extractSqlTableReferences('UPDATE charge_record cr SET cr.status = ? WHERE cr.id = ?')).toEqual(['charge_record'])
    expect(extractSqlTableReferences('UPDATE OR IGNORE outpatient_case AS oc SET status = ?')).toEqual(['outpatient_case'])
    expect(extractSqlTableReferences('CREATE TABLE IF NOT EXISTS main.outpatient_case (id TEXT)')).toEqual(['outpatient_case'])
    expect(extractSqlTableReferences('ALTER TABLE registration ADD COLUMN note TEXT')).toEqual(['registration'])
    expect(extractSqlTableReferences('DROP TABLE IF EXISTS session;')).toEqual(['session'])
    expect(extractSqlTableReferences('CREATE INDEX idx_u ON user (id)')).toEqual(['user'])

    // Ordinary prose strings must NOT trigger false positives!
    expect(extractSqlTableReferences('Select item from user')).toEqual([])
    expect(extractSqlTableReferences('Please select an item from user')).toEqual([])
    expect(extractSqlTableReferences('Please update session state')).toEqual([])
    expect(extractSqlTableReferences('Update user set to active')).toEqual([])
    expect(extractSqlTableReferences('Insert into user profile')).toEqual([])
    expect(extractSqlTableReferences('Cannot delete from user settings')).toEqual([])
  })

  it('rejects retired apps/server/src/application/ even when empty or containing only non-TS files', () => {
    const emptyDirFixture = createFixture({
      'apps/server/src/kernel/unit.ts': 'export const ok = 1\n',
    })
    mkdirSync(join(emptyDirFixture, 'apps/server/src/application'), { recursive: true })
    const emptyResult = verifyPackageBoundaries(emptyDirFixture)
    expect(emptyResult.errors.some(e => e.includes('apps/server/src/application') && e.includes('retired'))).toBe(true)

    const nonTsFixture = createFixture({
      'apps/server/src/application/README.md': '# legacy\n',
    })
    const nonTsResult = verifyPackageBoundaries(nonTsFixture)
    expect(nonTsResult.errors.some(e => e.includes('apps/server/src/application') && e.includes('retired'))).toBe(true)
  })

  it('rejects retired apps/server/src/composition/ even when empty or containing only non-TS files (W2-2)', () => {
    const emptyDirFixture = createFixture({
      'apps/server/src/kernel/unit.ts': 'export const ok = 1\n',
    })
    mkdirSync(join(emptyDirFixture, 'apps/server/src/composition'), { recursive: true })
    const emptyResult = verifyPackageBoundaries(emptyDirFixture)
    expect(emptyResult.errors.some(e => e.includes('apps/server/src/composition') && e.includes('retired'))).toBe(true)

    const nonTsFixture = createFixture({
      'apps/server/src/composition/README.md': '# legacy\n',
    })
    const nonTsResult = verifyPackageBoundaries(nonTsFixture)
    expect(nonTsResult.errors.some(e => e.includes('apps/server/src/composition') && e.includes('retired'))).toBe(true)
  })

  it('forbids SQL DML/DDL mutations and Case Truth / hidden-fact access in apps/server/src/composition/**', () => {
    const fixture = createFixture({
      'apps/server/src/composition/bad-adapter.ts': `
export const sqlUpdate = 'UPDATE outpatient_case SET status = ? WHERE case_id = ?'
export const sqlInsert = 'INSERT INTO prescription (id) VALUES (?)'
export const sqlDelete = 'DELETE FROM charge_record WHERE id = ?'
export const sqlReplace = 'REPLACE INTO outbox_event (event_id) VALUES (?)'
export const sqlDdl = 'CREATE TABLE temp_leak (id TEXT PRIMARY KEY)'
export const sqlHiddenFact = 'SELECT value_json FROM scenario_hidden_fact WHERE fact_code = ?'
export const sqlCaseTruth = 'SELECT payload_json FROM synthetic_case_truth WHERE case_id = ?'
export const sqlAllowedRead = 'SELECT case_id FROM outpatient_case WHERE case_id = ?'
export const proseAllowed = 'Update user set to active'
`,
    })

    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('DML mutation') && e.includes('"outpatient_case"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('DML mutation') && e.includes('"prescription"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('DML mutation') && e.includes('"charge_record"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('DML mutation') && e.includes('"outbox_event"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('DDL') && e.includes('"temp_leak"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('"scenario_hidden_fact"'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-adapter.ts') && e.includes('"synthetic_case_truth"'))).toBe(true)
    // Read-only SELECT on ordinary operational tables and prose strings are allowed in composition/
    expect(result.errors.filter(e => e.includes('"outpatient_case"'))).toHaveLength(1)
    expect(result.errors.some(e => e.includes('"user"'))).toBe(false)
  })

  it('enforces M6b web feature boundaries: rejects deep cross-feature & shell imports, allows barrel imports, rejects cycles, and rejects resurrected apps/web/src/app/', () => {
    // (a) deep cross-feature import & deep shell import fail
    const deepFixture = createFixture({
      'apps/web/src/features/pharmacy/internal.ts': 'export const secret = 1\n',
      'apps/web/src/features/pharmacy/index.ts': 'export { secret } from "./internal.ts"\n',
      'apps/web/src/features/outpatient/a.ts': `
import { secret } from '../pharmacy/internal.ts'
export const x = secret
`,
      'apps/web/src/shell/web-app.tsx': `
import { secret } from '../features/pharmacy/internal.ts'
export const y = secret
`,
    })
    const deepResult = verifyPackageBoundaries(deepFixture)
    expect(deepResult.errors.some(e => e.startsWith('apps/web/src/features/outpatient/a.ts') && e.includes('cross-feature deep import') && e.includes('pharmacy/internal.ts'))).toBe(true)
    expect(deepResult.errors.some(e => e.startsWith('apps/web/src/shell/web-app.tsx') && e.includes('deep import from shell') && e.includes('pharmacy/internal.ts'))).toBe(true)

    // (b) barrel import (and types.ts import + shell leaf import) passes cleanly
    const validFixture = createFixture({
      'apps/web/src/shell/workspace-i18n.ts': 'export const msg = "ok"\n',
      'apps/web/src/features/pharmacy/types.ts': 'export interface RxItem { readonly id: string }\n',
      'apps/web/src/features/pharmacy/internal.ts': 'export const rxApi = 1\n',
      'apps/web/src/features/pharmacy/index.ts': 'export { rxApi } from "./internal.ts"\n',
      'apps/web/src/features/outpatient/a.ts': `
import { msg } from '../../shell/workspace-i18n.ts'
import { rxApi } from '../pharmacy/index.ts'
import type { RxItem } from '../pharmacy/types.ts'
export const ok: { msg: string; rxApi: number; item?: RxItem } = { msg, rxApi }
`,
      'apps/web/src/shell/web-app.tsx': `
import { ok } from '../features/outpatient/index.ts'
export const app = ok
`,
      'apps/web/src/features/outpatient/index.ts': 'export { ok } from "./a.ts"\n',
    })
    const validResult = verifyPackageBoundaries(validFixture)
    expect(validResult.errors).toEqual([])

    // (c) cyclic feature imports fail
    const cycleFixture = createFixture({
      'apps/web/src/features/outpatient/x.ts': `
import { bVal } from '../pharmacy/index.ts'
export const aVal = bVal
`,
      'apps/web/src/features/outpatient/index.ts': 'export { aVal } from "./x.ts"\n',
      'apps/web/src/features/pharmacy/y.ts': `
import { aVal } from '../outpatient/index.ts'
export const bVal = aVal
`,
      'apps/web/src/features/pharmacy/index.ts': 'export { bVal } from "./y.ts"\n',
    })
    const cycleResult = verifyPackageBoundaries(cycleFixture)
    expect(cycleResult.errors.some(e => e.includes('apps/web/src/features: cyclic dependency across web features'))).toBe(true)

    // (d) resurrected apps/web/src/app/ directory (empty or populated) fails
    const emptyAppDirFixture = createFixture({
      'apps/web/src/shell/workspace-i18n.ts': 'export const ok = 1\n',
    })
    mkdirSync(join(emptyAppDirFixture, 'apps/web/src/app'), { recursive: true })
    const emptyAppResult = verifyPackageBoundaries(emptyAppDirFixture)
    expect(emptyAppResult.errors.some(e => e.includes('apps/web/src/app') && e.includes('retired'))).toBe(true)

    const populatedAppDirFixture = createFixture({
      'apps/web/src/app/legacy.ts': 'export const legacy = 1\n',
    })
    const populatedAppResult = verifyPackageBoundaries(populatedAppDirFixture)
    expect(populatedAppResult.errors.some(e => e.includes('apps/web/src/app') && e.includes('retired'))).toBe(true)
  })

  it('enforces M7a Mirage lazy-isolation boundaries across data-foundation and apps/server/src/**', () => {
    const badFixture = createFixture({
      'packages/data-foundation/src/leak-mirage.ts': `
import { Workspace } from '@struktoai/mirage-node'
import { helper } from '@struktoai/mirage/subpath'
import { createClinMeshMirageWorkspace } from '@clinmesh/agent-mirage/vfs'
export const leaked = [Workspace, helper, createClinMeshMirageWorkspace]
`,
      'apps/server/src/modules/agent-mirage/ports.ts': 'export interface AgentMiragePort { close(): void }\n',
      'apps/server/src/modules/agent-mirage/index.ts': 'export const mirageSvc = 1\n',
      'apps/server/src/runtime.ts': `
import { mirageSvc } from './modules/agent-mirage/index.ts'
import { Workspace } from '@struktoai/mirage-node'
export const eager = [mirageSvc, Workspace]
`,
      'apps/server/src/modules/agent-runtime/application/leak.ts': `
import { createClinMeshVirtualCli } from '@clinmesh/agent-mirage/cli'
export const badCli = createClinMeshVirtualCli
`,
    })

    const badResult = verifyPackageBoundaries(badFixture)
    expect(badResult.errors.some(e => e.startsWith('packages/data-foundation/src/leak-mirage.ts') && e.includes('@struktoai/mirage-node'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('packages/data-foundation/src/leak-mirage.ts') && e.includes('@struktoai/mirage/subpath'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('packages/data-foundation/src/leak-mirage.ts') && e.includes('@clinmesh/agent-mirage/vfs'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/runtime.ts') && e.includes('optional plugin "agent-mirage"'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/runtime.ts') && e.includes('@struktoai/mirage-node'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/modules/agent-runtime/application/leak.ts') && e.includes('@clinmesh/agent-mirage/cli'))).toBe(true)

    const goodFixture = createFixture({
      'apps/server/src/modules/agent-mirage/ports.ts': 'export interface AgentMiragePort { close(): void }\n',
      'apps/server/src/modules/agent-mirage/application/service.ts': `
import { createClinMeshMirageWorkspace } from '@clinmesh/agent-mirage/vfs'
import { Workspace } from '@struktoai/mirage-node'
export const ok = [createClinMeshMirageWorkspace, Workspace]
`,
      'apps/server/src/modules/agent-mirage/index.ts': 'export { ok } from "./application/service.ts"\n',
      'apps/server/src/optional-plugin-ports.ts': 'export interface RuntimeAgentMirageHandle { close(): void }\n',
      'apps/server/src/optional-plugin-loader.ts': 'export async function loadOptionalPluginEntry(id: string) { return { id } }\n',
      'apps/server/src/runtime.ts': `
import { loadOptionalPluginEntry } from './optional-plugin-loader.ts'
import type { RuntimeAgentMirageHandle } from './optional-plugin-ports.ts'
export type RuntimeMirage = RuntimeAgentMirageHandle
export async function loadMirage() {
  return loadOptionalPluginEntry('agent-mirage')
}
`,
    })

    const goodResult = verifyPackageBoundaries(goodFixture)
    expect(goodResult.errors).toEqual([])
  })

  it('blocks node:* and bare Node builtin imports in platform-agnostic core src/** while allowing tests/** and packages/ontology/src/node.ts', () => {
    const allowedFixture = createFixture({
      'packages/contracts/tests/native-esm.test.ts': `import { readFileSync } from 'node:fs'\nvoid readFileSync\n`,
      'packages/ontology/tests/validator.test.ts': `import { resolve } from 'node:path'\nvoid resolve\n`,
      'packages/ontology/src/node.ts': `import { existsSync } from 'node:fs'\nexport const ok = Boolean(existsSync)\n`,
    })
    expect(verifyPackageBoundaries(allowedFixture).errors).toEqual([])

    const badFixture = createFixture({
      'packages/ontology/src/node.ts': `import { existsSync } from 'node:fs'\nexport const ok = Boolean(existsSync)\n`,
      'packages/contracts/tests/native-esm.test.ts': `import { readFileSync } from 'node:fs'\nvoid readFileSync\n`,
      'packages/ontology/src/schema.ts': `import { readFileSync } from 'node:fs'\nexport const bad = readFileSync\n`,
      'packages/core/src/helper.ts': `import { EventEmitter } from 'events'\nexport const ee = new EventEmitter()\n`,
      'apps/server/src/domain/order.ts': `import { Buffer } from 'buffer'\nexport const b = Buffer.from('x')\n`,
    })
    const errors = verifyPackageBoundaries(badFixture).errors
    expect(errors.some(e => e.startsWith('packages/ontology/src/schema.ts:'))).toBe(true)
    expect(errors.some(e => e.startsWith('packages/core/src/helper.ts:'))).toBe(true)
    expect(errors.some(e => e.startsWith('apps/server/src/domain/order.ts:'))).toBe(true)
    expect(errors.some(e => e.includes('packages/ontology/src/node.ts'))).toBe(false)
    expect(errors.some(e => e.includes('tests/'))).toBe(false)
  })

  it('rejects ghost @clinmesh/data-foundation declaration in packages/agent-mirage/package.json even without TS imports', () => {
    const badDepsFixture = createFixture({
      'packages/agent-mirage/package.json': JSON.stringify({
        name: '@clinmesh/agent-mirage',
        dependencies: {
          '@clinmesh/contracts': 'workspace:*',
          '@clinmesh/data-foundation': 'workspace:*',
        },
      }, null, 2),
    })
    const badDepsResult = verifyPackageBoundaries(badDepsFixture)
    expect(badDepsResult.errors).toHaveLength(1)
    expect(badDepsResult.errors[0]).toContain('packages/agent-mirage/package.json')
    expect(badDepsResult.errors[0]).toContain('@clinmesh/data-foundation')
    expect(badDepsResult.errors[0]).toContain('dependencies')

    const badAllSectionsFixture = createFixture({
      'packages/agent-mirage/package.json': JSON.stringify({
        name: '@clinmesh/agent-mirage',
        devDependencies: { '@clinmesh/data-foundation': 'workspace:*' },
        peerDependencies: { '@clinmesh/data-foundation': 'workspace:*' },
        optionalDependencies: { '@clinmesh/data-foundation': 'workspace:*' },
      }, null, 2),
      'packages/data-foundation/package.json': JSON.stringify({
        name: '@clinmesh/data-foundation',
        dependencies: {
          '@clinmesh/contracts': 'workspace:*',
          '@clinmesh/agent-mirage': 'workspace:*',
        },
        optionalDependencies: {
          '@struktoai/mirage-node': '0.1.0-alpha.4',
        },
      }, null, 2),
    })
    const badAllSectionsResult = verifyPackageBoundaries(badAllSectionsFixture)
    expect(badAllSectionsResult.errors).toHaveLength(5)
    expect(badAllSectionsResult.errors.some(e => e.includes('packages/agent-mirage/package.json') && e.includes('devDependencies'))).toBe(true)
    expect(badAllSectionsResult.errors.some(e => e.includes('packages/agent-mirage/package.json') && e.includes('peerDependencies'))).toBe(true)
    expect(badAllSectionsResult.errors.some(e => e.includes('packages/agent-mirage/package.json') && e.includes('optionalDependencies'))).toBe(true)
    expect(badAllSectionsResult.errors.some(e => e.includes('packages/data-foundation/package.json') && e.includes('@clinmesh/agent-mirage'))).toBe(true)
    expect(badAllSectionsResult.errors.some(e => e.includes('packages/data-foundation/package.json') && e.includes('@struktoai/mirage-node'))).toBe(true)

    const cleanFixture = createFixture({
      'packages/agent-mirage/package.json': JSON.stringify({
        name: '@clinmesh/agent-mirage',
        dependencies: { '@clinmesh/contracts': 'workspace:*' },
      }, null, 2),
      'packages/data-foundation/package.json': JSON.stringify({
        name: '@clinmesh/data-foundation',
        dependencies: { '@clinmesh/contracts': 'workspace:*' },
      }, null, 2),
    })
    expect(verifyPackageBoundaries(cleanFixture).errors).toEqual([])
  })

  it('enforces cross-module SQL foreign key ratchet: allows L0/L1 and same-module targets, rejects new cross-business FKs (including 2nd FK on same table pair), and rejects stale allowlist entries', () => {
    // (a) FKs pointing to L0 (kernel) and L1 (identity, hospital-catalog, data-governance) and same-module pass cleanly.
    const allowedTargetsFixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE workspace (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE user (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE outpatient_catalog (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE data_pack_audit (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE charge_record (',
        '  id TEXT PRIMARY KEY,',
        '  workspace_id TEXT NOT NULL REFERENCES workspace(id),',
        '  actor_id TEXT NOT NULL REFERENCES user(id),',
        '  catalog_id TEXT NOT NULL REFERENCES outpatient_catalog(id),',
        '  pack_id TEXT NOT NULL REFERENCES data_pack_audit(id)',
        ') STRICT;',
        'CREATE TABLE charge_detail (',
        '  id TEXT PRIMARY KEY,',
        '  charge_id TEXT NOT NULL REFERENCES charge_record(id)',
        ') STRICT;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  workspace: { owner: 'kernel' },
  user: { owner: 'identity' },
  outpatient_catalog: { owner: 'hospital-catalog' },
  data_pack_audit: { owner: 'data-governance' },
  charge_record: { owner: 'billing' },
  charge_detail: { owner: 'billing' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
    })
    expect(verifyPackageBoundaries(allowedTargetsFixture).errors).toEqual([])

    // (b) New cross-business FK fails; allowlisted FK passes; 2nd FK on same table pair with different column fails;
    //     cross-subModule FK (billing -> drg-cn) also fails.
    const businessFkFixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE outpatient_case (workspace_id TEXT NOT NULL, case_id TEXT NOT NULL, PRIMARY KEY (workspace_id, case_id)) STRICT;',
        'CREATE TABLE inpatient_charge (workspace_id TEXT NOT NULL, charge_id TEXT NOT NULL, PRIMARY KEY (workspace_id, charge_id)) STRICT;',
        'CREATE TABLE inpatient_drg_review (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE charge_record (',
        '  id TEXT PRIMARY KEY,',
        '  workspace_id TEXT NOT NULL,',
        '  case_id TEXT NOT NULL,',
        '  drg_review_id TEXT REFERENCES inpatient_drg_review(id),',
        '  FOREIGN KEY (workspace_id, case_id) REFERENCES outpatient_case (workspace_id, case_id)',
        ') STRICT;',
        'CREATE TABLE inpatient_surgery_material_correction (',
        '  id TEXT PRIMARY KEY,',
        '  workspace_id TEXT NOT NULL,',
        '  original_charge_id TEXT NOT NULL,',
        '  reversal_charge_id TEXT NOT NULL,',
        '  FOREIGN KEY (workspace_id, original_charge_id) REFERENCES inpatient_charge (workspace_id, charge_id),',
        '  FOREIGN KEY (workspace_id, reversal_charge_id) REFERENCES inpatient_charge (workspace_id, charge_id)',
        ') STRICT;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  outpatient_case: { owner: 'outpatient' },
  inpatient_charge: { owner: 'billing' },
  inpatient_drg_review: { owner: 'billing', subModule: 'drg-cn' },
  charge_record: { owner: 'billing' },
  inpatient_surgery_material_correction: { owner: 'inpatient' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
    })

    // Without allowlist: all 4 cross-business FKs fail.
    const unallowedResult = verifyPackageBoundaries(businessFkFixture)
    expect(unallowedResult.errors).toHaveLength(4)
    expect(unallowedResult.errors.some(e => e.includes('charge_record(workspace_id, case_id) -> outpatient_case'))).toBe(true)
    expect(unallowedResult.errors.some(e => e.includes('charge_record(drg_review_id) -> inpatient_drg_review'))).toBe(true)
    expect(unallowedResult.errors.some(e => e.includes('inpatient_surgery_material_correction(workspace_id, original_charge_id) -> inpatient_charge'))).toBe(true)
    expect(unallowedResult.errors.some(e => e.includes('inpatient_surgery_material_correction(workspace_id, reversal_charge_id) -> inpatient_charge'))).toBe(true)

    // Allowlisting only the 1st FK on (inpatient_surgery_material_correction -> inpatient_charge) still rejects the 2nd FK!
    const partialAllowResult = verifyPackageBoundaries(businessFkFixture, {
      crossModuleForeignKeyAllowlist: [
        'charge_record(workspace_id, case_id) -> outpatient_case',
        'charge_record(drg_review_id) -> inpatient_drg_review',
        'inpatient_surgery_material_correction(workspace_id, original_charge_id) -> inpatient_charge',
      ],
    })
    expect(partialAllowResult.errors).toHaveLength(1)
    expect(partialAllowResult.errors[0]).toContain('inpatient_surgery_material_correction(workspace_id, reversal_charge_id) -> inpatient_charge')

    // Allowlisting all 4 FKs passes cleanly.
    const fullAllowResult = verifyPackageBoundaries(businessFkFixture, {
      crossModuleForeignKeyAllowlist: [
        'charge_record(workspace_id, case_id) -> outpatient_case',
        'charge_record(drg_review_id) -> inpatient_drg_review',
        'inpatient_surgery_material_correction(workspace_id, original_charge_id) -> inpatient_charge',
        'inpatient_surgery_material_correction(workspace_id, reversal_charge_id) -> inpatient_charge',
      ],
    })
    expect(fullAllowResult.errors).toEqual([])

    // (c) Stale allowlist entries fail: both an FK dropped by a later migration rebuild and an entry whose target moved to kernel.
    const rebuiltFixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE outpatient_case (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE shared_ctx (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE charge_record (id TEXT PRIMARY KEY, case_id TEXT REFERENCES outpatient_case(id), ctx_id TEXT REFERENCES shared_ctx(id)) STRICT;',
      ].join('\n'),
      'apps/server/drizzle/0001_drop-fk.sql': [
        'CREATE TABLE charge_record_next (id TEXT PRIMARY KEY, case_id TEXT, ctx_id TEXT REFERENCES shared_ctx(id)) STRICT;',
        'DROP TABLE charge_record;',
        'ALTER TABLE charge_record_next RENAME TO charge_record;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  outpatient_case: { owner: 'outpatient' },
  shared_ctx: { owner: 'kernel' },
  charge_record: { owner: 'billing' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
    })
    const staleResult = verifyPackageBoundaries(rebuiltFixture, {
      crossModuleForeignKeyAllowlist: [
        'charge_record(case_id) -> outpatient_case',
        'charge_record(ctx_id) -> shared_ctx',
      ],
    })
    expect(staleResult.errors).toHaveLength(2)
    expect(staleResult.errors.some(e => e.includes('stale') && e.includes('charge_record(case_id) -> outpatient_case'))).toBe(true)
    expect(staleResult.errors.some(e => e.includes('stale') && e.includes('charge_record(ctx_id) -> shared_ctx'))).toBe(true)
  })

  it('enforces world import ratchet: rejects live-capable modules and composition/ importing sandbox-only modules (value and import type), allows sandbox-only mutual imports, and rejects stale allowlist entries', () => {
    // (a) live-capable module importing sandbox-only modules (value, import type, export type, ImportTypeNode, dynamic, agent-mirage ports) fails;
    //     composition/ importing sandbox-only modules (value and import type) fails.
    const violationFixture = createFixture({
      'apps/server/src/modules/case-simulation/ports.ts': 'export interface SimPort { id: string }\n',
      'apps/server/src/modules/case-simulation/index.ts': `
export const simHelper = 1
export interface SimDto { id: string }
`,
      'apps/server/src/modules/agent-mirage/ports.ts': 'export interface MiragePort { close(): void }\n',
      'apps/server/src/modules/agent-runtime/application/value-leak.ts': `
import { simHelper } from '../../case-simulation/index.ts'
export const x = simHelper
`,
      'apps/server/src/modules/agent-runtime/application/type-leak.ts': `
import type { SimDto } from '../../case-simulation/index.ts'
export type { SimPort } from '../../case-simulation/ports.ts'
export type InlineSim = import('../../case-simulation/index.ts').SimDto
export type MirageOnly = import('../../agent-mirage/ports.ts').MiragePort
export type Combined = [SimDto, InlineSim, MirageOnly]
`,
      'apps/server/src/modules/agent-runtime/application/dynamic-leak.ts': `
export async function loadSim() {
  return import('../../case-simulation/index.ts')
}
`,
      'apps/server/src/modules/fhir-interop/application/interop-value.ts': `
import { simHelper } from '../../case-simulation/index.ts'
export const compVal = simHelper
`,
      'apps/server/src/modules/fhir-interop/application/interop-type.ts': `
import type { SimDto } from '../../case-simulation/index.ts'
export type CompDto = SimDto
`,
    })

    const unallowed = verifyPackageBoundaries(violationFixture)
    expect(unallowed.errors.some(e => e.startsWith('apps/server/src/modules/agent-runtime/application/value-leak.ts:') && e.includes('case-simulation'))).toBe(true)
    expect(unallowed.errors.some(e => e.startsWith('apps/server/src/modules/agent-runtime/application/type-leak.ts:') && e.includes('case-simulation'))).toBe(true)
    expect(unallowed.errors.some(e => e.startsWith('apps/server/src/modules/agent-runtime/application/type-leak.ts:') && e.includes('agent-mirage'))).toBe(true)
    expect(unallowed.errors.some(e => e.startsWith('apps/server/src/modules/agent-runtime/application/dynamic-leak.ts:') && e.includes('case-simulation'))).toBe(true)
    expect(unallowed.errors.some(e => e.startsWith('apps/server/src/modules/fhir-interop/application/interop-value.ts:') && e.includes('case-simulation'))).toBe(true)
    expect(unallowed.errors.some(e => e.startsWith('apps/server/src/modules/fhir-interop/application/interop-type.ts:') && e.includes('case-simulation'))).toBe(true)

    // Allowlisting only case-simulation on type-leak.ts still rejects its agent-mirage import!
    const partialWorldAllow = verifyPackageBoundaries(violationFixture, {
      worldImportAllowlist: [
        'apps/server/src/modules/agent-runtime/application/value-leak.ts -> case-simulation',
        'apps/server/src/modules/agent-runtime/application/type-leak.ts -> case-simulation',
        'apps/server/src/modules/agent-runtime/application/dynamic-leak.ts -> case-simulation',
        'apps/server/src/modules/fhir-interop/application/interop-value.ts -> case-simulation',
        'apps/server/src/modules/fhir-interop/application/interop-type.ts -> case-simulation',
      ],
    })
    expect(partialWorldAllow.errors).toHaveLength(1)
    expect(partialWorldAllow.errors[0]).toContain('type-leak.ts')
    expect(partialWorldAllow.errors[0]).toContain('agent-mirage')

    // Allowlisting all pairs passes cleanly.
    const fullWorldAllow = verifyPackageBoundaries(violationFixture, {
      worldImportAllowlist: [
        'apps/server/src/modules/agent-runtime/application/value-leak.ts -> case-simulation',
        'apps/server/src/modules/agent-runtime/application/type-leak.ts -> case-simulation',
        'apps/server/src/modules/agent-runtime/application/type-leak.ts -> agent-mirage',
        'apps/server/src/modules/agent-runtime/application/dynamic-leak.ts -> case-simulation',
        'apps/server/src/modules/fhir-interop/application/interop-value.ts -> case-simulation',
        'apps/server/src/modules/fhir-interop/application/interop-type.ts -> case-simulation',
      ],
    })
    expect(fullWorldAllow.errors).toEqual([])

    // (b) Stale entries in worldImportAllowlist fail.
    const cleanWorldFixture = createFixture({
      'apps/server/src/modules/case-simulation/index.ts': 'export const sim = 1\n',
      'apps/server/src/modules/outpatient/index.ts': 'export const op = 1\n',
      'apps/server/src/modules/agent-runtime/ports.ts': 'export interface AgentPort { run(): void }\n',
      'apps/server/src/modules/agent-runtime/application/clean.ts': `
import { op } from '../../outpatient/index.ts'
export const clean = op
`,
      // (c) Sandbox-only modules importing each other (agent-mirage -> case-simulation) and importing live modules pass!
      'apps/server/src/modules/agent-mirage/application/mirage-sim.ts': `
import { sim } from '../../case-simulation/index.ts'
import type { AgentPort } from '../../agent-runtime/ports.ts'
export const ok = sim
export type OkPort = AgentPort
`,
      // Composition root (runtime.ts) may still wire sandbox modules directly.
      'apps/server/src/runtime.ts': `
import { sim } from './modules/case-simulation/index.ts'
export const wired = sim
`,
    })
    expect(verifyPackageBoundaries(cleanWorldFixture).errors).toEqual([])

    const staleWorldResult = verifyPackageBoundaries(cleanWorldFixture, {
      worldImportAllowlist: [
        'apps/server/src/modules/agent-runtime/application/clean.ts -> case-simulation',
        'apps/server/src/composition/removed-adapter.ts -> case-simulation',
      ],
    })
    expect(staleWorldResult.errors).toHaveLength(2)
    expect(staleWorldResult.errors.some(e => e.includes('stale') && e.includes('clean.ts -> case-simulation'))).toBe(true)
    expect(staleWorldResult.errors.some(e => e.includes('stale') && e.includes('removed-adapter.ts -> case-simulation'))).toBe(true)

    // (d) Direct relative-path and workspace-package imports of sandbox-only packages (packages/agent-mirage/**,
    //     @clinmesh/agent-mirage/*) from live modules or composition/ also fail,
    //     and duplicate allowlist entries are rejected for both ratchets.
    const workspacePkgWorldFixture = createFixture({
      'apps/server/drizzle/0000_init.sql': [
        'CREATE TABLE outpatient_case (id TEXT PRIMARY KEY) STRICT;',
        'CREATE TABLE charge_record (id TEXT PRIMARY KEY, case_id TEXT REFERENCES outpatient_case(id)) STRICT;',
      ].join('\n'),
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  outpatient_case: { owner: 'outpatient' },
  charge_record: { owner: 'billing' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
} as const
`,
      'packages/agent-mirage/src/vfs.ts': 'export interface MirageWorkspace { close(): void }\nexport const vfs = 1\n',
      'apps/server/src/modules/agent-runtime/application/mirage-pkg-type.ts': `
import type { VirtualCliResult } from '@clinmesh/agent-mirage/cli'
export type Res = VirtualCliResult
`,
      'apps/server/src/modules/agent-runtime/application/mirage-rel-leak.ts': `
import type { MirageWorkspace } from '../../../../../../packages/agent-mirage/src/vfs.ts'
export type RelWs = MirageWorkspace
`,
      'apps/server/src/composition/mirage-pkg-type.ts': `
import type { MirageWorkspace } from '@clinmesh/agent-mirage/vfs'
export type Ws = MirageWorkspace
`,
      'apps/server/src/composition/mirage-rel-leak.ts': `
import { vfs } from '../../../../packages/agent-mirage/src/vfs.ts'
export const relVfs = vfs
`,
    })
    const pkgWorldResult = verifyPackageBoundaries(workspacePkgWorldFixture, {
      crossModuleForeignKeyAllowlist: [
        'charge_record(case_id) -> outpatient_case',
        'charge_record(case_id) -> outpatient_case',
      ],
      worldImportAllowlist: [
        'apps/server/src/modules/agent-runtime/application/mirage-pkg-type.ts -> agent-mirage',
        'apps/server/src/modules/agent-runtime/application/mirage-pkg-type.ts -> agent-mirage',
      ],
    })
    expect(pkgWorldResult.errors.some(e => e.includes('duplicate cross-module foreign key allowlist entry'))).toBe(true)
    expect(pkgWorldResult.errors.some(e => e.includes('duplicate world import allowlist entry'))).toBe(true)
    expect(pkgWorldResult.errors.some(e => e.startsWith('apps/server/src/composition/mirage-pkg-type.ts:') && e.includes('agent-mirage'))).toBe(true)
    expect(pkgWorldResult.errors.some(e => e.startsWith('apps/server/src/modules/agent-runtime/application/mirage-rel-leak.ts:') && e.includes('agent-mirage'))).toBe(true)
    expect(pkgWorldResult.errors.some(e => e.startsWith('apps/server/src/composition/mirage-rel-leak.ts:') && e.includes('agent-mirage'))).toBe(true)
    expect(pkgWorldResult.errors.some(e => e.includes('stale'))).toBe(false)
  })

  it('registers exact W0-4 ratchet baseline metadata and allowlists without duplicates', () => {
    expect([...ALLOWED_CROSS_MODULE_FOREIGN_KEY_TARGET_OWNERS].toSorted()).toEqual([
      'data-governance',
      'hospital-catalog',
      'identity',
      'kernel',
    ])
    expect([...SANDBOX_ONLY_SERVER_MODULES].toSorted()).toEqual([
      'agent-mirage',
      'case-simulation',
    ])

    // Cross-module FK allowlist: W2-4 (#745) tightened baseline from 57 to 54 constraints across 53 distinct table pairs
    // (-1 dropped scenario_epoch_state -> scenario_definition, -2 billing/cds -> kernel clinical_request_context), zero duplicates.
    expect(new Set(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).size).toBe(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST.length)
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).toHaveLength(54)
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).not.toContain('diagnosis_catalog(workspace_id, epoch) -> scenario_epoch_state')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).not.toContain('inpatient_surgery_catalog(workspace_id, epoch) -> scenario_epoch_state')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).not.toContain('outpatient_catalog(workspace_id, epoch) -> scenario_epoch_state')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).not.toContain('scenario_epoch_state(scenario_id) -> scenario_definition')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).not.toContain('clinical_risk_assessment(workspace_id, epoch, case_id) -> clinical_request_context')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).not.toContain('collection_transaction(workspace_id, epoch, owner_id, patient_id, encounter_id) -> clinical_request_context')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).toContain('clinical_request_context(workspace_id, epoch, admission_id) -> inpatient_admission')
    expect(LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST).toContain('clinical_request_context(workspace_id, epoch, outpatient_case_id) -> outpatient_case')
    const distinctTablePairs = new Set(
      LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST.map((entry) => {
        const match = /^([a-z0-9_]+)\([^)]+\) -> ([a-z0-9_]+)$/.exec(entry)
        expect(match).not.toBeNull()
        return `${match![1]} -> ${match![2]}`
      }),
    )
    expect(distinctTablePairs.size).toBe(53)

    // World import allowlist: W2-2 (#744) completed full 17-module self-assembly, deleted composition/,
    // and decoupled agent-runtime from case-simulation, tightening the ratchet permanently to 0 entries.
    expect(new Set(LEGACY_WORLD_IMPORT_ALLOWLIST).size).toBe(LEGACY_WORLD_IMPORT_ALLOWLIST.length)
    expect(LEGACY_WORLD_IMPORT_ALLOWLIST).toHaveLength(0)
    expect(LEGACY_WORLD_IMPORT_ALLOWLIST).toEqual([])
  })

  it('enforces W1-2 in-transaction hook rules: allows lower->higher and same-layer acyclic hooks, rejects higher->lower, same-layer cycles, and undeclared registrations', () => {
    const kernelStub = `
export function createInTransactionHookToken<Payload>(
  id: string,
  options: { readonly publisherModuleId: string },
) {
  return { id, publisherModuleId: options.publisherModuleId } as { readonly id: string; readonly publisherModuleId: string; readonly __p?: Payload }
}
`

    // (a) Valid lower->higher (L1 -> L2, L1 -> L4) AND same-layer acyclic chain (L2 diagnostics -> outpatient -> inpatient) pass cleanly.
    const validFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/identity/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const IDENTITY_USER_UPDATED_HOOK = createInTransactionHookToken<{ userId: string }>('identity.user.updated', {
  publisherModuleId: 'identity',
})
`,
      'apps/server/src/modules/identity/index.ts': `export { IDENTITY_USER_UPDATED_HOOK } from './ports.ts'\n`,
      'apps/server/src/modules/identity/module.ts': `
import { IDENTITY_USER_UPDATED_HOOK } from './ports.ts'
const META = {
  id: 'identity',
  worlds: ['sandbox', 'live'],
  publishesHooks: [IDENTITY_USER_UPDATED_HOOK],
} as const
export const identityModule = { ...META }
`,
      'apps/server/src/modules/identity/application/svc.ts': `
import { IDENTITY_USER_UPDATED_HOOK } from '../ports.ts'
export function update(tx: { publishHook(token: unknown, payload: unknown): void }) {
  tx.publishHook(IDENTITY_USER_UPDATED_HOOK, { userId: 'u-1' })
}
`,
      'apps/server/src/modules/diagnostics/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const DIAG_REPORT_HOOK = createInTransactionHookToken<{ reportId: string }>('diagnostics.report.published', {
  publisherModuleId: 'diagnostics',
})
`,
      'apps/server/src/modules/diagnostics/index.ts': `export { DIAG_REPORT_HOOK } from './ports.ts'\n`,
      'apps/server/src/modules/diagnostics/module.ts': `
import { DIAG_REPORT_HOOK } from './ports.ts'
export const diagnosticsModule = {
  id: 'diagnostics',
  worlds: ['sandbox', 'live'],
  publishesHooks: [DIAG_REPORT_HOOK],
} as const
`,
      'apps/server/src/modules/diagnostics/application/lab.ts': `
import { DIAG_REPORT_HOOK } from '../ports.ts'
export function publishReport(tx: { publishHook(token: unknown, payload: unknown): void }) {
  tx.publishHook(DIAG_REPORT_HOOK, { reportId: 'r-1' })
}
`,
      'apps/server/src/modules/outpatient/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const OUTPATIENT_CASE_HOOK = createInTransactionHookToken<{ caseId: string }>('outpatient.case.updated', {
  publisherModuleId: 'outpatient',
})
`,
      'apps/server/src/modules/outpatient/index.ts': `export { OUTPATIENT_CASE_HOOK } from './ports.ts'\n`,
      'apps/server/src/modules/outpatient/module.ts': `
import { DIAG_REPORT_HOOK } from '../diagnostics/ports.ts'
import { IDENTITY_USER_UPDATED_HOOK } from '../identity/ports.ts'
import { OUTPATIENT_CASE_HOOK } from './ports.ts'
export const outpatientModule = {
  id: 'outpatient',
  worlds: ['sandbox', 'live'],
  publishesHooks: [OUTPATIENT_CASE_HOOK],
  subscribesHooks: [IDENTITY_USER_UPDATED_HOOK, DIAG_REPORT_HOOK],
  link(ctx: { inTransactionHooks: { register(token: unknown, opts: unknown): void } }) {
    ctx.inTransactionHooks.register(IDENTITY_USER_UPDATED_HOOK, { subscriberModuleId: 'outpatient', handler: () => {} })
    ctx.inTransactionHooks.register(DIAG_REPORT_HOOK, { subscriberModuleId: 'outpatient', handler: () => {} })
  },
} as const
`,
      'apps/server/src/modules/inpatient/module.ts': `
import { OUTPATIENT_CASE_HOOK } from '../outpatient/ports.ts'
export const inpatientModule = {
  id: 'inpatient',
  worlds: ['sandbox', 'live'],
  subscribesHooks: [OUTPATIENT_CASE_HOOK],
  link(ctx: { inTransactionHooks: { register(token: unknown, opts: unknown): void } }) {
    ctx.inTransactionHooks.register(OUTPATIENT_CASE_HOOK, { subscriberModuleId: 'inpatient', handler: () => {} })
  },
} as const
`,
      'apps/server/src/modules/agent-runtime/module.ts': `
import { IDENTITY_USER_UPDATED_HOOK } from '../identity/ports.ts'
export const agentRuntimeModule = {
  id: 'agent-runtime',
  worlds: ['sandbox', 'live'],
  subscribesHooks: [IDENTITY_USER_UPDATED_HOOK],
  link(ctx: { inTransactionHooks: { register(token: unknown, opts: unknown): void } }) {
    ctx.inTransactionHooks.register(IDENTITY_USER_UPDATED_HOOK, { subscriberModuleId: 'agent-runtime', handler: () => {} })
  },
} as const
`,
    })
    expect(verifyPackageBoundaries(validFixture).errors).toEqual([])

    // (b) Higher -> lower hook violation (L2 billing -> L1 identity, and L4 agent-runtime -> L2 outpatient via composition/).
    const higherToLowerFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/billing/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const BILLING_PAID_HOOK = createInTransactionHookToken<{ chargeId: string }>('billing.paid', {
  publisherModuleId: 'billing',
})
`,
      'apps/server/src/modules/billing/module.ts': `
import { BILLING_PAID_HOOK } from './ports.ts'
export const billingModule = { id: 'billing', worlds: ['sandbox', 'live'], publishesHooks: [BILLING_PAID_HOOK] } as const
`,
      'apps/server/src/modules/agent-runtime/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const AGENT_DONE_HOOK = createInTransactionHookToken<{ runId: string }>('agent.done', {
  publisherModuleId: 'agent-runtime',
})
`,
      'apps/server/src/modules/agent-runtime/module.ts': `
import { AGENT_DONE_HOOK } from './ports.ts'
export const agentRuntimeModule = { id: 'agent-runtime', worlds: ['sandbox', 'live'], publishesHooks: [AGENT_DONE_HOOK] } as const
`,
      'apps/server/src/modules/identity/module.ts': `
import { BILLING_PAID_HOOK } from '../billing/ports.ts'
export const identityModule = { id: 'identity', worlds: ['sandbox', 'live'], subscribesHooks: [BILLING_PAID_HOOK] } as const
`,
      'apps/server/src/composition/bad-direction.ts': `
import { AGENT_DONE_HOOK } from '../modules/agent-runtime/ports.ts'
export function wire(inTransactionHooks: { register(token: unknown, opts: unknown): void }) {
  inTransactionHooks.register(AGENT_DONE_HOOK, { subscriberModuleId: 'outpatient', handler: () => {} })
}
`,
    })
    const higherToLowerResult = verifyPackageBoundaries(higherToLowerFixture)
    expect(higherToLowerResult.errors.some(e =>
      e.includes('modules/identity/module.ts')
      && e.includes('forbidden higher-to-lower in-transaction hook subscription')
      && e.includes('"identity" (L1)')
      && e.includes('"billing" (L2)'),
    )).toBe(true)
    expect(higherToLowerResult.errors.some(e =>
      e.includes('composition/bad-direction.ts')
      && e.includes('forbidden higher-to-lower in-transaction hook registration')
      && e.includes('"outpatient" (L2)')
      && e.includes('"agent-runtime" (L4)'),
    )).toBe(true)

    // (c) Same-layer hook cycles: self-loop (zero import cycle) and 3-node same-layer cycle across module declarations.
    const selfLoopFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/diagnostics/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const DIAG_SELF_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.self', {
  publisherModuleId: 'diagnostics',
})
`,
      'apps/server/src/modules/diagnostics/module.ts': `
import { DIAG_SELF_HOOK } from './ports.ts'
export const diagnosticsModule = {
  id: 'diagnostics',
  worlds: ['sandbox', 'live'],
  publishesHooks: [DIAG_SELF_HOOK],
  subscribesHooks: [DIAG_SELF_HOOK],
} as const
`,
    })
    const selfLoopResult = verifyPackageBoundaries(selfLoopFixture)
    expect(selfLoopResult.errors).toHaveLength(1)
    expect(selfLoopResult.errors[0]).toContain('same-layer L2 in-transaction hook cycle detected: diagnostics -> diagnostics')

    const multiNodeCycleFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/billing/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const BILLING_HOOK = createInTransactionHookToken<{ id: string }>('billing.hook', { publisherModuleId: 'billing' })
`,
      'apps/server/src/modules/billing/module.ts': `
import { BILLING_HOOK } from './ports.ts'
import { OUTPATIENT_HOOK } from '../outpatient/ports.ts'
export const billingModule = { id: 'billing', worlds: ['sandbox', 'live'], publishesHooks: [BILLING_HOOK], subscribesHooks: [OUTPATIENT_HOOK] } as const
`,
      'apps/server/src/modules/diagnostics/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const DIAG_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.hook', { publisherModuleId: 'diagnostics' })
`,
      'apps/server/src/modules/diagnostics/module.ts': `
import { BILLING_HOOK } from '../billing/ports.ts'
import { DIAG_HOOK } from './ports.ts'
export const diagnosticsModule = { id: 'diagnostics', worlds: ['sandbox', 'live'], publishesHooks: [DIAG_HOOK], subscribesHooks: [BILLING_HOOK] } as const
`,
      'apps/server/src/modules/outpatient/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const OUTPATIENT_HOOK = createInTransactionHookToken<{ id: string }>('outpatient.hook', { publisherModuleId: 'outpatient' })
`,
      'apps/server/src/modules/outpatient/module.ts': `
import { DIAG_HOOK } from '../diagnostics/ports.ts'
import { OUTPATIENT_HOOK } from './ports.ts'
export const outpatientModule = { id: 'outpatient', worlds: ['sandbox', 'live'], publishesHooks: [OUTPATIENT_HOOK], subscribesHooks: [DIAG_HOOK] } as const
`,
    })
    const multiNodeCycleResult = verifyPackageBoundaries(multiNodeCycleFixture)
    expect(multiNodeCycleResult.errors.some(e =>
      e.includes('same-layer L2 in-transaction hook cycle detected: billing -> diagnostics -> outpatient -> billing'),
    )).toBe(true)

    // (d) Undeclared hook registration & publication: missing publishesHooks, missing subscribesHooks, and publisher mismatch.
    const undeclaredFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/diagnostics/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const DECLARED_PUB_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.declared', {
  publisherModuleId: 'diagnostics',
})
export const UNDECLARED_PUB_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.undeclared', {
  publisherModuleId: 'diagnostics',
})
`,
      'apps/server/src/modules/diagnostics/module.ts': `
import { DECLARED_PUB_HOOK } from './ports.ts'
export const diagnosticsModule = {
  id: 'diagnostics',
  worlds: ['sandbox', 'live'],
  publishesHooks: [DECLARED_PUB_HOOK],
} as const
`,
      'apps/server/src/modules/diagnostics/application/svc.ts': `
import { UNDECLARED_PUB_HOOK } from '../ports.ts'
export function fire(tx: { publishHook(token: unknown, payload: unknown): void }) {
  tx.publishHook(UNDECLARED_PUB_HOOK, { id: '1' })
}
`,
      'apps/server/src/modules/outpatient/module.ts': `
import { UNDECLARED_PUB_HOOK } from '../diagnostics/ports.ts'
export const outpatientModule = {
  id: 'outpatient',
  worlds: ['sandbox', 'live'],
  subscribesHooks: [UNDECLARED_PUB_HOOK],
} as const
`,
      'apps/server/src/modules/inpatient/module.ts': `
import { DECLARED_PUB_HOOK } from '../diagnostics/ports.ts'
export const inpatientModule = {
  id: 'inpatient',
  worlds: ['sandbox', 'live'],
  publishesHooks: [DECLARED_PUB_HOOK],
} as const
`,
      'apps/server/src/composition/undeclared-wiring.ts': `
import { createInTransactionHookToken } from '../kernel/index.ts'
import { DECLARED_PUB_HOOK, UNDECLARED_PUB_HOOK } from '../modules/diagnostics/ports.ts'
export const SPOOFED_OUTSIDE_MODULE_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.spoofed', {
  publisherModuleId: 'diagnostics',
})
export function wire(
  inTransactionHooks: { register(token: unknown, opts: unknown): void; publish(token: unknown, payload: unknown): void },
  dynamicToken: unknown,
) {
  inTransactionHooks.register(DECLARED_PUB_HOOK, { subscriberModuleId: 'outpatient', handler: () => {} })
  inTransactionHooks.register(UNDECLARED_PUB_HOOK, { subscriberModuleId: 'outpatient', handler: () => {} })
  inTransactionHooks.register(dynamicToken, {})
  inTransactionHooks.publish(dynamicToken, {})
}
`,
    })
    const undeclaredResult = verifyPackageBoundaries(undeclaredFixture)
    expect(undeclaredResult.errors.some(e =>
      e.includes('modules/diagnostics/application/svc.ts')
      && e.includes('undeclared in-transaction hook publication "diagnostics.undeclared"'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('modules/outpatient/module.ts')
      && e.includes('undeclared in-transaction hook publisher')
      && e.includes('"diagnostics.undeclared"'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('modules/inpatient/module.ts')
      && e.includes('declares publishesHooks for "diagnostics.declared"')
      && e.includes('publisherModuleId is "diagnostics"'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('composition/undeclared-wiring.ts')
      && e.includes('must be defined inside its publisher module "apps/server/src/modules/diagnostics/"'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('composition/undeclared-wiring.ts')
      && e.includes('undeclared in-transaction hook registration for "diagnostics.declared"')
      && e.includes('subscriber "outpatient" must declare it in subscribesHooks'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('composition/undeclared-wiring.ts')
      && e.includes('undeclared in-transaction hook registration for "diagnostics.undeclared"')
      && e.includes('publisher "diagnostics" must declare it in publishesHooks'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('composition/undeclared-wiring.ts')
      && e.includes('in-transaction hook registration must pass a statically analyzable InTransactionHookToken'),
    )).toBe(true)
    expect(undeclaredResult.errors.some(e =>
      e.includes('composition/undeclared-wiring.ts')
      && e.includes('publish() must pass a statically analyzable InTransactionHookToken'),
    )).toBe(true)
  })

  it('enforces lexical scoping, aliased token factories, private-field & computed calls, and imported hook array diagnostics in hook verification', () => {
    const kernelStub = `
export function createInTransactionHookToken<Payload>(
  id: string,
  options: { readonly publisherModuleId: string },
) {
  return { id, publisherModuleId: options.publisherModuleId } as { readonly id: string; readonly publisherModuleId: string; readonly __p?: Payload }
}
export class InTransactionHookRegistry {
  register(_token: unknown, _options: unknown) {}
  publish(_token: unknown, _payload: unknown, _options?: unknown) {}
}
`

    // (a) Cross-function same-name local consts MUST stay lexically isolated; parameter shadowing & mutable let MUST NOT alias to declared tokens.
    const scopingFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/diagnostics/ports.ts': `
import { createInTransactionHookToken } from '../../kernel/index.ts'
export const DECLARED_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.scoped.declared', {
  publisherModuleId: 'diagnostics',
})
export const UNDECLARED_HOOK = createInTransactionHookToken<{ id: string }>('diagnostics.scoped.undeclared', {
  publisherModuleId: 'diagnostics',
})
`,
      'apps/server/src/modules/diagnostics/module.ts': `
import { DECLARED_HOOK } from './ports.ts'
export const diagnosticsModule = {
  id: 'diagnostics',
  worlds: ['sandbox', 'live'],
  publishesHooks: [DECLARED_HOOK],
} as const
`,
      'apps/server/src/modules/diagnostics/application/scoping.ts': `
import { DECLARED_HOOK, UNDECLARED_HOOK } from '../ports.ts'
type Tx = { publishHook(token: unknown, payload: unknown): void }

export function fnA(tx: Tx) {
  const token = DECLARED_HOOK
  tx.publishHook(token, { id: 'a' })
}

export function fnB(tx: Tx) {
  const token = UNDECLARED_HOOK
  tx.publishHook(token, { id: 'b' })
}

export function paramShadow(tx: Tx, DECLARED_HOOK: unknown) {
  tx.publishHook(DECLARED_HOOK, { id: 'shadow' })
}

export function mutableLet(tx: Tx, dynamicFlag: boolean) {
  let token = DECLARED_HOOK
  if (dynamicFlag) {
    token = UNDECLARED_HOOK
  }
  tx.publishHook(token, { id: 'let' })
}
`,
    })
    const scopingResult = verifyPackageBoundaries(scopingFixture)
    expect(scopingResult.errors.some(e =>
      e.includes('scoping.ts:12:')
      && e.includes('undeclared in-transaction hook publication "diagnostics.scoped.undeclared"'),
    )).toBe(true)
    expect(scopingResult.errors.some(e =>
      e.includes('scoping.ts:16:')
      && e.includes('publishHook() must pass a statically analyzable InTransactionHookToken'),
    )).toBe(true)
    expect(scopingResult.errors.some(e =>
      e.includes('scoping.ts:24:')
      && e.includes('publishHook() must pass a statically analyzable InTransactionHookToken'),
    )).toBe(true)
    // fnA's valid scoped const publication must NOT produce any false positive.
    expect(scopingResult.errors.some(e => e.includes('scoping.ts:7:'))).toBe(false)

    // (b) Aliased & namespace createInTransactionHookToken imports, private #inTransactionHooks & typed aliases,
    //     computed ['register']/['publishHook'], spread/const options, publish options.publisherModuleId,
    //     import-then-export chains, and accurate imported array filePath:line reporting.
    const aliasAndReceiverFixture = createFixture({
      'apps/server/src/kernel/index.ts': kernelStub,
      'apps/server/src/modules/diagnostics/ports.ts': `
import { createInTransactionHookToken as makeHook } from '../../kernel/index.ts'
import * as kernelHooks from '../../kernel/index.ts'
export const ALIASED_DECLARED_HOOK = makeHook<{ id: string }>('diagnostics.aliased.declared', {
  publisherModuleId: 'diagnostics',
})
export const NAMESPACE_UNDECLARED_HOOK = kernelHooks.createInTransactionHookToken<{ id: string }>('diagnostics.ns.undeclared', {
  publisherModuleId: 'diagnostics',
})
export const REEXPORTED_HOOKS = [
  ALIASED_DECLARED_HOOK,
] as const
`,
      'apps/server/src/modules/diagnostics/barrel.ts': `
import { ALIASED_DECLARED_HOOK, REEXPORTED_HOOKS } from './ports.ts'
export { ALIASED_DECLARED_HOOK, REEXPORTED_HOOKS }
`,
      'apps/server/src/modules/diagnostics/index.ts': `
export { ALIASED_DECLARED_HOOK, NAMESPACE_UNDECLARED_HOOK } from './ports.ts'
`,
      'apps/server/src/modules/diagnostics/module.ts': `
import { REEXPORTED_HOOKS } from './barrel.ts'
export const diagnosticsModule = {
  id: 'diagnostics',
  worlds: ['sandbox', 'live'],
  publishesHooks: REEXPORTED_HOOKS,
} as const
`,
      'apps/server/src/modules/billing/ports.ts': `
import { createInTransactionHookToken as makeHook } from '../../kernel/index.ts'
export const BILLING_HOOK = makeHook<{ id: string }>('billing.imported.array', {
  publisherModuleId: 'billing',
})
export const BAD_IDENTITY_SUBS = [
  BILLING_HOOK,
] as const
`,
      'apps/server/src/modules/billing/module.ts': `
import { BILLING_HOOK } from './ports.ts'
export const billingModule = {
  id: 'billing',
  worlds: ['sandbox', 'live'],
  publishesHooks: [BILLING_HOOK],
} as const
`,
      'apps/server/src/modules/identity/module.ts': `
import { BAD_IDENTITY_SUBS } from '../billing/ports.ts'
export const identityModule = {
  id: 'identity',
  worlds: ['sandbox', 'live'],
  subscribesHooks: BAD_IDENTITY_SUBS,
} as const
`,
      'apps/server/src/modules/diagnostics/application/computed.ts': `
import type { InTransactionHookRegistry } from '../../../kernel/index.ts'
import { ALIASED_DECLARED_HOOK, NAMESPACE_UNDECLARED_HOOK } from '../ports.ts'
export function fireComputed(
  tx: { publishHook(token: unknown, payload: unknown): void },
  reg: InTransactionHookRegistry,
) {
  tx['publishHook'](NAMESPACE_UNDECLARED_HOOK, { id: '1' })
  reg['publish'](ALIASED_DECLARED_HOOK, { id: '2' }, { publisherModuleId: 'outpatient' })
}
`,
      'apps/server/src/composition/private-wiring.ts': `
import type { InTransactionHookRegistry } from '../kernel/index.ts'
import { ALIASED_DECLARED_HOOK } from '../modules/diagnostics/index.ts'
export class PrivateFieldWirer {
  readonly #inTransactionHooks: InTransactionHookRegistry
  readonly #aliasReg: InTransactionHookRegistry
  constructor(hooks: InTransactionHookRegistry) {
    this.#inTransactionHooks = hooks
    this.#aliasReg = hooks
  }
  wire(dynamicTok: unknown) {
    const baseOpts = { subscriberModuleId: 'outpatient' } as const
    const fullOpts = { ...baseOpts, handler: () => {} }
    this.#inTransactionHooks['register'](ALIASED_DECLARED_HOOK, fullOpts)
    this.#aliasReg.register(dynamicTok, {})
  }
}
`,
    })
    const aliasResult = verifyPackageBoundaries(aliasAndReceiverFixture)
    // Accurate imported hook array filePath:line (points to billing/ports.ts line 7, NOT identity/module.ts!)
    expect(aliasResult.errors.some(e =>
      e.includes('modules/billing/ports.ts:7:')
      && e.includes('forbidden higher-to-lower in-transaction hook subscription')
      && e.includes('"identity" (L1)')
      && e.includes('"billing" (L2)'),
    )).toBe(true)
    // Computed ['publishHook'] catches namespace-imported undeclared hook.
    expect(aliasResult.errors.some(e =>
      e.includes('computed.ts:8:')
      && e.includes('undeclared in-transaction hook publication "diagnostics.ns.undeclared"'),
    )).toBe(true)
    // publish() checks options.publisherModuleId mismatch.
    expect(aliasResult.errors.some(e =>
      e.includes('computed.ts:9:')
      && e.includes('options.publisherModuleId "outpatient" conflicts with hook "diagnostics.aliased.declared" owner "diagnostics"'),
    )).toBe(true)
    // Private field #inTransactionHooks['register'] with spread/const opts catches undeclared outpatient subscription.
    expect(aliasResult.errors.some(e =>
      e.includes('private-wiring.ts:14:')
      && e.includes('undeclared in-transaction hook registration for "diagnostics.aliased.declared"')
      && e.includes('subscriber "outpatient" must declare it in subscribesHooks'),
    )).toBe(true)
    // Renamed private field typed InTransactionHookRegistry catches dynamic token registration.
    expect(aliasResult.errors.some(e =>
      e.includes('private-wiring.ts:15:')
      && e.includes('in-transaction hook registration must pass a statically analyzable InTransactionHookToken'),
    )).toBe(true)
  })

  it('enforces W1-3a module.ts worlds consistency against CLINMESH_MODULE_CATALOG', () => {
    const validFixture = createFixture({
      'apps/server/src/modules/billing/module.ts': `
const BILLING_META = {
  id: 'billing',
  worlds: ['sandbox', 'live'],
} as const
export const billingModule = { ...BILLING_META }
`,
      'apps/server/src/modules/case-simulation/module.ts': `
const SIM_WORLDS = ['sandbox'] as const
export const caseSimulationModule = {
  id: 'case-simulation',
  worlds: SIM_WORLDS,
} as const
`,
      'apps/server/src/modules/agent-mirage/module.ts': `
export const agentMirageModule = {
  id: 'agent-mirage',
  worlds: ['sandbox'],
} as const
`,
      // Non-definition helper literal inside a valid module.ts MUST NOT falsely trigger missing-worlds error
      'apps/server/src/modules/inpatient/module.ts': `
export const helperStatus = { id: 'inpatient', status: 'ok' } as const
export const inpatientModule = {
  id: 'inpatient',
  worlds: ['sandbox', 'live'],
} as const
`,
    })
    expect(verifyPackageBoundaries(validFixture).errors).toEqual([])

    const invalidFixture = createFixture({
      // Mismatch: billing supports ['sandbox', 'live'] in catalog, declared ['sandbox']
      'apps/server/src/modules/billing/module.ts': `
const BILLING_META = {
  id: 'billing',
  worlds: ['sandbox'],
} as const
export const billingModule = { ...BILLING_META }
`,
      // Mismatch: case-simulation is sandbox-only in catalog, declared ['sandbox', 'live']
      'apps/server/src/modules/case-simulation/module.ts': `
export const caseSimulationModule = {
  id: 'case-simulation',
  worlds: ['sandbox', 'live'],
} as const
`,
      // Mismatch via spread override: metadata valid, exported object overrides with wrong worlds
      'apps/server/src/modules/outpatient/module.ts': `
const OUTPATIENT_META = {
  id: 'outpatient',
  worlds: ['sandbox', 'live'],
} as const
export const outpatientModule = {
  ...OUTPATIENT_META,
  worlds: ['live'],
} as const
`,
      // Missing worlds declaration entirely
      'apps/server/src/modules/pharmacy/module.ts': `
export const pharmacyModule = {
  id: 'pharmacy',
  requires: ['identity'],
} as const
`,
      // Non-static worlds expression
      'apps/server/src/modules/cds/module.ts': `
function computeWorlds(): string[] { return ['sandbox', 'live'] }
export const cdsModule = {
  id: 'cds',
  worlds: computeWorlds(),
} as const
`,
      // Duplicate world entry
      'apps/server/src/modules/agent-mirage/module.ts': `
export const agentMirageModule = {
  id: 'agent-mirage',
  worlds: ['sandbox', 'sandbox'],
} as const
`,
      // Opaque trailing spread fails closed (cannot bypass earlier valid META)
      'apps/server/src/modules/voice/overrides.ts': `
export const VOICE_OVERRIDE = { worlds: ['sandbox'] } as const
`,
      'apps/server/src/modules/voice/module.ts': `
import { VOICE_OVERRIDE } from './overrides.ts'
const VOICE_META = {
  id: 'voice',
  worlds: ['sandbox', 'live'],
} as const
export const voiceModule = { ...VOICE_META, ...VOICE_OVERRIDE }
`,
      // Static computed key ['worlds'] is evaluated and fails on mismatch
      'apps/server/src/modules/lakehouse/module.ts': `
export const lakehouseModule = {
  id: 'lakehouse',
  ['worlds']: ['sandbox'],
} as const
`,
      // Dynamic computed key fails closed
      'apps/server/src/modules/diagnostics/module.ts': `
function dynamicKey(): string { return 'worlds' }
const DIAG_META = {
  id: 'diagnostics',
  worlds: ['sandbox', 'live'],
} as const
export const diagnosticsModule = {
  ...DIAG_META,
  [dynamicKey()]: ['sandbox'],
}
`,
      // Getter accessor for worlds fails closed
      'apps/server/src/modules/drg-cn/module.ts': `
export const drgModule = {
  id: 'drg-cn',
  get worlds() { return ['sandbox', 'live'] },
}
`,
    })

    const invalidResult = verifyPackageBoundaries(invalidFixture)
    expect(invalidResult.errors).toHaveLength(10)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/billing/module.ts:4:')
      && e.includes('declares worlds [sandbox]')
      && e.includes('expected [sandbox, live]'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/case-simulation/module.ts:4:')
      && e.includes('declares worlds [sandbox, live]')
      && e.includes('expected [sandbox]'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/outpatient/module.ts:8:')
      && e.includes('declares worlds [live]')
      && e.includes('expected [sandbox, live]'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/pharmacy/module.ts:')
      && e.includes('must statically declare "worlds"'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/cds/module.ts:5:')
      && e.includes('must be a static string-literal array'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/agent-mirage/module.ts:4:')
      && e.includes('declares worlds [sandbox, sandbox]')
      && e.includes('expected [sandbox]'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/voice/module.ts:7:')
      && e.includes('cannot be statically verified')
      && e.includes('VOICE_OVERRIDE'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/lakehouse/module.ts:4:')
      && e.includes('declares worlds [sandbox]')
      && e.includes('expected [sandbox, live]'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/diagnostics/module.ts:9:')
      && e.includes('cannot be statically verified')
      && e.includes('computed property key'),
    )).toBe(true)
    expect(invalidResult.errors.some(e =>
      e.includes('modules/drg-cn/module.ts:4:')
      && e.includes('cannot be statically verified')
      && e.includes('accessor or method'),
    )).toBe(true)
  })

  it('blocks direct SQL access to scenario_epoch_state outside kernel/business-clock.ts and ratchets stale/duplicate allowlist entries', () => {
    expect([...SCENARIO_EPOCH_STATE_OWNER_FILES].toSorted()).toEqual([
      'apps/server/src/kernel/business-clock.ts',
      'apps/server/src/kernel/table-ownership.ts',
    ])
    expect([...LEGACY_SCENARIO_EPOCH_STATE_SQL_ALLOWLIST]).toEqual([
      'apps/server/src/infrastructure/sqlite/payment-cutover.ts',
    ])

    const allowedFixture = createFixture({
      'apps/server/src/kernel/business-clock.ts': `
export function readVirtualTimeSql(): string {
  return 'SELECT virtual_time, clock_revision FROM scenario_epoch_state WHERE workspace_id = ? AND epoch = ?'
}
`,
      'apps/server/src/kernel/table-ownership.ts': `
export const TABLE_PREFIX_OWNERSHIP = [] as const
export const TABLE_OWNERSHIP_MANIFEST = {
  scenario_epoch_state: { owner: 'kernel' },
} as const
`,
      'apps/server/src/infrastructure/sqlite/payment-cutover.ts': `
export function checkEpochSql(): string {
  return 'SELECT 1 FROM workspace_epoch e JOIN scenario_epoch_state s USING (workspace_id, epoch)'
}
`,
      // Test files under apps/server/src/** are not restricted by the production runtime source gate.
      'apps/server/src/kernel/clock.test.ts': `
export const testSql = 'SELECT virtual_time FROM scenario_epoch_state'
`,
    })
    // Without explicit allowlist (non-default fixture root), payment-cutover.ts is rejected.
    expect(verifyPackageBoundaries(allowedFixture).errors.some(e =>
      e.includes('apps/server/src/infrastructure/sqlite/payment-cutover.ts:3:')
      && e.includes('scenario_epoch_state'),
    )).toBe(true)
    // With the explicit allowlist ratchet matching payment-cutover.ts, verification passes.
    expect(verifyPackageBoundaries(allowedFixture, {
      scenarioEpochStateSqlAllowlist: ['apps/server/src/infrastructure/sqlite/payment-cutover.ts'],
    }).errors).toEqual([])

    // Stale ratchet entry (file no longer queries scenario_epoch_state) fails closed.
    const staleFixture = createFixture({
      'apps/server/src/infrastructure/sqlite/payment-cutover.ts': `
export function checkEpochSql(): string {
  return 'SELECT 1 FROM workspace_epoch'
}
`,
    })
    const staleResult = verifyPackageBoundaries(staleFixture, {
      scenarioEpochStateSqlAllowlist: ['apps/server/src/infrastructure/sqlite/payment-cutover.ts'],
    })
    expect(staleResult.errors.some(e =>
      e.includes('stale scenario_epoch_state SQL allowlist entry')
      && e.includes('apps/server/src/infrastructure/sqlite/payment-cutover.ts')
      && e.includes('LEGACY_SCENARIO_EPOCH_STATE_SQL_ALLOWLIST'),
    )).toBe(true)

    // Duplicate ratchet entry fails closed.
    const dupResult = verifyPackageBoundaries(allowedFixture, {
      scenarioEpochStateSqlAllowlist: [
        'apps/server/src/infrastructure/sqlite/payment-cutover.ts',
        'apps/server/src/infrastructure/sqlite/payment-cutover.ts',
      ],
    })
    expect(dupResult.errors.some(e =>
      e.includes('duplicate scenario_epoch_state SQL allowlist entry')
      && e.includes('apps/server/src/infrastructure/sqlite/payment-cutover.ts'),
    )).toBe(true)

    const rejectedFixture = createFixture({
      'apps/server/src/infrastructure/sqlite/rogue-clock-reader.ts': `
export const sql = 'SELECT virtual_time FROM scenario_epoch_state WHERE workspace_id = ?'
`,
      'apps/server/src/composition/rogue-adapter.ts': `
export const sql = 'SELECT virtual_time FROM scenario_epoch_state WHERE workspace_id = ?'
`,
      'apps/server/src/kernel/rogue-kernel-helper.ts': `
export const sql = 'UPDATE scenario_epoch_state SET virtual_time = ?'
`,
      'apps/server/src/modules/outpatient/infra/rogue-repo.ts': `
export const sql = 'DELETE FROM scenario_epoch_state WHERE workspace_id = ?'
`,
    })
    const rejectedResult = verifyPackageBoundaries(rejectedFixture)
    expect(rejectedResult.errors.some(e =>
      e.includes('apps/server/src/infrastructure/sqlite/rogue-clock-reader.ts:2:')
      && e.includes('scenario_epoch_state')
      && e.includes('kernel/business-clock.ts'),
    )).toBe(true)
    expect(rejectedResult.errors.some(e =>
      e.includes('apps/server/src/composition/rogue-adapter.ts:2:')
      && e.includes('scenario_epoch_state')
      && e.includes('kernel/business-clock.ts'),
    )).toBe(true)
    expect(rejectedResult.errors.some(e =>
      e.includes('apps/server/src/kernel/rogue-kernel-helper.ts:2:')
      && e.includes('scenario_epoch_state')
      && e.includes('kernel/business-clock.ts'),
    )).toBe(true)
    expect(rejectedResult.errors.some(e =>
      e.includes('apps/server/src/modules/outpatient/infra/rogue-repo.ts:2:')
      && e.includes('scenario_epoch_state')
      && e.includes('kernel/business-clock.ts'),
    )).toBe(true)
  })

  it('forbids apps/server/src, apps/web/src, and packages/*/src from importing benchmarks, docs portal, or scripts/dev (#743)', () => {
    const fixture = createFixture({
      'apps/server/src/rogue-bench.ts': `
import { run } from '../benchmarks/run-benchmark.ts'
export const x = run
`,
      'apps/server/src/rogue-dev-launcher.ts': `
import { start } from '../../../scripts/dev/dev-lan.ts'
export const y = start
`,
      'apps/web/src/shell/rogue-docs.ts': `
import { docs } from '@clinmesh/docs'
export const z = docs
`,
      'apps/web/src/shell/rogue-docs-rel.ts': `
import { x } from '../../../docs/src/index.ts'
export const w = x
`,
      'packages/ui/src/rogue-shared-docs.ts': `
import { docs } from '@clinmesh/docs'
export const s1 = docs
`,
      'packages/core/src/rogue-shared-bench.ts': `
import { tasks } from '../../../apps/server/benchmarks/agent-harness/backend-tasks.ts'
export const s2 = tasks
`,
      'packages/contracts/src/rogue-shared-dev.ts': `
import { dev } from '../../../scripts/dev/dev-lan.ts'
export const s3 = dev
`,
    })
    const result = verifyPackageBoundaries(fixture)
    expect(result.errors.some(e =>
      e.includes('apps/server/src/rogue-bench.ts:2:')
      && e.includes('agent benchmarks'),
    )).toBe(true)
    expect(result.errors.some(e =>
      e.includes('apps/server/src/rogue-dev-launcher.ts:2:')
      && e.includes('local dev launcher'),
    )).toBe(true)
    expect(result.errors.some(e =>
      e.includes('apps/web/src/shell/rogue-docs.ts:2:')
      && e.includes('documentation portal package'),
    )).toBe(true)
    expect(result.errors.some(e =>
      e.includes('apps/web/src/shell/rogue-docs-rel.ts:2:')
      && e.includes('documentation portal'),
    )).toBe(true)
    expect(result.errors.some(e =>
      e.includes('packages/ui/src/rogue-shared-docs.ts:2:')
      && e.includes('documentation portal package'),
    )).toBe(true)
    expect(result.errors.some(e =>
      e.includes('packages/core/src/rogue-shared-bench.ts:2:')
      && e.includes('agent benchmarks'),
    )).toBe(true)
    expect(result.errors.some(e =>
      e.includes('packages/contracts/src/rogue-shared-dev.ts:2:')
      && e.includes('local dev launcher'),
    )).toBe(true)
  })

  it('enforces one-way L2 cds -> clinical-evidence dependency (allows ports.ts one-way, rejects reverse cycle or sandbox import)', () => {
    const validOneWayFixture = createFixture({
      'apps/server/src/modules/clinical-evidence/ports.ts': `
export interface ClinicalEvidencePort { readonly ok: true }
export interface DiseasePackExamScorerPort { score(): number }
`,
      'apps/server/src/modules/clinical-evidence/index.ts': `
export type { ClinicalEvidencePort, DiseasePackExamScorerPort } from './ports.ts'
`,
      'apps/server/src/modules/cds/ports.ts': `
import type { ClinicalEvidencePort } from '../clinical-evidence/ports.ts'
export interface CdsPort { readonly evidence?: ClinicalEvidencePort }
`,
      'apps/server/src/modules/cds/application/prompt-card.ts': `
import type { ClinicalEvidencePort } from '../../clinical-evidence/ports.ts'
export function run(evidence: ClinicalEvidencePort): boolean { return evidence.ok }
`,
    })
    expect(verifyPackageBoundaries(validOneWayFixture).errors).toEqual([])

    const cycleFixture = createFixture({
      'apps/server/src/modules/clinical-evidence/ports.ts': `
import type { CdsPort } from '../cds/ports.ts'
export interface ClinicalEvidencePort { readonly cds?: CdsPort }
`,
      'apps/server/src/modules/cds/ports.ts': `
import type { ClinicalEvidencePort } from '../clinical-evidence/ports.ts'
export interface CdsPort { readonly evidence?: ClinicalEvidencePort }
`,
    })
    const cycleResult = verifyPackageBoundaries(cycleFixture)
    expect(cycleResult.errors.some(e => e.includes('cyclic dependency across server modules') && e.includes('cds') && e.includes('clinical-evidence'))).toBe(true)

    const sandboxLeakFixture = createFixture({
      'apps/server/src/modules/case-simulation/ports.ts': 'export interface SimPort { readonly id: string }\n',
      'apps/server/src/modules/clinical-evidence/application/leak.ts': `
import type { SimPort } from '../../case-simulation/ports.ts'
export type Leak = SimPort
`,
    })
    const leakResult = verifyPackageBoundaries(sandboxLeakFixture)
    expect(leakResult.errors.some(e =>
      e.includes('modules/clinical-evidence/application/leak.ts:2:')
      && e.includes('case-simulation'),
    )).toBe(true)
  })

  it('enforces W2-10 hospital protocol boundary gate: blocks HL7 v2, SOAP, HL7 v3, CDA, and FHIR R4 converter deps while allowing generic XML/JSON parsers', () => {
    // Matcher unit assertions: legitimate XML/JSON/workspace deps are allowed
    expect(matchForbiddenHospitalProtocolDependency('fast-xml-parser')).toBeUndefined()
    expect(matchForbiddenHospitalProtocolDependency('yaml')).toBeUndefined()
    expect(matchForbiddenHospitalProtocolDependency('@clinmesh/contracts/fhir')).toBeUndefined()
    expect(matchForbiddenHospitalProtocolDependency('./hl7-notes.ts')).toBeUndefined()

    // Forbidden hospital wire-protocol parsers are matched accurately
    expect(matchForbiddenHospitalProtocolDependency('simple-hl7')?.category).toBe('hl7-v2')
    expect(matchForbiddenHospitalProtocolDependency('node-hl7-client')?.category).toBe('hl7-v2')
    expect(matchForbiddenHospitalProtocolDependency('mllp-node')?.category).toBe('hl7-v2')
    expect(matchForbiddenHospitalProtocolDependency('soap')?.category).toBe('soap')
    expect(matchForbiddenHospitalProtocolDependency('strong-soap')?.category).toBe('soap')
    expect(matchForbiddenHospitalProtocolDependency('hl7-v3-parser')?.category).toBe('hl7-v3')
    expect(matchForbiddenHospitalProtocolDependency('cda-parser')?.category).toBe('cda')
    expect(matchForbiddenHospitalProtocolDependency('@medplum/ccda')?.category).toBe('cda')
    expect(matchForbiddenHospitalProtocolDependency('blue-button')?.category).toBe('cda')
    expect(matchForbiddenHospitalProtocolDependency('fhir-r4-converter')?.category).toBe('fhir-r4-converter')

    const badFixture = createFixture({
      'apps/server/package.json': JSON.stringify({
        name: '@clinmesh/server',
        dependencies: {
          'fast-xml-parser': '5.3.6',
          'simple-hl7': '2.0.0',
          soap: '1.1.0',
          'hl7-v3-parser': '0.1.0',
          '@medplum/ccda': '4.0.0',
        },
      }, null, 2),
      'apps/server/src/kernel/bad-hl7.ts': `
import hl7 from 'simple-hl7'
export const p = hl7
`,
      'apps/server/src/modules/clinical-evidence/application/bad-cda.ts': `
import { parseCda } from 'cda-parser'
import type { SoapClient } from 'strong-soap'
export type BadSoap = SoapClient
export const run = parseCda
`,
      'apps/server/src/modules/diagnostics/application/bad-mllp.ts': `
export async function connectMllp(): Promise<unknown> {
  return import('mllp-node')
}
export type BadV3 = import('hl7-v3-parser').V3Message
`,
      'packages/contracts/src/bad-r4.ts': `
export { convert } from 'fhir-r4-converter'
`,
    })

    const badResult = verifyPackageBoundaries(badFixture)
    expect(badResult.errors.some(e => e.includes('apps/server/package.json') && e.includes('simple-hl7'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('apps/server/package.json') && e.includes('"soap"'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('apps/server/package.json') && e.includes('hl7-v3-parser'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('apps/server/package.json') && e.includes('@medplum/ccda'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('fast-xml-parser'))).toBe(false)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/kernel/bad-hl7.ts:2:') && e.includes('simple-hl7'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/modules/clinical-evidence/application/bad-cda.ts:2:') && e.includes('cda-parser'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/modules/clinical-evidence/application/bad-cda.ts:3:') && e.includes('strong-soap'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/modules/diagnostics/application/bad-mllp.ts:3:') && e.includes('mllp-node'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('apps/server/src/modules/diagnostics/application/bad-mllp.ts:5:') && e.includes('hl7-v3-parser'))).toBe(true)
    expect(badResult.errors.some(e => e.startsWith('packages/contracts/src/bad-r4.ts:2:') && e.includes('fhir-r4-converter'))).toBe(true)

    // Generic XML parser in legitimate infrastructure & peripheral protocol-edge adapter stay allowed
    const allowedFixture = createFixture({
      'apps/server/package.json': JSON.stringify({
        name: '@clinmesh/server',
        dependencies: {
          'fast-xml-parser': '5.3.6',
          yaml: '2.8.1',
        },
      }, null, 2),
      'apps/server/src/infrastructure/imaging-assets/xml-helper.ts': `
import { XMLParser } from 'fast-xml-parser'
export const parser = new XMLParser()
`,
      'apps/server/src/adapters/protocol-edge/hl7-edge.ts': `
import hl7 from 'simple-hl7'
export const edgeParser = hl7
`,
    })
    expect(verifyPackageBoundaries(allowedFixture).errors).toEqual([])
  })

  it('enforces W2-10 bidirectional isolation of reference adapters: core/modules must not import adapters/** and adapters/** must not import modules/** or runtime.ts', () => {
    const validFixture = createFixture({
      'apps/server/src/kernel/capability-ports.ts': 'export interface ExternalAdapterBinding { readonly providerModuleId?: string }\n',
      'apps/server/src/kernel/index.ts': 'export type { ExternalAdapterBinding } from "./capability-ports.ts"\n',
      'apps/server/src/adapters/sync-query-adapters.ts': `
import type { ExternalAdapterBinding } from '../kernel/index.ts'
export const refAdapterBinding: ExternalAdapterBinding = { providerModuleId: 'reference-external-adapters' }
`,
    })
    expect(verifyPackageBoundaries(validFixture).errors).toEqual([])

    const badFixture = createFixture({
      'apps/server/src/runtime.ts': 'export const runtimeMarker = true\n',
      'apps/server/src/modules/cds/ports.ts': 'export interface CdsPort { readonly ok: boolean }\n',
      'apps/server/src/adapters/sync-query-adapters.ts': 'export const refAdapter = { portKey: "medication-list" }\n',
      'apps/server/src/adapters/bad-module-import.ts': `
import type { CdsPort } from '../modules/cds/ports.ts'
export type BadCds = CdsPort
`,
      'apps/server/src/adapters/bad-runtime-import.ts': `
import { runtimeMarker } from '../runtime.ts'
export const badRuntime = runtimeMarker
`,
      'apps/server/src/modules/cds/application/leak-adapter.ts': `
import { refAdapter } from '../../../adapters/sync-query-adapters.ts'
export const leaked = refAdapter
`,
      'apps/server/src/kernel/leak-adapter.ts': `
import { refAdapter } from '../adapters/sync-query-adapters.ts'
export const leaked = refAdapter
`,
    })
    const badResult = verifyPackageBoundaries(badFixture)
    expect(badResult.errors.some(e =>
      e.startsWith('apps/server/src/modules/cds/application/leak-adapter.ts:2:')
      && e.includes('apps/server/src/adapters/sync-query-adapters.ts'),
    )).toBe(true)
    expect(badResult.errors.some(e =>
      e.startsWith('apps/server/src/kernel/leak-adapter.ts:2:')
      && e.includes('apps/server/src/adapters/sync-query-adapters.ts'),
    )).toBe(true)
    expect(badResult.errors.some(e =>
      e.startsWith('apps/server/src/adapters/bad-module-import.ts:2:')
      && e.includes('apps/server/src/modules/cds/ports.ts'),
    )).toBe(true)
    expect(badResult.errors.some(e =>
      e.startsWith('apps/server/src/adapters/bad-runtime-import.ts:2:')
      && e.includes('apps/server/src/runtime.ts'),
    )).toBe(true)
  })

  it('forbids core/domain server modules and web core/features from statically importing optional plugins or plugin-only deps (W2-7)', () => {
    expect([...OPTIONAL_SERVER_MODULES].toSorted()).toEqual([
      'agent-mirage',
      'collaboration-canvas',
      'drg-cn',
      'fhir-interop',
      'imaging-viewer',
      'lakehouse',
      'medical-spatial',
      'remote-distribution',
      'voice',
    ])
    expect([...WEB_PLUGIN_IDS].toSorted()).toEqual([
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'medical-spatial',
      'remote-distribution',
    ])

    const badFixture = createFixture({
      'apps/server/src/modules/collaboration-canvas/index.ts': 'export const canvas = 1\n',
      'apps/server/src/modules/remote-distribution/ports.ts': 'export interface RemotePort { ok: boolean }\n',
      'apps/server/src/modules/agent-runtime/application/bad-canvas.ts': `
import { canvas } from '../../collaboration-canvas/index.ts'
import { startDaemon } from '@open-artifact/harness-kit'
export const bad = [canvas, startDaemon]
`,
      'apps/server/src/modules/data-governance/application/bad-remote.ts': `
import type { RemotePort } from '../../remote-distribution/ports.ts'
export type Bad = RemotePort
`,
      'apps/server/src/modules/inpatient/application/bad-drg.ts': `
import { x } from '../../drg-cn/index.ts'
export const badDrg = x
`,
      'apps/server/src/modules/drg-cn/index.ts': 'export const x = 1\n',
      'apps/server/src/modules/medical-spatial/index.ts': 'export const ms = 1\n',
      'apps/server/src/modules/diagnostics/application/bad-spatial.ts': `
import { ms } from '../../medical-spatial/index.ts'
import { createStudioRuntime } from '@medical-spatial/host/runtime'
import { init } from '@cornerstonejs/core'
export const badSpatial = [ms, createStudioRuntime, init]
`,
      'apps/web/src/plugins/imaging-viewer/plugin.tsx': 'export const ImagingViewer = () => null\n',
      'apps/web/src/plugins/collaboration-canvas/plugin.tsx': 'export const OpenArtifactFrame = () => null\n',
      'apps/web/src/plugins/medical-spatial/plugin.tsx': 'export const MedicalSpatialWorkbench = () => null\n',
      'apps/web/src/plugins/unknown-plugin/plugin.tsx': 'export const nope = 1\n',
      'apps/web/src/features/outpatient/bad-imaging.tsx': `
import { ImagingViewer } from '../../plugins/imaging-viewer/plugin.tsx'
import { MedicalSpatialWorkbench } from '../../plugins/medical-spatial/plugin.tsx'
import OpenSeadragon from 'openseadragon'
import { init as initCs } from '@cornerstonejs/core'
import { MedicalSpatial } from '@medical-spatial/host/react'
export const bad = [ImagingViewer, MedicalSpatialWorkbench, OpenSeadragon, initCs, MedicalSpatial]
`,
      'apps/web/src/shell/bad-canvas.tsx': `
import { OpenArtifactFrame } from '../plugins/collaboration-canvas/plugin.tsx'
import { embedArtifact } from '@open-artifact/harness-kit/embed'
export const bad = [OpenArtifactFrame, embedArtifact]
`,
    })

    const badResult = verifyPackageBoundaries(badFixture)
    expect(badResult.errors.some(e => e.includes('agent-runtime/application/bad-canvas.ts') && e.includes('collaboration-canvas'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('agent-runtime/application/bad-canvas.ts') && e.includes('@open-artifact/harness-kit'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('data-governance/application/bad-remote.ts') && e.includes('remote-distribution'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('inpatient/application/bad-drg.ts') && e.includes('drg-cn'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('diagnostics/application/bad-spatial.ts') && e.includes('medical-spatial'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('diagnostics/application/bad-spatial.ts') && e.includes('@medical-spatial/host/runtime'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('diagnostics/application/bad-spatial.ts') && e.includes('@cornerstonejs/core'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('plugins/unknown-plugin/plugin.tsx') && e.includes('WEB_PLUGIN_IDS'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('features/outpatient/bad-imaging.tsx') && e.includes('imaging-viewer'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('features/outpatient/bad-imaging.tsx') && e.includes('medical-spatial'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('features/outpatient/bad-imaging.tsx') && e.includes('@medical-spatial/host/react'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('features/outpatient/bad-imaging.tsx') && e.includes('@cornerstonejs/core'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('features/outpatient/bad-imaging.tsx') && e.includes('openseadragon'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('shell/bad-canvas.tsx') && e.includes('collaboration-canvas'))).toBe(true)
    expect(badResult.errors.some(e => e.includes('shell/bad-canvas.tsx') && e.includes('@open-artifact/harness-kit/embed'))).toBe(true)

    const goodFixture = createFixture({
      'apps/server/src/modules/collaboration-canvas/application/svc.ts': `
import type { Protocol } from '@open-artifact/protocol'
export type GoodServerCanvas = Protocol
`,
      'apps/server/src/modules/medical-spatial/application/adapter.ts': `
import type { StudioRuntime } from '@medical-spatial/host/runtime'
export type GoodServerSpatial = StudioRuntime
`,
      'apps/web/src/shell/plugin-contracts.ts': 'export interface ViewerProps { id: string }\n',
      'apps/web/src/shell/plugin-registry.tsx': `
const loaders = import.meta.glob('../plugins/*/plugin.tsx')
export { loaders }
`,
      'apps/web/src/plugins/imaging-viewer/slide.tsx': `
import type OpenSeadragon from 'openseadragon'
export type GoodViewer = OpenSeadragon
`,
      'apps/web/src/plugins/collaboration-canvas/frame.tsx': `
import { embedArtifact } from '@open-artifact/harness-kit/embed'
export const goodFrame = embedArtifact
`,
      'apps/web/src/features/outpatient/imaging-page.tsx': `
import { loaders } from '../../shell/plugin-registry.tsx'
export const ok = loaders
`,
    })
    expect(verifyPackageBoundaries(goodFixture).errors).toEqual([])
  })

  it('forbids any server runtime module from importing disease pack files or dynamically loading non-literal scripts, while allowing optional-plugin-loader (W5-1a)', () => {
    const badFixture = createFixture({
      'apps/server/disease-packs/demo-pack/operators/calc.js': 'export default function() { return 1 }\n',
      'apps/server/src/modules/clinical-evidence/application/bad-import.ts': `
import calc from '../../../../disease-packs/demo-pack/operators/calc.js'
export const x = calc
`,
      'apps/server/src/modules/clinical-evidence/application/bad-dynamic.ts': `
export async function loadOp(p: string) {
  return import(p)
}
`,
      'apps/server/src/modules/cds/application/bad-non-ce-dynamic.ts': `
export async function loadExternalOp(p: string) {
  return import(p)
}
`,
      'apps/server/src/modules/pharmacy/application/bad-non-ce-pack-import.ts': `
export async function loadPackScript() {
  return import('../../../../disease-packs/demo-pack/operators/calc.js')
}
`,
      'apps/server/src/optional-plugin-loader.ts': `
export async function loadAllowlistedPlugin(url: string) {
  return import(url)
}
`,
    })
    const result = verifyPackageBoundaries(badFixture)
    expect(result.errors.some(e => e.includes('bad-import.ts') && e.includes('never import disease pack'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-dynamic.ts') && e.includes('never dynamically import'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-non-ce-dynamic.ts') && e.includes('never dynamically import'))).toBe(true)
    expect(result.errors.some(e => e.includes('bad-non-ce-pack-import.ts') && e.includes('never import disease pack'))).toBe(true)
    expect(result.errors.some(e => e.includes('optional-plugin-loader.ts'))).toBe(false)
  })
})

it.each(['preact', 'zod', 'chart.js', '@clinmesh/openui/clinical', '@tanstack/react-query', '../../web/src/app.tsx', '@clinmesh/contracts', '@clinmesh/core', '@medical-spatial/host/react', '@cornerstonejs/core'])('blocks indirect patient dependency %s', dep => {
  const root = createFixture({
    'apps/patient-h5/src/main.tsx': "import './helper.ts'",
    'apps/patient-h5/src/helper.ts': 'void import(' + JSON.stringify(dep) + ')',
  })
  expect(verifyPackageBoundaries(root).errors.join('\n')).toContain('patient-h5/src/helper.ts')
})

it('allows React 19, @clinmesh/ui, lucide-react, and @clinmesh/openui/patient in patient-h5', () => {
  const root = createFixture({
    'apps/patient-h5/src/main.tsx': `
import '@clinmesh/ui/styles.css'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Badge } from '@clinmesh/ui/components/badge'
import { Sparkles } from 'lucide-react'
import { LazyPatientOpenUiRenderer } from '@clinmesh/openui/patient'
export { useState, createRoot, Badge, Sparkles, LazyPatientOpenUiRenderer }
`,
  })
  expect(verifyPackageBoundaries(root).errors.filter(e => e.includes('patient-h5'))).toEqual([])
})

it('allows the shared visit fact display file in patient-h5 only with type-only contract imports', () => {
  const entry = "import { factLine } from '@clinmesh/contracts/visit-fact-display'\nexport { factLine }"
  const allowed = createFixture({
    'apps/patient-h5/src/main.tsx': entry,
    'packages/contracts/src/visit-fact-display.ts': "import type { VisitFact } from './visit-facts.ts'\nexport const factLine = (fact: VisitFact) => fact",
  })
  expect(verifyPackageBoundaries(allowed).errors.filter(e => e.includes('forbidden patient dependency'))).toEqual([])

  const runtime = createFixture({
    'apps/patient-h5/src/main.tsx': entry,
    'packages/contracts/src/visit-fact-display.ts': "import { visitFactVocabulary } from './visit-facts.ts'\nimport { z } from 'zod'\nexport const factLine = () => [visitFactVocabulary, z]",
  })
  const errors = verifyPackageBoundaries(runtime).errors.join('\n')
  expect(errors).toContain('visit-fact-display.ts: forbidden patient dependency ./visit-facts.ts')
  expect(errors).toContain('visit-fact-display.ts: forbidden patient dependency zod')
})

it('enforces 3-subpath isolation for packages/openui and server validator-only access', () => {
  const root = createFixture({
    'packages/openui/src/validator/bad.ts': `
import React from 'react'
import { Chart } from 'chart.js'
export { React, Chart }
`,
    'packages/openui/src/patient/bad.tsx': `
import { Chart } from 'chart.js'
import { LazyOpenUiWidgetRenderer } from '../clinical/lazy-openui-renderer.tsx'
export { Chart, LazyOpenUiWidgetRenderer }
`,
    'apps/server/src/modules/outpatient/application/good.ts': `
import { validateClinMeshOpenUiProgram } from '@clinmesh/openui/validator'
export { validateClinMeshOpenUiProgram }
`,
    'apps/server/src/modules/outpatient/application/bad.ts': `
import { LazyPatientOpenUiRenderer } from '@clinmesh/openui/patient'
export { LazyPatientOpenUiRenderer }
`,
  })
  const errors = verifyPackageBoundaries(root).errors
  expect(errors.some(e => e.includes('packages/openui/src/validator/bad.ts') && e.includes('react'))).toBe(true)
  expect(errors.some(e => e.includes('packages/openui/src/validator/bad.ts') && e.includes('chart.js'))).toBe(true)
  expect(errors.some(e => e.includes('packages/openui/src/patient/bad.tsx') && e.includes('chart.js'))).toBe(true)
  expect(errors.some(e => e.includes('packages/openui/src/patient/bad.tsx') && e.includes('clinical'))).toBe(true)
  expect(errors.some(e => e.includes('apps/server/src/modules/outpatient/application/bad.ts') && e.includes('@clinmesh/openui/patient'))).toBe(true)
  expect(errors.some(e => e.includes('apps/server/src/modules/outpatient/application/good.ts'))).toBe(false)
})
