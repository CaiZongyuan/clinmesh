import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiErrorSchema, doctorCaseDetailSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import { launchRoleSelectionResponseSchema } from '@clinmesh/contracts/launch'
import { capabilityMatrixResponseSchema } from '@clinmesh/contracts/runtime-assembly'
import { SignJWT, exportJWK, exportSPKI, generateKeyPair } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createReferencePatientEncounterFeedAdapter } from '../src/adapters/inbound-feed-adapters.ts'
import { createReferenceStaffIdentityAdapter } from '../src/adapters/sync-query-adapters.ts'
import { readServerConfig } from '../src/config.ts'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  PATIENT_ENCOUNTER_FEED_PORT,
  STAFF_IDENTITY_PORT,
  getTableOwner,
  getTablesByOwner,
  verifyTableOwnershipCoverage,
} from '../src/kernel/index.ts'
import {
  OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
  type OutpatientLaunchDirectIntakeInput,
  type OutpatientLaunchDirectIntakePort,
} from '../src/modules/identity/index.ts'
import { WIDGET_RUNTIME_CSP } from '../src/http/http-helpers.ts'
import {
  buildLaunchWorkbenchRedirectUrl,
  isHttpsTransportRequest,
  normalizeLaunchTicketContext,
} from '../src/modules/identity/domain/launch-context.ts'
import { createClinMeshRuntime, type ClinMeshSliceRuntime } from '../src/runtime.ts'

const DRIZZLE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../drizzle')
const AUTH_SECRET = 'test-auth-secret-with-at-least-32-characters'
const CURSOR_SECRET = 'test-cursor-secret-with-at-least-32-characters'
const DEMO_PASSWORD = 'ClinMesh-launch-test-2026!'
const TRUSTED_ISSUER = 'https://his.hospital.local'
const SECONDARY_ISSUER = 'https://emr.hospital.local'
const LAUNCH_AUDIENCE = 'https://clinmesh.hospital.local'

const tableInfoRowSchema = z.object({
  name: z.string(),
  notnull: z.number(),
  pk: z.number(),
  type: z.string(),
})

const indexInfoRowSchema = z.object({
  name: z.string(),
  seqno: z.number(),
})

const closeFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function extractCookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';', 1)[0]!
}

function seedMultiRoleClinician(
  database: ReturnType<typeof openClinMeshDatabase>,
  fhir: Awaited<ReturnType<typeof createClinMeshRuntime>>['fhir'],
  input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly nowIso: string
  },
) {
  const userId = 'user-multi-role-doctor'
  const actorId = 'actor-multi-role-doctor'
  const membershipId = 'membership-multi-role-doctor'
  const practitionerId = 'practitioner-multi-role-doctor'
  const nowMs = Date.parse(input.nowIso)
  const repoCtx = { epoch: input.epoch, workspaceId: input.workspaceId }

  database.driver.prepare(`
    INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
    VALUES (?, '王多岗医生', 'multi@demo.clinmesh.local', 1, NULL, ?, ?)
  `).run(userId, nowMs, nowMs)

  database.driver.prepare(`
    INSERT INTO workspace_membership (membership_id, workspace_id, user_id, actor_id, status, created_at)
    VALUES (?, ?, ?, ?, 'active', ?)
  `).run(membershipId, input.workspaceId, userId, actorId, input.nowIso)

  const roles = [
    {
      roleId: 'role-cardio-outpatient',
      roleCode: 'outpatient-doctor',
      orgId: 'org-cardiology',
      locId: 'clinic-cardiology-1',
      locName: '心内科门诊1诊室',
    },
    {
      roleId: 'role-cardio-inpatient',
      roleCode: 'inpatient-doctor',
      orgId: 'org-cardiology',
      locId: 'ward-cardiology',
      locName: '心内科病区',
    },
    {
      roleId: 'role-resp-inpatient',
      roleCode: 'inpatient-doctor',
      orgId: 'org-respiratory',
      locId: 'ward-respiratory',
      locName: '呼吸内科病区',
    },
    {
      roleId: 'role-multi-admin',
      roleCode: 'administrator',
      orgId: 'organization-clinmesh',
      locId: 'location-administrator',
      locName: '信息科管理台',
    },
  ] as const

  const insertBinding = database.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code,
      organization_id, location_id, active
    ) VALUES (?, ?, ?, ?, ?, ?, 1)
  `)
  const insertGrant = database.driver.prepare(`
    INSERT INTO membership_practitioner_role (
      membership_id, workspace_id, practitioner_role_id
    ) VALUES (?, ?, ?)
  `)

  fhir.create(repoCtx, {
    active: true,
    id: practitionerId,
    name: [{ text: '王多岗医生' }],
    resourceType: 'Practitioner',
  })

  for (const role of roles) {
    insertBinding.run(
      input.workspaceId,
      role.roleId,
      practitionerId,
      role.roleCode,
      role.orgId,
      role.locId,
    )
    insertGrant.run(membershipId, input.workspaceId, role.roleId)
    if (!fhir.exists(repoCtx, 'Organization', role.orgId)) {
      fhir.create(repoCtx, {
        active: true,
        id: role.orgId,
        name: role.orgId,
        resourceType: 'Organization',
      })
    }
    if (!fhir.exists(repoCtx, 'Location', role.locId)) {
      fhir.create(repoCtx, {
        id: role.locId,
        name: role.locName,
        resourceType: 'Location',
        status: 'active',
      })
    }
    fhir.create(repoCtx, {
      active: true,
      code: [{ coding: [{ code: role.roleCode, system: 'urn:clinmesh:role' }] }],
      id: role.roleId,
      location: [{ reference: `Location/${role.locId}` }],
      organization: { reference: `Organization/${role.orgId}` },
      practitioner: { reference: `Practitioner/${practitionerId}` },
      resourceType: 'PractitionerRole',
    })
  }

  return { actorId, membershipId, practitionerId, userId }
}

afterEach(async () => {
  while (closeFns.length > 0) {
    const close = closeFns.pop()!
    await close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { force: true, recursive: true })
  }
})

describe('Preview W2-14: clinical room SSO launch context exchange', () => {
  it('applies 0143_launch-ticket-jti.sql matching exact DDL, registers ownership & NON_AUTHORITATIVE_STATE_TABLES, and keeps 3-path canonicalStateHash deterministic', async () => {
    expect(getTableOwner('launch_ticket_jti')).toBe('identity')
    expect(getTablesByOwner('identity')).toContain('launch_ticket_jti')
    const coverage = verifyTableOwnershipCoverage()
    expect(coverage.ok).toBe(true)
    expect(coverage.unownedTables).toEqual([])
    expect(coverage.phantomTables).toEqual([])

    const dir = await makeTempDir('clinmesh-w2-14-migration-0143-')
    const targetMigration = '0143_launch-ticket-jti.sql'
    const fixedTimestamp = '2026-12-08T10:00:00.000Z'

    const seedDeterministicState = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000143' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
        VALUES ('ws-0143', 'Launch Migration Workspace', 'epoch-1', 1, ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at)
        VALUES ('ws-0143', 'epoch-1', 'active', 'scenario-0143', ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
        VALUES ('ws-0143', 'actor-clinician-assistant', 'agent', 'active', ?)
        ON CONFLICT (workspace_id, actor_id) DO NOTHING
      `).run(fixedTimestamp)
    }

    const preDir = join(dir, 'pre-0143')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < targetMigration)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // Path 1: Fresh database
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (freshDb.driver.open) freshDb.close() })
    const freshResult = applyMigrations(freshDb)
    expect(freshResult.applied).toContain(targetMigration)
    expect(freshResult.schemaVersion).toBe(expectedSchemaVersion())

    // Verify exact DDL columns, primary key, STRICT table, and expires_at index
    const columns = z.array(tableInfoRowSchema).parse(freshDb.driver.pragma('table_info("launch_ticket_jti")'))
    expect(columns).toEqual([
      { name: 'issuer', notnull: 1, pk: 1, type: 'TEXT' },
      { name: 'jti', notnull: 1, pk: 2, type: 'TEXT' },
      { name: 'expires_at', notnull: 1, pk: 0, type: 'TEXT' },
      { name: 'consumed_at', notnull: 1, pk: 0, type: 'TEXT' },
    ])
    const tableSql = freshDb.driver.prepare(`
      SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'launch_ticket_jti'
    `).get() as { sql: string }
    expect(tableSql.sql).toContain('STRICT')
    const indexCols = z.array(indexInfoRowSchema).parse(
      freshDb.driver.pragma('index_info("launch_ticket_jti_expires_idx")'),
    )
    expect(indexCols).toEqual([{ name: 'expires_at', seqno: 0 }])

    seedDeterministicState(freshDb)
    seedPatientChannelPrincipals(freshDb)
    const freshHashBeforeJti = canonicalStateHash(freshDb)

    // Verify launch_ticket_jti is excluded from canonicalStateHash (NON_AUTHORITATIVE_STATE_TABLES)
    freshDb.driver.prepare(`
      INSERT INTO launch_ticket_jti (issuer, jti, expires_at, consumed_at)
      VALUES ('https://his.hospital.local', 'jti-non-auth-1', '2026-12-08T10:01:00.000Z', ?)
    `).run(fixedTimestamp)
    expect(canonicalStateHash(freshDb)).toBe(freshHashBeforeJti)
    freshDb.close()

    // Path 2: Legacy pre-0143 database upgraded to latest
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedDeterministicState(legacyDb)
    expect(applyMigrations(legacyDb)).toEqual({
      applied: [targetMigration, '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHashBeforeJti)

    // Path 3: Backup and restore from upgraded database
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    expect(await restoreDatabase({
      authorityDatabasePath: legacyPath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: expectedSchemaVersion(),
    })).toMatchObject({
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })

    const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(canonicalStateHash(restoredDb)).toBe(freshHashBeforeJti)
    expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
  })

  it('verifies RS256 and ES256 signatures across kid rotation (JWKS file + remote JWKS), enforces timing/iss/aud/jti replay protection, and purges expired JTIs', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-asymmetric-')
    const rsaV1 = await generateKeyPair('RS256')
    const rsaV2 = await generateKeyPair('RS256')
    const ecV1 = await generateKeyPair('ES256')
    const ecV2 = await generateKeyPair('ES256')
    const rogueRsa = await generateKeyPair('RS256')

    const jwksFilePath = join(dir, 'hospital-jwks.json')
    const writeJwks = async (entries: ReadonlyArray<{ kid: string; alg: 'RS256' | 'ES256'; key: CryptoKey }>) => {
      const keys = await Promise.all(entries.map(async (entry) => ({
        ...(await exportJWK(entry.key)),
        alg: entry.alg,
        kid: entry.kid,
        use: 'sig',
      })))
      await writeFile(jwksFilePath, JSON.stringify({ keys }), 'utf8')
    }

    await writeJwks([
      { alg: 'RS256', key: rsaV1.publicKey, kid: 'rsa-v1' },
      { alg: 'ES256', key: ecV1.publicKey, kid: 'ec-v1' },
    ])

    let nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const infoLogs: string[] = []
    const warnLogs: string[] = []

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER, SECONDARY_ISSUER],
        audience: LAUNCH_AUDIENCE,
        clockToleranceSeconds: 5,
        jwksFilePath,
        logger: {
          info: message => infoLogs.push(String(message)),
          warn: message => warnLogs.push(String(message)),
        },
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => runtime.close())

    expect(runtime.identity.getLaunchSignatureMode()).toBe('asymmetric')
    expect(infoLogs.some(line => line.includes('launchSignature=asymmetric'))).toBe(true)
    expect(warnLogs).toEqual([])

    const signTicket = async (input: {
      alg: 'RS256' | 'ES256' | 'HS256'
      key: CryptoKey | Uint8Array
      kid?: string
      iss?: string
      aud?: string
      sub?: string
      iat?: number
      exp?: number
      nbf?: number
      jti?: string
      extra?: Record<string, unknown>
    }) => {
      const baseSec = Math.floor(nowMs / 1_000)
      const jwt = new SignJWT({
        fhirUser: 'Practitioner/practitioner-outpatient-doctor',
        intent: 'outpatient-consultation',
        patient: 'patient-demo-001',
        encounter: 'encounter-demo-001',
        ...input.extra,
      })
        .setProtectedHeader({
          alg: input.alg,
          ...(input.kid === undefined ? {} : { kid: input.kid }),
          typ: 'JWT',
        })
        .setIssuer(input.iss ?? TRUSTED_ISSUER)
        .setAudience(input.aud ?? LAUNCH_AUDIENCE)
        .setSubject(input.sub ?? 'practitioner-outpatient-doctor')
        .setJti(input.jti ?? `jti-${randomUUID()}`)
        .setIssuedAt(input.iat ?? baseSec)
        .setExpirationTime(input.exp ?? baseSec + 60)
      if (input.nbf !== undefined) jwt.setNotBefore(input.nbf)
      return jwt.sign(input.key)
    }

    const postExchange = (body: Record<string, unknown>) => runtime.app.request(
      '/api/his/v1/launch/context-exchange',
      {
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      },
    )

    // 1. RS256 (rsa-v1) succeeds with 303 + SameSite=Lax cookie + real Better Auth session
    const rsaV1Jti = 'jti-rsa-v1-001'
    const rsaV1Ticket = await signTicket({
      alg: 'RS256',
      jti: rsaV1Jti,
      key: rsaV1.privateKey,
      kid: 'rsa-v1',
    })
    const rsaResp = await postExchange({ ticket: rsaV1Ticket })
    expect(rsaResp.status).toBe(303)
    const rsaLocation = rsaResp.headers.get('location')
    expect(rsaLocation).toContain('/consultation?')
    expect(rsaLocation).toContain('practitionerRoleId=practitioner-role-outpatient-doctor')
    expect(rsaLocation).toContain('patientId=patient-demo-001')
    expect(rsaLocation).toContain('encounterId=encounter-demo-001')

    const rsaSetCookie = rsaResp.headers.get('set-cookie')
    expect(rsaSetCookie).toContain('HttpOnly')
    expect(rsaSetCookie).toContain('SameSite=Lax')
    expect(rsaSetCookie).not.toContain('SameSite=None')
    expect(rsaSetCookie).not.toContain('Partitioned')
    expect(rsaResp.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")

    const contextResp = await runtime.app.request('/api/auth/context', {
      headers: { cookie: extractCookiePair(rsaSetCookie) },
    })
    expect(contextResp.status).toBe(200)
    expect(sessionContextSchema.parse(await contextResp.json()).actor).toMatchObject({
      actorId: 'actor-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor',
    })

    // 2. Replaying the exact same (iss, jti) returns 401 LAUNCH_TICKET_REPLAYED
    const replayResp = await postExchange({ ticket: rsaV1Ticket })
    expect(replayResp.status).toBe(401)
    expect(apiErrorSchema.parse(await replayResp.json()).error.code).toBe('LAUNCH_TICKET_REPLAYED')

    // 3. Same jti from a DIFFERENT trusted issuer is distinct under PK(issuer, jti)
    const secondaryIssuerTicket = await signTicket({
      alg: 'ES256',
      iss: SECONDARY_ISSUER,
      jti: rsaV1Jti,
      key: ecV1.privateKey,
      kid: 'ec-v1',
    })
    const ecResp = await postExchange({ ticket: secondaryIssuerTicket })
    expect(ecResp.status).toBe(303)

    // 4. kid rotation: add rsa-v2 & ec-v2 alongside v1 -> both old and new kids verify
    await writeJwks([
      { alg: 'RS256', key: rsaV1.publicKey, kid: 'rsa-v1' },
      { alg: 'RS256', key: rsaV2.publicKey, kid: 'rsa-v2' },
      { alg: 'ES256', key: ecV1.publicKey, kid: 'ec-v1' },
      { alg: 'ES256', key: ecV2.publicKey, kid: 'ec-v2' },
    ])
    const rsaV2Ticket = await signTicket({
      alg: 'RS256',
      jti: 'jti-rsa-v2-retain-check',
      key: rsaV2.privateKey,
      kid: 'rsa-v2',
    })
    const rsaV2Resp = await postExchange({
      ticket: rsaV2Ticket,
    })
    expect(rsaV2Resp.status).toBe(303)
    const ecV2Resp = await postExchange({
      ticket: await signTicket({ alg: 'ES256', key: ecV2.privateKey, kid: 'ec-v2' }),
    })
    expect(ecV2Resp.status).toBe(303)
    const rsaV1OverlapResp = await postExchange({
      ticket: await signTicket({ alg: 'RS256', key: rsaV1.privateKey, kid: 'rsa-v1' }),
    })
    expect(rsaV1OverlapResp.status).toBe(303)

    // Complete rotation: retire v1 keys -> retired rsa-v1 is immediately rejected without restarting or extra trigger
    await writeJwks([
      { alg: 'RS256', key: rsaV2.publicKey, kid: 'rsa-v2' },
      { alg: 'ES256', key: ecV2.publicKey, kid: 'ec-v2' },
    ])
    const retiredRsaV1Resp = await postExchange({
      ticket: await signTicket({ alg: 'RS256', key: rsaV1.privateKey, kid: 'rsa-v1' }),
    })
    expect(retiredRsaV1Resp.status).toBe(401)
    expect(apiErrorSchema.parse(await retiredRsaV1Resp.json()).error.code).toBe('LAUNCH_TICKET_INVALID')

    const rogueResp = await postExchange({
      ticket: await signTicket({ alg: 'RS256', key: rogueRsa.privateKey, kid: 'rsa-unknown' }),
    })
    expect(rogueResp.status).toBe(401)
    expect(apiErrorSchema.parse(await rogueResp.json()).error.code).toBe('LAUNCH_TICKET_INVALID')

    // Unsigned alg:none JWT is strictly rejected
    const baseSecForNone = Math.floor(nowMs / 1_000)
    const unsignedNoneJwt = [
      Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
      Buffer.from(JSON.stringify({
        aud: LAUNCH_AUDIENCE,
        exp: baseSecForNone + 60,
        fhirUser: 'Practitioner/practitioner-outpatient-doctor',
        iat: baseSecForNone,
        iss: TRUSTED_ISSUER,
        jti: 'jti-alg-none',
        sub: 'practitioner-outpatient-doctor',
      })).toString('base64url'),
      '',
    ].join('.')
    const noneResp = await postExchange({ ticket: unsignedNoneJwt })
    expect(noneResp.status).toBe(401)
    const noneErr = apiErrorSchema.parse(await noneResp.json())
    expect(noneErr.error.code).toBe('LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED')
    expect(noneErr.error.message).toBe('Launch ticket signing algorithm is not allowed')
    expect(noneErr.error.message).not.toContain('asymmetric')
    expect(noneErr.error.message).not.toContain('none')

    // 5. exp - iat > 60s MUST be rejected independently of 5s clock tolerance (61s and 65s both fail)
    const baseSec = Math.floor(nowMs / 1_000)
    for (const badLifetime of [61, 65, 120]) {
      const resp = await postExchange({
        ticket: await signTicket({
          alg: 'RS256',
          exp: baseSec + badLifetime,
          iat: baseSec,
          key: rsaV2.privateKey,
          kid: 'rsa-v2',
        }),
      })
      expect(resp.status).toBe(401)
      expect(apiErrorSchema.parse(await resp.json()).error.code).toBe('LAUNCH_TICKET_LIFETIME_EXCEEDED')
    }

    // 6. Clock skew boundary: <= 5s allowed, > 5s rejected (iat, nbf, exp)
    const futureIatWithin5s = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        exp: baseSec + 65,
        iat: baseSec + 5,
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
      }),
    })
    expect(futureIatWithin5s.status).toBe(303)

    const futureIat6s = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        exp: baseSec + 66,
        iat: baseSec + 6,
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
      }),
    })
    expect(futureIat6s.status).toBe(401)
    expect(apiErrorSchema.parse(await futureIat6s.json()).error.code).toBe('LAUNCH_TICKET_CLOCK_SKEW')

    const futureNbf6s = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        exp: baseSec + 60,
        iat: baseSec,
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
        nbf: baseSec + 6,
      }),
    })
    expect(futureNbf6s.status).toBe(401)
    expect(apiErrorSchema.parse(await futureNbf6s.json()).error.code).toBe('LAUNCH_TICKET_CLOCK_SKEW')

    const expiredWithinTolerance = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        exp: baseSec - 4,
        iat: baseSec - 64,
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
      }),
    })
    expect(expiredWithinTolerance.status).toBe(303)

    const expiredBeyondTolerance = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        exp: baseSec - 6,
        iat: baseSec - 66,
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
      }),
    })
    expect(expiredBeyondTolerance.status).toBe(401)
    expect(apiErrorSchema.parse(await expiredBeyondTolerance.json()).error.code).toBe('LAUNCH_TICKET_EXPIRED')

    // 7. Wrong iss / wrong aud rejected
    const wrongIssResp = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        iss: 'https://untrusted-his.example',
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
      }),
    })
    expect(wrongIssResp.status).toBe(401)
    expect(apiErrorSchema.parse(await wrongIssResp.json()).error.code).toBe('LAUNCH_TICKET_ISSUER_MISMATCH')

    const wrongAudResp = await postExchange({
      ticket: await signTicket({
        alg: 'RS256',
        aud: 'https://wrong-app.hospital.local',
        key: rsaV2.privateKey,
        kid: 'rsa-v2',
      }),
    })
    expect(wrongAudResp.status).toBe(401)
    expect(apiErrorSchema.parse(await wrongAudResp.json()).error.code).toBe('LAUNCH_TICKET_AUDIENCE_MISMATCH')

    // 8. HMAC-SHA256 MUST be rejected by default in asymmetric mode
    const hmacSecretBytes = new TextEncoder().encode('hospital-hmac-secret-with-at-least-32-bytes!')
    const hs256Ticket = await signTicket({
      alg: 'HS256',
      key: hmacSecretBytes,
    })
    const hs256Resp = await postExchange({ ticket: hs256Ticket })
    expect(hs256Resp.status).toBe(401)
    const hs256Err = apiErrorSchema.parse(await hs256Resp.json())
    expect(hs256Err.error.code).toBe('LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED')
    expect(hs256Err.error.message).toBe('Launch ticket signing algorithm is not allowed')
    expect(hs256Err.error.message).not.toContain('HS256')
    expect(hs256Err.error.message).not.toContain('asymmetric')

    // 9. Expired JTI cleanup retains rows inside clock-skew window and purges them afterwards
    nowMs = Date.parse('2026-12-08T10:01:03.000Z') // exp + 3s (still within 5s tolerance for rsaV2Ticket)
    const purgedEarly = runtime.identity.purgeExpiredLaunchTickets?.() ?? 0
    expect(purgedEarly).toBeGreaterThanOrEqual(0)
    const replayInsideTolerance = await postExchange({ ticket: rsaV2Ticket })
    expect(replayInsideTolerance.status).toBe(401)
    expect(apiErrorSchema.parse(await replayInsideTolerance.json()).error.code).toBe('LAUNCH_TICKET_REPLAYED')

    nowMs = Date.parse('2026-12-08T10:05:00.000Z') // well past exp + 5s for all issued tickets
    const purgedAfter = runtime.identity.purgeExpiredLaunchTickets?.() ?? 0
    expect(purgedAfter).toBeGreaterThan(0)
    const remaining = runtime.database.driver.prepare(
      'SELECT COUNT(*) AS count FROM launch_ticket_jti',
    ).get() as { count: number }
    expect(remaining.count).toBe(0)
  })

  it('supports explicit HMAC-SHA256 degradation from key file/env with startup warning and hmac-degraded mode, and disables launch when unconfigured', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-hmac-')

    // 1. Disabled runtime (no launch config)
    const disabledRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'disabled.sqlite'),
      demoPassword: DEMO_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => disabledRuntime.close())
    expect(disabledRuntime.identity.getLaunchSignatureMode()).toBe('disabled')
    const disabledResp = await disabledRuntime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: 'a.b.c' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(disabledResp.status).toBe(503)
    expect(apiErrorSchema.parse(await disabledResp.json()).error.code).toBe('LAUNCH_DISABLED')

    // 2. Environment config verification: HMAC secret without CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED=true must NOT enable HMAC
    const rsa = await generateKeyPair('RS256')
    const pemPath = join(dir, 'his-pub.pem')
    await writeFile(pemPath, await exportSPKI(rsa.publicKey), 'utf8')
    const hmacSecretValue = 'super-secret-hospital-hmac-key-do-not-log-123456'
    const hmacFilePath = join(dir, 'his-hmac.secret')
    await writeFile(hmacFilePath, hmacSecretValue, 'utf8')

    const nonDegradedConfig = readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_AUDIENCE: LAUNCH_AUDIENCE,
      CLINMESH_LAUNCH_HMAC_SECRET: hmacSecretValue,
      CLINMESH_LAUNCH_ISSUERS: TRUSTED_ISSUER,
      CLINMESH_LAUNCH_PUBLIC_KEY_FILE: pemPath,
    })
    expect(nonDegradedConfig.launch?.allowHmacDegraded).toBeUndefined()
    expect(nonDegradedConfig.launch?.hmacSecret).toBeUndefined()

    const degradedConfig = readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED: 'true',
      CLINMESH_LAUNCH_AUDIENCE: LAUNCH_AUDIENCE,
      CLINMESH_LAUNCH_HMAC_SECRET_FILE: hmacFilePath,
      CLINMESH_LAUNCH_ISSUERS: TRUSTED_ISSUER,
    })
    expect(degradedConfig.launch?.allowHmacDegraded).toBe(true)
    expect(degradedConfig.launch?.hmacSecretFilePath).toBe(hmacFilePath)

    // Missing HMAC secret when CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED=true fails fast
    expect(() => readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED: 'true',
      CLINMESH_LAUNCH_ISSUERS: TRUSTED_ISSUER,
    })).toThrow(/CLINMESH_LAUNCH_HMAC_SECRET/)

    // 3. Runtime with explicit HMAC degradation logs warning without leaking secret and accepts HS256
    const warnLogs: string[] = []
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const degradedRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'degraded.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        ...degradedConfig.launch!,
        logger: {
          info: () => {},
          warn: message => warnLogs.push(String(message)),
        },
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => degradedRuntime.close())

    expect(degradedRuntime.identity.getLaunchSignatureMode()).toBe('hmac-degraded')
    expect(warnLogs.some(line => line.includes('launchSignature=hmac-degraded'))).toBe(true)
    expect(warnLogs.join('\n')).not.toContain(hmacSecretValue)

    const nowSec = Math.floor(nowMs / 1_000)
    const hsTicket = await new SignJWT({
      fhirUser: 'Practitioner/practitioner-inpatient-doctor',
      intent: 'inpatient-rounds',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(TRUSTED_ISSUER)
      .setAudience(LAUNCH_AUDIENCE)
      .setSubject('practitioner-inpatient-doctor')
      .setJti('jti-hmac-001')
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(new TextEncoder().encode(hmacSecretValue))

    const resp = await degradedRuntime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: hsTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(resp.status).toBe(303)
    expect(resp.headers.get('location')).toBe(
      '/inpatient?practitionerRoleId=practitioner-role-inpatient-doctor',
    )
  })

  it('enforces HTTPS gateway + frame-ancestors whitelist and SameSite=None; Secure; Partitioned cookies for cross-site embed vs SameSite=Lax for new-tab', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-embed-')
    const webRoot = join(dir, 'web')
    await mkdir(join(webRoot, 'widget-runtime'), { recursive: true })
    await writeFile(join(webRoot, 'index.html'), '<!doctype html><html><body>ClinMesh</body></html>', 'utf8')
    await writeFile(join(webRoot, 'widget-runtime', 'test.html'), '<!doctype html><html><body>Widget</body></html>', 'utf8')

    const ec = await generateKeyPair('ES256')
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const allowedAncestor = 'https://his.hospital.local'

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'https://clinmesh.hospital.local',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        frameAncestors: [allowedAncestor],
        publicKeys: [{ alg: 'ES256', key: ec.publicKey, kid: 'ec-embed-1' }],
        trustProxy: true,
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['https://clinmesh.hospital.local'],
      webRoot,
    })
    closeFns.push(() => runtime.close())

    const makeTicket = async (jti: string, extra?: Record<string, unknown>) => {
      const nowSec = Math.floor(nowMs / 1_000)
      return new SignJWT({
        fhirUser: 'Practitioner/practitioner-ward-nurse',
        intent: 'ward-nursing',
        patient: 'patient-ward-001',
        ...extra,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'ec-embed-1', typ: 'JWT' })
        .setIssuer(TRUSTED_ISSUER)
        .setAudience(LAUNCH_AUDIENCE)
        .setSubject('practitioner-ward-nurse')
        .setJti(jti)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 60)
        .sign(ec.privateKey)
    }

    // 1. Plain HTTP cross-site embed rejected with 403 LAUNCH_EMBED_HTTPS_REQUIRED
    const httpEmbedResp = await runtime.app.request('http://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket('jti-embed-http') }),
      headers: {
        'content-type': 'application/json',
        origin: allowedAncestor,
      },
      method: 'POST',
    })
    expect(httpEmbedResp.status).toBe(403)
    expect(apiErrorSchema.parse(await httpEmbedResp.json()).error.code).toBe('LAUNCH_EMBED_HTTPS_REQUIRED')

    // 2. HTTPS embed with untrusted origin rejected with 403 LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED
    const badOriginResp = await runtime.app.request('http://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket('jti-embed-bad-origin') }),
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil-frame.example',
        'x-forwarded-proto': 'https',
      },
      method: 'POST',
    })
    expect(badOriginResp.status).toBe(403)
    expect(apiErrorSchema.parse(await badOriginResp.json()).error.code).toBe('LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED')

    // 3. HTTPS embed with missing Origin/Referer rejected
    const missingOriginResp = await runtime.app.request('https://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket('jti-embed-no-origin') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(missingOriginResp.status).toBe(403)
    expect(apiErrorSchema.parse(await missingOriginResp.json()).error.code).toBe('LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED')

    // 3b. Origin: null (sandboxed iframe) is rejected even if Referer matches whitelist
    const nullOriginResp = await runtime.app.request('https://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket('jti-embed-null-origin') }),
      headers: {
        'content-type': 'application/json',
        origin: 'null',
        referer: `${allowedAncestor}/ward`,
      },
      method: 'POST',
    })
    expect(nullOriginResp.status).toBe(403)
    expect(apiErrorSchema.parse(await nullOriginResp.json()).error.code).toBe('LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED')

    // 4. HTTPS gateway embed with whitelisted ancestor succeeds with SameSite=None; Secure; Partitioned & CSP frame-ancestors
    const okEmbedResp = await runtime.app.request('http://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket('jti-embed-ok') }),
      headers: {
        'content-type': 'application/json',
        origin: allowedAncestor,
        'x-forwarded-proto': 'https',
      },
      method: 'POST',
    })
    expect(okEmbedResp.status).toBe(303)
    const embedCookie = okEmbedResp.headers.get('set-cookie')
    expect(embedCookie).toContain('__Secure-better-auth.session_token=')
    expect(embedCookie).toContain('HttpOnly')
    expect(embedCookie).toContain('SameSite=None')
    expect(embedCookie).toContain('Secure')
    expect(embedCookie).toContain('Partitioned')
    expect(okEmbedResp.headers.get('content-security-policy')).toBe(`frame-ancestors ${allowedAncestor}`)

    // Verify issued __Secure- cookie works with Better Auth GET /api/auth/context
    const ctxResp = await runtime.app.request('https://clinmesh.hospital.local/api/auth/context', {
      headers: { cookie: extractCookiePair(embedCookie) },
    })
    expect(ctxResp.status).toBe(200)
    expect(sessionContextSchema.parse(await ctxResp.json()).actor).toMatchObject({
      practitionerRoleId: 'practitioner-role-ward-nurse',
      roleCode: 'ward-nurse',
    })

    // 5. Static entry points `/`, `/index.html`, and SPA fallback carry matching frame-ancestors whitelist without overwriting `/widget-runtime/*`
    const rootResp = await runtime.app.request('https://clinmesh.hospital.local/')
    expect(rootResp.status).toBe(200)
    expect(rootResp.headers.get('content-security-policy')).toBe(`frame-ancestors 'self' ${allowedAncestor}`)

    const indexHtmlResp = await runtime.app.request('https://clinmesh.hospital.local/index.html')
    expect(indexHtmlResp.status).toBe(200)
    expect(indexHtmlResp.headers.get('content-security-policy')).toBe(`frame-ancestors 'self' ${allowedAncestor}`)

    const spaResp = await runtime.app.request('https://clinmesh.hospital.local/inpatient')
    expect(spaResp.status).toBe(200)
    expect(spaResp.headers.get('content-security-policy')).toBe(`frame-ancestors 'self' ${allowedAncestor}`)

    const widgetRuntimeResp = await runtime.app.request('https://clinmesh.hospital.local/widget-runtime/test.html')
    expect(widgetRuntimeResp.status).toBe(200)
    expect(widgetRuntimeResp.headers.get('content-security-policy')).toBe(WIDGET_RUNTIME_CSP)

    // 5b. With trustProxy: true, spoofed leftmost hop `X-Forwarded-Proto: https, http` is rejected
    const spoofedHopResp = await runtime.app.request('http://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket('jti-embed-spoof-hop') }),
      headers: {
        'content-type': 'application/json',
        origin: allowedAncestor,
        'x-forwarded-proto': 'https, http',
      },
      method: 'POST',
    })
    expect(spoofedHopResp.status).toBe(403)
    expect(apiErrorSchema.parse(await spoofedHopResp.json()).error.code).toBe('LAUNCH_EMBED_HTTPS_REQUIRED')

    // 5c. Default trustProxy: false rejects forged X-Forwarded-Proto: https and Forwarded: proto=https
    const noProxyRuntime = await createClinMeshRuntime({
      authBaseUrl: 'https://clinmesh.hospital.local',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'no-proxy.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        frameAncestors: [allowedAncestor],
        publicKeys: [{ alg: 'ES256', key: ec.publicKey, kid: 'ec-embed-1' }],
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['https://clinmesh.hospital.local'],
    })
    closeFns.push(() => noProxyRuntime.close())

    for (const forgedHeader of [
      { 'x-forwarded-proto': 'https' },
      { forwarded: 'for=10.0.0.1;proto=https' },
    ]) {
      const forgedResp = await noProxyRuntime.app.request('http://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
        body: JSON.stringify({ displayMode: 'embed', ticket: await makeTicket(`jti-forged-${randomUUID()}`) }),
        headers: {
          'content-type': 'application/json',
          origin: allowedAncestor,
          ...forgedHeader,
        },
        method: 'POST',
      })
      expect(forgedResp.status).toBe(403)
      expect(apiErrorSchema.parse(await forgedResp.json()).error.code).toBe('LAUNCH_EMBED_HTTPS_REQUIRED')
    }

    // 5d. Embed mode 2-step multi-role HTML selection: Step 1 (Origin: HIS) -> HTML picker -> Step 2 (Origin: ClinMesh self) -> 303 + Partitioned cookie + CSP
    const multi = seedMultiRoleClinician(runtime.database, runtime.fhir, {
      epoch: 'epoch-1',
      nowIso: new Date(nowMs).toISOString(),
      workspaceId: 'workspace-demo',
    })
    const nowSec = Math.floor(nowMs / 1_000)
    const embedMultiTicket = await new SignJWT({
      departmentId: 'org-cardiology',
      displayMode: 'embed',
      fhirUser: `Practitioner/${multi.practitionerId}`,
      intent: 'clinical-review',
      patient: 'patient-embed-multi-01',
    })
      .setProtectedHeader({ alg: 'ES256', kid: 'ec-embed-1', typ: 'JWT' })
      .setIssuer(TRUSTED_ISSUER)
      .setAudience(LAUNCH_AUDIENCE)
      .setSubject(multi.actorId)
      .setJti(`jti-embed-multi-${randomUUID()}`)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(ec.privateKey)

    const embedStep1 = await runtime.app.request('https://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: new URLSearchParams({
        displayMode: 'embed',
        ticket: embedMultiTicket,
      }).toString(),
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'content-type': 'application/x-www-form-urlencoded',
        origin: allowedAncestor,
      },
      method: 'POST',
    })
    expect(embedStep1.status).toBe(200)
    expect(embedStep1.headers.get('content-security-policy')).toBe(`frame-ancestors ${allowedAncestor}`)
    const pickerHtml = await embedStep1.text()
    expect(pickerHtml).toContain('role-cardio-inpatient')
    expect(pickerHtml).toContain('role-cardio-outpatient')
    const tokenMatch = /name="selectionToken"\s+value="([^"]+)"/.exec(pickerHtml)
    expect(tokenMatch?.[1]).toBeTruthy()
    const embedSelectionToken = tokenMatch![1]!

    // Untrusted origin on Step 2 MUST still be rejected
    const embedStep2Evil = await runtime.app.request('https://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: new URLSearchParams({
        displayMode: 'embed',
        selectedPractitionerRoleId: 'role-cardio-inpatient',
        selectionToken: embedSelectionToken,
      }).toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil-attacker.example',
      },
      method: 'POST',
    })
    expect(embedStep2Evil.status).toBe(403)
    expect(apiErrorSchema.parse(await embedStep2Evil.json()).error.code).toBe('LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED')

    // Browser HTML form submit from ClinMesh's own origin succeeds with 303 + SameSite=None; Secure; Partitioned + frame-ancestors 'self' <whitelist>
    const embedStep2Self = await runtime.app.request('https://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: new URLSearchParams({
        displayMode: 'embed',
        selectedPractitionerRoleId: 'role-cardio-inpatient',
        selectionToken: embedSelectionToken,
      }).toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://clinmesh.hospital.local',
      },
      method: 'POST',
    })
    expect(embedStep2Self.status).toBe(303)
    expect(embedStep2Self.headers.get('location')).toBe(
      '/inpatient?practitionerRoleId=role-cardio-inpatient&patientId=patient-embed-multi-01',
    )
    expect(embedStep2Self.headers.get('content-security-policy')).toBe(`frame-ancestors 'self' ${allowedAncestor}`)
    const step2Cookie = embedStep2Self.headers.get('set-cookie')
    expect(step2Cookie).toContain('SameSite=None')
    expect(step2Cookie).toContain('Secure')
    expect(step2Cookie).toContain('Partitioned')
    const step2SessionCtx = await runtime.app.request('https://clinmesh.hospital.local/api/auth/context', {
      headers: { cookie: extractCookiePair(step2Cookie) },
    })
    expect(step2SessionCtx.status).toBe(200)
    expect(sessionContextSchema.parse(await step2SessionCtx.json()).actor).toMatchObject({
      actorId: multi.actorId,
      practitionerRoleId: 'role-cardio-inpatient',
      roleCode: 'inpatient-doctor',
    })

    // 6. New-tab launch over HTTPS uses SameSite=Lax; Secure (NO Partitioned, NO SameSite=None)
    const newTabResp = await runtime.app.request('https://clinmesh.hospital.local/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ displayMode: 'new-tab', ticket: await makeTicket('jti-new-tab-https') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(newTabResp.status).toBe(303)
    const newTabCookie = newTabResp.headers.get('set-cookie')
    expect(newTabCookie).toContain('SameSite=Lax')
    expect(newTabCookie).toContain('Secure')
    expect(newTabCookie).not.toContain('Partitioned')
    expect(newTabCookie).not.toContain('SameSite=None')
    expect(newTabResp.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
  })

  it('handles multi-role staff matching by department/ward/intent, prompts role selection on ambiguity, rejects no-match, never auto-enters administrator, and appends practitionerRoleId to 303 Location', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-multirole-')
    const ec = await generateKeyPair('ES256')
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()
    const multiRoleDirectIntakeCalls: OutpatientLaunchDirectIntakeInput[] = []

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        publicKeys: [{ alg: 'ES256', key: ec.publicKey, kid: 'ec-multi' }],
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      outpatientLaunchDirectIntake: {
        ensureOutpatientLaunchCase: async (input) => {
          multiRoleDirectIntakeCalls.push(input)
          return {
            caseId: 'case-multi-op-001',
            encounterId: input.encounterId,
            patientId: input.patientId,
          }
        },
      },
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => runtime.close())

    const multi = seedMultiRoleClinician(runtime.database, runtime.fhir, {
      epoch: 'epoch-1',
      nowIso,
      workspaceId: 'workspace-demo',
    })

    const signFor = async (claims: Record<string, unknown>) => {
      const nowSec = Math.floor(nowMs / 1_000)
      return new SignJWT({
        fhirUser: `Practitioner/${multi.practitionerId}`,
        ...claims,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'ec-multi', typ: 'JWT' })
        .setIssuer(TRUSTED_ISSUER)
        .setAudience(LAUNCH_AUDIENCE)
        .setSubject(multi.actorId)
        .setJti(`jti-${randomUUID()}`)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 60)
        .sign(ec.privateKey)
    }

    const postJson = (body: Record<string, unknown>) => runtime.app.request(
      '/api/his/v1/launch/context-exchange',
      {
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      },
    )

    // 1. Unique match by department + intent -> selects role-cardio-outpatient directly
    const uniqueByIntent = await postJson({
      ticket: await signFor({
        departmentId: 'org-cardiology',
        intent: 'outpatient-consultation',
        patient: 'patient-c-01',
      }),
    })
    expect(uniqueByIntent.status).toBe(303)
    expect(uniqueByIntent.headers.get('location')).toBe(
      '/consultation?practitionerRoleId=role-cardio-outpatient&caseId=case-multi-op-001&patientId=patient-c-01',
    )
    expect(multiRoleDirectIntakeCalls).toHaveLength(1)
    const firstCtxResp = await runtime.app.request('/api/auth/context', {
      headers: { cookie: extractCookiePair(uniqueByIntent.headers.get('set-cookie')) },
    })
    expect(firstCtxResp.status).toBe(200)
    expect(sessionContextSchema.parse(await firstCtxResp.json()).actor).toMatchObject({
      actorId: multi.actorId,
      practitionerRoleId: 'role-cardio-outpatient',
      roleCode: 'outpatient-doctor',
    })

    // 2. Unique match by SMART fhirContext (Organization + Location ward) -> selects role-resp-inpatient
    const uniqueByFhirContext = await postJson({
      ticket: await signFor({
        fhirContext: [
          { reference: 'Organization/org-respiratory', role: 'department' },
          'Location/ward-respiratory',
        ],
        intent: 'inpatient-rounds',
      }),
    })
    expect(uniqueByFhirContext.status).toBe(303)
    expect(uniqueByFhirContext.headers.get('location')).toBe(
      '/inpatient?practitionerRoleId=role-resp-inpatient',
    )
    const secondCtxResp = await runtime.app.request('/api/auth/context', {
      headers: { cookie: extractCookiePair(uniqueByFhirContext.headers.get('set-cookie')) },
    })
    expect(secondCtxResp.status).toBe(200)
    expect(sessionContextSchema.parse(await secondCtxResp.json()).actor).toMatchObject({
      practitionerRoleId: 'role-resp-inpatient',
      roleCode: 'inpatient-doctor',
    })

    // 3. Multiple matches (org-cardiology + generic clinical-review matches both outpatient & inpatient, NEVER administrator)
    const ambiguousTicket = await signFor({
      departmentId: 'org-cardiology',
      intent: 'clinical-review',
      patient: 'patient-ambig-1',
    })
    const step1Resp = await postJson({ ticket: ambiguousTicket })
    expect(step1Resp.status).toBe(200)
    expect(step1Resp.headers.get('set-cookie')).toBeNull()
    const selectionPayload = launchRoleSelectionResponseSchema.parse(await step1Resp.json())
    expect(selectionPayload.candidates.map(c => c.practitionerRoleId)).toEqual([
      'role-cardio-inpatient',
      'role-cardio-outpatient',
    ])
    expect(selectionPayload.candidates.some(c => (c.roleCode as string) === 'administrator')).toBe(false)

    // Original ticket was already consumed on step 1 -> replay returns 401 LAUNCH_TICKET_REPLAYED
    const replayStep1 = await postJson({ ticket: ambiguousTicket })
    expect(replayStep1.status).toBe(401)
    expect(apiErrorSchema.parse(await replayStep1.json()).error.code).toBe('LAUNCH_TICKET_REPLAYED')

    // Trying to pick administrator role via selectionToken -> 403 LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN
    const pickAdminResp = await postJson({
      selectedPractitionerRoleId: 'role-multi-admin',
      selectionToken: selectionPayload.selectionToken,
    })
    expect(pickAdminResp.status).toBe(403)
    expect(apiErrorSchema.parse(await pickAdminResp.json()).error.code).toBe('LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN')

    // Trying to pick an unoffered role (role-resp-inpatient) -> 403 LAUNCH_ROLE_SELECTION_INVALID
    const pickUnofferedResp = await postJson({
      selectedPractitionerRoleId: 'role-resp-inpatient',
      selectionToken: selectionPayload.selectionToken,
    })
    expect(pickUnofferedResp.status).toBe(403)
    expect(apiErrorSchema.parse(await pickUnofferedResp.json()).error.code).toBe('LAUNCH_ROLE_SELECTION_INVALID')

    // Step 2: valid selection completes with 303 + selected practitionerRoleId + clinical session cookie
    const step2Resp = await postJson({
      selectedPractitionerRoleId: 'role-cardio-inpatient',
      selectionToken: selectionPayload.selectionToken,
    })
    expect(step2Resp.status).toBe(303)
    expect(step2Resp.headers.get('location')).toBe(
      '/inpatient?practitionerRoleId=role-cardio-inpatient&patientId=patient-ambig-1',
    )
    // Choosing inpatient-doctor on step 2 must NOT trigger outpatient direct-intake
    expect(multiRoleDirectIntakeCalls).toHaveLength(1)
    const step2CtxResp = await runtime.app.request('/api/auth/context', {
      headers: { cookie: extractCookiePair(step2Resp.headers.get('set-cookie')) },
    })
    expect(step2CtxResp.status).toBe(200)
    expect(sessionContextSchema.parse(await step2CtxResp.json()).actor).toMatchObject({
      actorId: multi.actorId,
      practitionerRoleId: 'role-cardio-inpatient',
      roleCode: 'inpatient-doctor',
    })

    // Replaying selectionToken returns 401 LAUNCH_TICKET_REPLAYED
    const replayStep2 = await postJson({
      selectedPractitionerRoleId: 'role-cardio-inpatient',
      selectionToken: selectionPayload.selectionToken,
    })
    expect(replayStep2.status).toBe(401)
    expect(apiErrorSchema.parse(await replayStep2.json()).error.code).toBe('LAUNCH_TICKET_REPLAYED')

    // Browser form-POST + Accept: text/html renders HTML role picker
    const htmlFormResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: new URLSearchParams({
        ticket: await signFor({ departmentId: 'org-cardiology', intent: 'clinical-review' }),
      }).toString(),
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    })
    expect(htmlFormResp.status).toBe(200)
    const htmlText = await htmlFormResp.text()
    expect(htmlText).toContain('role-cardio-outpatient')
    expect(htmlText).toContain('role-cardio-inpatient')
    expect(htmlText).not.toContain('role-multi-admin')

    // 4. Zero matches -> rejected with 403 LAUNCH_ROLE_NOT_MATCHED
    const noMatchResp = await postJson({
      ticket: await signFor({
        departmentId: 'org-neurology',
        intent: 'inpatient-rounds',
      }),
    })
    expect(noMatchResp.status).toBe(403)
    expect(apiErrorSchema.parse(await noMatchResp.json()).error.code).toBe('LAUNCH_ROLE_NOT_MATCHED')

    // 5. Explicit administrator intent rejected
    const adminIntentResp = await postJson({
      ticket: await signFor({ intent: 'administrator' }),
    })
    expect(adminIntentResp.status).toBe(403)
    expect(apiErrorSchema.parse(await adminIntentResp.json()).error.code).toBe('LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN')

    // 6. Administrator-only account rejected (never auto-enters administrator)
    const adminOnlyTicket = await new SignJWT({
      fhirUser: 'Practitioner/practitioner-administrator',
    })
      .setProtectedHeader({ alg: 'ES256', kid: 'ec-multi', typ: 'JWT' })
      .setIssuer(TRUSTED_ISSUER)
      .setAudience(LAUNCH_AUDIENCE)
      .setSubject('practitioner-administrator')
      .setJti(`jti-admin-${randomUUID()}`)
      .setIssuedAt(Math.floor(nowMs / 1_000))
      .setExpirationTime(Math.floor(nowMs / 1_000) + 60)
      .sign(ec.privateKey)
    const adminOnlyResp = await postJson({ ticket: adminOnlyTicket })
    expect(adminOnlyResp.status).toBe(403)
    expect(apiErrorSchema.parse(await adminOnlyResp.json()).error.code).toBe('LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN')
  })

  it('dispatches outpatient-doctor via patient-encounter-feed + direct-intake hook while strictly preventing direct-intake for inpatient-doctor, ward-nurse, and all other roles', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-dispatch-')
    const rsa = await generateKeyPair('RS256')
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()

    const directIntakeCalls: OutpatientLaunchDirectIntakeInput[] = []
    const directIntakeStub: OutpatientLaunchDirectIntakePort = {
      ensureOutpatientLaunchCase: vi.fn(async (input: OutpatientLaunchDirectIntakeInput) => {
        directIntakeCalls.push(input)
        return {
          caseId: 'case-direct-intake-001',
          encounterId: input.encounterId ?? 'enc-direct-001',
          patientId: input.patientId ?? 'pat-direct-001',
        }
      }),
    }

    const encounterFeed = createReferencePatientEncounterFeedAdapter({
      defaultSourceSystem: TRUSTED_ISSUER,
      now: () => new Date(nowMs),
    })
    encounterFeed.emitEvent({
      messageId: 'msg-enc-ext-9001',
      occurredAt: nowIso,
      sourceId: 'enc-ext-9001',
      sourceSystem: TRUSTED_ISSUER,
      payload: {
        departmentCode: 'organization-clinmesh',
        departmentName: '全科门诊',
        encounterClass: 'outpatient',
        encounterStatus: 'in-progress',
        eventType: 'encounter-admitted',
        externalEncounterId: 'enc-ext-9001',
        externalPatientId: 'pat-ext-9001',
        gender: 'female',
        patientName: '李模拟',
        sourceSystem: TRUSTED_ISSUER,
      },
    })

    const staffIdentityAdapter = createReferenceStaffIdentityAdapter({
      initialStaff: [
        {
          active: true,
          actorId: 'actor-outpatient-doctor',
          displayName: '合成门诊医生',
          externalStaffId: 'EXT-DOC-OP',
          practitionerId: 'practitioner-outpatient-doctor',
          roles: [{
            active: true,
            departmentId: 'organization-clinmesh',
            practitionerRoleId: 'practitioner-role-outpatient-doctor',
            roleCode: 'outpatient-doctor',
            wardId: 'location-outpatient-doctor',
          }],
        },
        {
          active: true,
          actorId: 'actor-inpatient-doctor',
          displayName: '合成住院医生',
          externalStaffId: 'EXT-DOC-IP',
          practitionerId: 'practitioner-inpatient-doctor',
          roles: [{
            active: true,
            departmentId: 'organization-inpatient-medicine',
            practitionerRoleId: 'practitioner-role-inpatient-doctor',
            roleCode: 'inpatient-doctor',
            wardId: 'ward-general',
          }],
        },
        {
          active: true,
          actorId: 'actor-ward-nurse',
          displayName: '合成病区护士',
          externalStaffId: 'EXT-NURSE-WARD',
          practitionerId: 'practitioner-ward-nurse',
          roles: [{
            active: true,
            departmentId: 'organization-inpatient-medicine',
            practitionerRoleId: 'practitioner-role-ward-nurse',
            roleCode: 'ward-nurse',
            wardId: 'ward-general',
          }],
        },
        {
          active: true,
          actorId: 'actor-pharmacist',
          displayName: '合成药师',
          externalStaffId: 'EXT-PHARM',
          practitionerId: 'practitioner-pharmacist',
          roles: [{
            active: true,
            departmentId: 'organization-clinmesh',
            practitionerRoleId: 'practitioner-role-pharmacist',
            roleCode: 'pharmacist',
            wardId: 'location-pharmacist',
          }],
        },
      ],
      now: () => new Date(nowMs),
      sourceSystem: TRUSTED_ISSUER,
    })

    const slice = await createClinMeshRuntime({
      assembly: {
        capabilityBindings: {
          'patient-encounter-feed': {
            accessLevel: 'L2-context-launch',
            provider: 'external-adapter',
            sourceLabelZh: '测试医院就诊流',
          },
          'staff-identity': {
            accessLevel: 'L2-context-launch',
            provider: 'external-adapter',
            sourceLabelZh: '测试医院人员映射',
          },
        },
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        externalPorts: [
          { implementation: staffIdentityAdapter, providerModuleId: 'external', token: STAFF_IDENTITY_PORT },
          { implementation: encounterFeed, providerModuleId: 'external', token: PATIENT_ENCOUNTER_FEED_PORT },
          { implementation: directIntakeStub, providerModuleId: 'external', token: OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT },
        ],
        worldMode: 'sandbox',
      },
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'slice.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        publicKeys: [{ alg: 'RS256', key: rsa.publicKey, kid: 'rsa-dispatch' }],
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => slice.close())

    // Slice boots without case-simulation, so provision inpatient org/ward + inpatient roles in the active epoch.
    const sliceCtx = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }
    if (!slice.fhir.exists(sliceCtx, 'Organization', 'organization-inpatient-medicine')) {
      slice.fhir.create(sliceCtx, {
        active: true,
        id: 'organization-inpatient-medicine',
        name: '内科住院部',
        resourceType: 'Organization',
      })
    }
    if (!slice.fhir.exists(sliceCtx, 'Location', 'ward-general')) {
      slice.fhir.create(sliceCtx, {
        id: 'ward-general',
        name: '综合内科病区',
        resourceType: 'Location',
        status: 'active',
      })
    }
    for (const [roleId, pracId, roleCode] of [
      ['practitioner-role-inpatient-doctor', 'practitioner-inpatient-doctor', 'inpatient-doctor'],
      ['practitioner-role-ward-nurse', 'practitioner-ward-nurse', 'ward-nurse'],
    ] as const) {
      if (!slice.fhir.exists(sliceCtx, 'PractitionerRole', roleId)) {
        slice.fhir.create(sliceCtx, {
          active: true,
          code: [{ text: roleCode }],
          id: roleId,
          location: [{ reference: 'Location/ward-general' }],
          organization: { reference: 'Organization/organization-inpatient-medicine' },
          practitioner: { reference: `Practitioner/${pracId}` },
          resourceType: 'PractitionerRole',
        })
      }
    }

    const signExternalStaff = async (externalStaffId: string, extra?: Record<string, unknown>) => {
      const nowSec = Math.floor(nowMs / 1_000)
      return new SignJWT({
        encounter: 'enc-ext-9001',
        externalStaffId,
        patient: 'pat-ext-9001',
        ...extra,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'rsa-dispatch', typ: 'JWT' })
        .setIssuer(TRUSTED_ISSUER)
        .setAudience(LAUNCH_AUDIENCE)
        .setSubject(externalStaffId)
        .setJti(`jti-${randomUUID()}`)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 60)
        .sign(rsa.privateKey)
    }

    // 1. Inpatient doctor -> /inpatient workbench, NEVER triggers direct-intake
    const ipResp = await slice.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await signExternalStaff('EXT-DOC-IP', { intent: 'inpatient-rounds' }) }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(ipResp.status).toBe(303)
    expect(ipResp.headers.get('location')).toBe(
      '/inpatient?practitionerRoleId=practitioner-role-inpatient-doctor&encounterId=enc-ext-9001&patientId=pat-ext-9001',
    )
    expect(directIntakeCalls).toHaveLength(0)

    // 2. Ward nurse -> /inpatient workbench, NEVER triggers direct-intake
    const nurseResp = await slice.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await signExternalStaff('EXT-NURSE-WARD', { intent: 'ward-nursing' }) }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(nurseResp.status).toBe(303)
    expect(nurseResp.headers.get('location')).toBe(
      '/inpatient?practitionerRoleId=practitioner-role-ward-nurse&encounterId=enc-ext-9001&patientId=pat-ext-9001',
    )
    expect(directIntakeCalls).toHaveLength(0)

    // 3. Pharmacist -> /pharmacy workbench, NEVER triggers direct-intake
    const pharmResp = await slice.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await signExternalStaff('EXT-PHARM', { intent: 'pharmacy' }) }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(pharmResp.status).toBe(303)
    expect(pharmResp.headers.get('location')).toBe(
      '/pharmacy?practitionerRoleId=practitioner-role-pharmacist&encounterId=enc-ext-9001&patientId=pat-ext-9001',
    )
    expect(directIntakeCalls).toHaveLength(0)

    // 4. Outpatient doctor -> invokes patient-encounter-feed AND direct-intake hook, redirects to /consultation with caseId + practitionerRoleId
    const opResp = await slice.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await signExternalStaff('EXT-DOC-OP', { intent: 'outpatient-consultation' }) }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(opResp.status).toBe(303)
    expect(opResp.headers.get('location')).toBe(
      '/consultation?practitionerRoleId=practitioner-role-outpatient-doctor&caseId=case-direct-intake-001&encounterId=enc-ext-9001&patientId=pat-ext-9001',
    )
    expect(directIntakeCalls).toHaveLength(1)
    expect(directIntakeCalls[0]).toMatchObject({
      actor: {
        actorId: 'actor-outpatient-doctor',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor',
      },
      encounterFeedStatus: 'found',
      encounterId: 'enc-ext-9001',
      encounterSnapshot: {
        externalEncounterId: 'enc-ext-9001',
        externalPatientId: 'pat-ext-9001',
        patientName: '李模拟',
      },
      patientId: 'pat-ext-9001',
      sourceSystem: TRUSTED_ISSUER,
    })
    expect(directIntakeCalls[0]!.idempotencyKey).toMatch(/^launch-direct-intake-[a-f0-9]{48}$/)

    // 5. Unconnected staff-identity port -> returns 503 LAUNCH_STAFF_UNAVAILABLE (never fakes match)
    const unconnectedSlice = await createClinMeshRuntime({
      assembly: {
        capabilityBindings: {
          'staff-identity': {
            accessLevel: 'L0.5-upload',
            provider: 'unconnected',
            sourceLabelZh: '未接入',
          },
        },
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'sandbox',
      },
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'unconnected.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        publicKeys: [{ alg: 'RS256', key: rsa.publicKey, kid: 'rsa-dispatch' }],
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => unconnectedSlice.close())

    const unconnResp = await unconnectedSlice.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await signExternalStaff('EXT-DOC-OP') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(unconnResp.status).toBe(503)
    expect(apiErrorSchema.parse(await unconnResp.json()).error.code).toBe('LAUNCH_STAFF_UNAVAILABLE')
  })

  it('supports remote JWKS URL rotation via jwksFetcher', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-remote-jwks-')
    const ecOld = await generateKeyPair('ES256')
    const ecNew = await generateKeyPair('ES256')
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')

    let currentKeys = [
      { ...(await exportJWK(ecOld.publicKey)), alg: 'ES256', kid: 'remote-ec-1', use: 'sig' },
    ]
    let fetchCount = 0
    const jwksFetcher: typeof fetch = async () => {
      fetchCount += 1
      return new Response(JSON.stringify({ keys: currentKeys }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    }

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'remote.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        jwksFetcher,
        jwksUrl: 'https://his.hospital.local/.well-known/jwks.json',
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => runtime.close())

    const sign = async (key: CryptoKey, kid: string) => {
      const nowSec = Math.floor(nowMs / 1_000)
      return new SignJWT({
        fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      })
        .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
        .setIssuer(TRUSTED_ISSUER)
        .setAudience(LAUNCH_AUDIENCE)
        .setSubject('practitioner-outpatient-doctor')
        .setJti(`jti-${randomUUID()}`)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 60)
        .sign(key)
    }

    const first = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await sign(ecOld.privateKey, 'remote-ec-1') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(first.status).toBe(303)
    expect(fetchCount).toBe(1)

    // Rotate remote JWKS to include remote-ec-2 -> cache miss refreshes remote JWKS cleanly
    currentKeys = [
      ...currentKeys,
      { ...(await exportJWK(ecNew.publicKey)), alg: 'ES256', kid: 'remote-ec-2', use: 'sig' },
    ]
    const second = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await sign(ecNew.privateKey, 'remote-ec-2') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(second.status).toBe(303)
    expect(fetchCount).toBe(2)

    // Unknown kid probes within cooldown MUST NOT trigger additional remote JWKS fetches
    const rogue = await generateKeyPair('ES256')
    for (const rogueKid of ['rogue-kid-1', 'rogue-kid-2']) {
      const rogueResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
        body: JSON.stringify({ ticket: await sign(rogue.privateKey, rogueKid) }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      expect(rogueResp.status).toBe(401)
      const err = apiErrorSchema.parse(await rogueResp.json())
      expect(err.error.code).toBe('LAUNCH_TICKET_INVALID')
      expect(err.error.message).toBe('Launch ticket verification key is unavailable')
    }
    expect(fetchCount).toBe(2)

    // Upstream JWKS HTTP 502 error message is sanitized (never leaks upstream status code)
    const failingRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'remote-502.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        jwksFetcher: async () => new Response('Bad Gateway', { status: 502 }),
        jwksUrl: 'https://his.hospital.local/.well-known/jwks.json',
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => failingRuntime.close())
    const failResp = await failingRuntime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await sign(ecOld.privateKey, 'remote-ec-1') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(failResp.status).toBe(401)
    const failErr = apiErrorSchema.parse(await failResp.json())
    expect(failErr.error.code).toBe('LAUNCH_TICKET_INVALID')
    expect(failErr.error.message).toBe('Launch ticket verification key is unavailable')
    expect(failErr.error.message).not.toContain('502')

    // Stalled jwksFetcher aborts cleanly on jwksTimeoutMs with sanitized error
    const timeoutRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'remote-timeout.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        jwksFetcher: (_url, init) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
        jwksTimeoutMs: 40,
        jwksUrl: 'https://his.hospital.local/.well-known/jwks.json',
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => timeoutRuntime.close())
    const timeoutResp = await timeoutRuntime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: await sign(ecOld.privateKey, 'remote-ec-1') }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(timeoutResp.status).toBe(401)
    const timeoutErr = apiErrorSchema.parse(await timeoutResp.json())
    expect(timeoutErr.error.code).toBe('LAUNCH_TICKET_INVALID')
    expect(timeoutErr.error.message).toBe('Launch ticket verification key is unavailable')
  })

  it('wires OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT in outpatient module to real W2-5 outpatient.case.direct-intake and skips non-outpatient roles', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-direct-intake-wire-')
    const rsa = await generateKeyPair('RS256')
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')

    // Full runtime WITHOUT any outpatientLaunchDirectIntake override -> uses outpatient/module.ts real wiring!
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'direct-intake.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        publicKeys: [{ alg: 'RS256', key: rsa.publicKey, kid: 'rsa-intake-1' }],
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => runtime.close())

    // Create two real local patients using outpatient-module FHIR repository
    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const patientForOutpatient = `pat-launch-op-${randomUUID()}`
    const patientForInpatient = `pat-launch-ip-${randomUUID()}`
    for (const [id, name] of [
      [patientForOutpatient, '拉起直入患者甲'],
      [patientForInpatient, '拉起住院患者乙'],
    ] as const) {
      runtime.fhir.forModule('outpatient').create(scope, {
        resourceType: 'Patient',
        id,
        active: true,
        name: [{ text: name }],
        gender: 'male',
        birthDate: '1970-06-15',
      })
    }

    const signTicket = async (claims: Record<string, unknown>) => {
      const nowSec = Math.floor(nowMs / 1_000)
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'rsa-intake-1', typ: 'JWT' })
        .setIssuer(TRUSTED_ISSUER)
        .setAudience(LAUNCH_AUDIENCE)
        .setJti(`jti-${randomUUID()}`)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 60)
        .sign(rsa.privateKey)
    }

    // 1. Outpatient doctor SSO launch -> triggers REAL W2-5 outpatient.case.direct-intake & redirects with caseId + practitionerRoleId
    const opTicket = await signTicket({
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      patient: `Patient/${patientForOutpatient}`,
      sub: 'practitioner-outpatient-doctor',
    })
    const opRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: opTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(opRes.status).toBe(303)
    const opLocation = new URL(opRes.headers.get('location')!, 'http://localhost')
    expect(opLocation.pathname).toBe('/consultation')
    expect(opLocation.searchParams.get('practitionerRoleId')).toBe('practitioner-role-outpatient-doctor')
    expect(opLocation.searchParams.get('patientId')).toBe(patientForOutpatient)
    const createdCaseId = opLocation.searchParams.get('caseId')
    const createdEncounterId = opLocation.searchParams.get('encounterId')
    expect(createdCaseId).toBeTruthy()
    expect(createdEncounterId).toBeTruthy()

    // Verify zero-registration-fee direct-intake record persisted in DB and accessible via issued session cookie
    const regRow = z.object({ department_id: z.string(), intake_source: z.string(), status: z.string() }).parse(
      runtime.database.driver.prepare(`
        SELECT c.department_id, r.intake_source, r.status
        FROM registration r
        JOIN outpatient_case c
          ON c.workspace_id = r.workspace_id AND c.epoch = r.epoch AND c.case_id = r.case_id
        WHERE r.workspace_id = 'workspace-demo' AND r.epoch = 'epoch-1' AND r.case_id = ?
      `).get(createdCaseId),
    )
    expect(regRow.intake_source).toBe('direct-intake')
    expect(regRow.department_id).toBe('department-general-medicine')

    const doctorCookie = extractCookiePair(opRes.headers.get('set-cookie'))
    const caseDetailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${createdCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(caseDetailRes.status).toBe(200)
    const caseDetail = doctorCaseDetailSchema.parse(await caseDetailRes.json())
    expect(caseDetail.caseId).toBe(createdCaseId)
    expect(caseDetail.encounter.id).toBe(createdEncounterId)
    expect(caseDetail.patient.id).toBe(patientForOutpatient)

    // 2. Re-launching the SAME patient reuses the active outpatient case without creating a duplicate
    const opTicket2 = await signTicket({
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      patient: `Patient/${patientForOutpatient}`,
      sub: 'practitioner-outpatient-doctor',
    })
    const opRes2 = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: opTicket2 }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(opRes2.status).toBe(303)
    const opLocation2 = new URL(opRes2.headers.get('location')!, 'http://localhost')
    expect(opLocation2.searchParams.get('caseId')).toBe(createdCaseId)
    expect(opLocation2.searchParams.get('encounterId')).toBe(createdEncounterId)

    // 3. Inpatient doctor SSO launch for patientForInpatient MUST NOT trigger outpatient direct-intake
    const ipTicket = await signTicket({
      fhirUser: 'Practitioner/practitioner-inpatient-doctor',
      intent: 'inpatient-rounds',
      patient: `Patient/${patientForInpatient}`,
      sub: 'practitioner-inpatient-doctor',
    })
    const ipRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: ipTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(ipRes.status).toBe(303)
    const ipLocation = new URL(ipRes.headers.get('location')!, 'http://localhost')
    expect(ipLocation.pathname).toBe('/inpatient')
    expect(ipLocation.searchParams.get('practitionerRoleId')).toBe('practitioner-role-inpatient-doctor')
    expect(ipLocation.searchParams.get('caseId')).toBeNull()
    const ipOutpatientCases = runtime.database.driver.prepare(`
      SELECT case_id FROM outpatient_case
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND patient_id = ?
    `).all(patientForInpatient)
    expect(ipOutpatientCases).toHaveLength(0)

    // 4. Launch with encounter belonging to patientForOutpatient but mismatched patientForInpatient -> 409 WORKFLOW_CONFLICT (NOT 500)
    const mismatchEncTicket = await signTicket({
      encounter: `Encounter/${createdEncounterId!}`,
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      patient: `Patient/${patientForInpatient}`,
      sub: 'practitioner-outpatient-doctor',
    })
    const mismatchEncResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: mismatchEncTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(mismatchEncResp.status).toBe(409)
    const mismatchEncErr = apiErrorSchema.parse(await mismatchEncResp.json())
    expect(mismatchEncErr.error.code).toBe('WORKFLOW_CONFLICT')
    expect(mismatchEncErr.error.message).not.toContain(patientForOutpatient)

    // 5. Department-scoped outpatient doctor without departmentId claim resolves to their PractitionerRole department
    const cardioSuffix = randomUUID().slice(0, 8)
    const cardioDoctorUserId = `user-cardio-sso-${cardioSuffix}`
    const cardioPractitionerId = `practitioner-cardio-sso-${cardioSuffix}`
    const cardioRoleId = `role-cardio-sso-${cardioSuffix}`
    const cardioActorId = `actor-cardio-sso-${cardioSuffix}`
    const cardioMembershipId = `membership-cardio-sso-${cardioSuffix}`
    const nowIso = new Date(nowMs).toISOString()
    runtime.database.driver.prepare(`
      INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
      VALUES (?, ?, ?, 1, NULL, ?, ?)
    `).run(cardioDoctorUserId, '心内科门诊医生', `cardio-sso-${randomUUID()}@demo.clinmesh.local`, nowMs, nowMs)
    runtime.database.driver.prepare(`
      INSERT INTO workspace_membership (
        membership_id, workspace_id, user_id, actor_id, status, created_at
      ) VALUES (?, 'workspace-demo', ?, ?, 'active', ?)
    `).run(cardioMembershipId, cardioDoctorUserId, cardioActorId, nowIso)
    runtime.database.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code,
        organization_id, location_id, active
      ) VALUES ('workspace-demo', ?, ?, 'outpatient-doctor', 'department-cardiology', 'location-outpatient-cardiology-302', 1)
    `).run(cardioRoleId, cardioPractitionerId)
    runtime.database.driver.prepare(`
      INSERT INTO membership_practitioner_role (
        membership_id, workspace_id, practitioner_role_id
      ) VALUES (?, 'workspace-demo', ?)
    `).run(cardioMembershipId, cardioRoleId)
    runtime.fhir.forModule('identity').create(scope, {
      active: true,
      id: cardioPractitionerId,
      name: [{ text: '心内科门诊医生' }],
      resourceType: 'Practitioner',
    })
    if (!runtime.fhir.exists(scope, 'Organization', 'department-cardiology')) {
      runtime.fhir.forModule('identity').create(scope, {
        active: true,
        id: 'department-cardiology',
        name: '心血管内科',
        partOf: { reference: 'Organization/organization-clinmesh' },
        resourceType: 'Organization',
      })
    }
    runtime.fhir.forModule('identity').create(scope, {
      active: true,
      code: [{ coding: [{ code: 'outpatient-doctor', system: 'urn:clinmesh:role' }] }],
      id: cardioRoleId,
      location: [{ reference: 'Location/location-outpatient-cardiology-302' }],
      organization: { reference: 'Organization/department-cardiology' },
      practitioner: { reference: `Practitioner/${cardioPractitionerId}` },
      resourceType: 'PractitionerRole',
    })

    const patientForCardio = `pat-launch-cardio-${randomUUID()}`
    const patientForUnknownDept = `pat-launch-unknown-dept-${randomUUID()}`
    for (const [id, name] of [
      [patientForCardio, '心内科拉起患者丙'],
      [patientForUnknownDept, '未知科室拉起患者丁'],
    ] as const) {
      runtime.fhir.forModule('outpatient').create(scope, {
        resourceType: 'Patient',
        id,
        active: true,
        name: [{ text: name }],
        gender: 'female',
        birthDate: '1965-03-10',
      })
    }

    const cardioTicket = await signTicket({
      fhirUser: `Practitioner/${cardioPractitionerId}`,
      intent: 'outpatient-consultation',
      patient: `Patient/${patientForCardio}`,
      sub: cardioPractitionerId,
    })
    const cardioRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: cardioTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(cardioRes.status).toBe(303)
    const cardioLocation = new URL(cardioRes.headers.get('location')!, 'http://localhost')
    const cardioCaseId = cardioLocation.searchParams.get('caseId')
    expect(cardioCaseId).toBeTruthy()
    const cardioRegRow = z.object({ department_id: z.string(), intake_source: z.string() }).parse(
      runtime.database.driver.prepare(`
        SELECT c.department_id, r.intake_source
        FROM registration r
        JOIN outpatient_case c
          ON c.workspace_id = r.workspace_id AND c.epoch = r.epoch AND c.case_id = r.case_id
        WHERE r.workspace_id = 'workspace-demo' AND r.epoch = 'epoch-1' AND r.case_id = ?
      `).get(cardioCaseId),
    )
    expect(cardioRegRow.intake_source).toBe('direct-intake')
    expect(cardioRegRow.department_id).toBe('department-cardiology')

    // 6. Explicit unknown departmentId fails closed (rejected before creating any outpatient case)
    const unknownDeptTicket = await signTicket({
      departmentId: 'department-nonexistent',
      fhirUser: `Practitioner/${cardioPractitionerId}`,
      intent: 'outpatient-consultation',
      patient: `Patient/${patientForUnknownDept}`,
      sub: cardioPractitionerId,
    })
    const unknownDeptRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: unknownDeptTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(unknownDeptRes.status).toBe(403)
    const unknownDeptCases = runtime.database.driver.prepare(`
      SELECT case_id FROM outpatient_case
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND patient_id = ?
    `).all(patientForUnknownDept)
    expect(unknownDeptCases).toHaveLength(0)
  })

  it('hardens config parsing, empty/symmetric-only JWKS fail-closed mode, StaffIdentityPort DB-authoritative org/location, and FHIR ID / redirect URL validation', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-hardening-')
    const rsa = await generateKeyPair('RS256')
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')

    // 1. Config validation: blank/comma-only CLINMESH_LAUNCH_ISSUERS and invalid CLINMESH_LAUNCH_JWKS_JSON fail fast
    expect(() => readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_ISSUERS: ' , , ',
      CLINMESH_LAUNCH_JWKS_JSON: JSON.stringify({ keys: [] }),
    })).toThrow(/CLINMESH_LAUNCH_ISSUERS/)

    expect(() => readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_ISSUERS: TRUSTED_ISSUER,
      CLINMESH_LAUNCH_JWKS_JSON: '{not-valid-json',
    })).toThrow(/CLINMESH_LAUNCH_JWKS_JSON/)

    expect(() => readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_ISSUERS: TRUSTED_ISSUER,
      CLINMESH_LAUNCH_JWKS_JSON: JSON.stringify({ wrongField: [] }),
    })).toThrow(/CLINMESH_LAUNCH_JWKS_JSON/)

    const proxyEnabledConfig = readServerConfig({
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: join(dir, 'cfg.sqlite'),
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
      CLINMESH_LAUNCH_ISSUERS: TRUSTED_ISSUER,
      CLINMESH_LAUNCH_JWKS_JSON: JSON.stringify({ keys: [{ ...(await exportJWK(rsa.publicKey)), kid: 'k1' }] }),
      CLINMESH_LAUNCH_TRUST_PROXY: 'true',
    })
    expect(proxyEnabledConfig.launch?.trustProxy).toBe(true)

    // 2. Empty or oct-only JWKS fails closed to 'disabled' (never reports 'asymmetric')
    const octOnlyRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'oct-only.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        jwks: { keys: [{ k: 'c2VjcmV0LWtleQ', kty: 'oct', kid: 'sym-1' }] },
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => octOnlyRuntime.close())
    expect(octOnlyRuntime.identity.getLaunchSignatureMode()).toBe('disabled')

    // 3. External StaffIdentityPort matchDepartmentId/matchWardId does NOT overwrite DB-authoritative ActorContext org/location
    const capturedDirectIntake: OutpatientLaunchDirectIntakeInput[] = []
    const staffAdapter = createReferenceStaffIdentityAdapter({
      initialStaff: [{
        active: true,
        actorId: 'actor-outpatient-doctor',
        displayName: '合成门诊医生',
        externalStaffId: 'EXT-DOC-MATCH-ONLY',
        practitionerId: 'practitioner-outpatient-doctor',
        roles: [{
          active: true,
          departmentId: 'EXT-HIS-DEPT-99',
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          roleCode: 'outpatient-doctor',
          wardId: 'EXT-HIS-CLINIC-99',
        }],
      }],
      now: () => new Date(nowMs),
      sourceSystem: TRUSTED_ISSUER,
    })
    const authScopeRuntime = await createClinMeshRuntime({
      assembly: {
        capabilityBindings: {
          'staff-identity': {
            accessLevel: 'L2-context-launch',
            provider: 'external-adapter',
            sourceLabelZh: '外部科室码映射测试',
          },
        },
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        externalPorts: [
          { implementation: staffAdapter, providerModuleId: 'external', token: STAFF_IDENTITY_PORT },
          {
            implementation: {
              ensureOutpatientLaunchCase: async (input: OutpatientLaunchDirectIntakeInput) => {
                capturedDirectIntake.push(input)
                return { caseId: 'case-auth-scope-1', patientId: input.patientId }
              },
            },
            providerModuleId: 'external',
            token: OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
          },
        ],
        worldMode: 'sandbox',
      },
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'auth-scope.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        publicKeys: [{ alg: 'RS256', key: rsa.publicKey, kid: 'rsa-auth-scope' }],
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
    })
    closeFns.push(() => authScopeRuntime.close())

    const nowSec = Math.floor(nowMs / 1_000)
    const extDeptTicket = await new SignJWT({
      departmentId: 'EXT-HIS-DEPT-99',
      externalStaffId: 'EXT-DOC-MATCH-ONLY',
      intent: 'outpatient-consultation',
      patient: 'pat-auth-scope-1',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'rsa-auth-scope', typ: 'JWT' })
      .setIssuer(TRUSTED_ISSUER)
      .setAudience(LAUNCH_AUDIENCE)
      .setSubject('EXT-DOC-MATCH-ONLY')
      .setJti(`jti-auth-scope-${randomUUID()}`)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(rsa.privateKey)

    const extDeptResp = await authScopeRuntime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: extDeptTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(extDeptResp.status).toBe(303)
    expect(capturedDirectIntake).toHaveLength(1)
    expect(capturedDirectIntake[0]!.actor.organizationId).toBe('organization-clinmesh')
    expect(capturedDirectIntake[0]!.actor.locationId).toBe('location-outpatient-doctor')

    // 4. Domain defense-in-depth: isHttpsTransportRequest, parseSafeFhirId, buildLaunchWorkbenchRedirectUrl
    expect(isHttpsTransportRequest('http://clinmesh.local', new Headers({ 'x-forwarded-proto': 'https' }))).toBe(false)
    expect(isHttpsTransportRequest('http://clinmesh.local', new Headers({ 'x-forwarded-proto': 'https, http' }), { trustProxy: true })).toBe(false)
    expect(isHttpsTransportRequest('http://clinmesh.local', new Headers({ 'x-forwarded-proto': 'http, https' }), { trustProxy: true })).toBe(true)
    expect(isHttpsTransportRequest('http://clinmesh.local', new Headers({ forwarded: 'proto=https, proto=http' }), { trustProxy: true })).toBe(false)
    expect(isHttpsTransportRequest('http://clinmesh.local', new Headers({ forwarded: 'for=10.0.0.1;proto="https"' }), { trustProxy: true })).toBe(true)

    const normalizedBadIds = normalizeLaunchTicketContext({
      aud: LAUNCH_AUDIENCE,
      encounter: 'Encounter/bad/slash',
      exp: nowSec + 60,
      iat: nowSec,
      iss: TRUSTED_ISSUER,
      jti: 'jti-bad-ids',
      patient: 'pat\r\nheader-inject',
      sub: 'staff-1',
    })
    expect(normalizedBadIds.patientId).toBeUndefined()
    expect(normalizedBadIds.encounterId).toBeUndefined()

    for (const unsafeOverride of [
      '/consultation/../admin',
      '/consultation-evil',
      '/consultation#frag',
      '/consultation\\@evil.example',
      '/consultation\r\nSet-Cookie: a=1',
      '//evil.example/consultation',
    ]) {
      expect(buildLaunchWorkbenchRedirectUrl({
        overridePath: unsafeOverride,
        practitionerRoleId: 'role-1',
        roleCode: 'outpatient-doctor',
      }), unsafeOverride).toBe('/consultation?practitionerRoleId=role-1')
    }
    expect(buildLaunchWorkbenchRedirectUrl({
      caseId: 'case-1',
      overridePath: '/consultation/detail?tab=orders',
      practitionerRoleId: 'role-1',
      roleCode: 'outpatient-doctor',
    })).toBe('/consultation/detail?tab=orders&practitionerRoleId=role-1&caseId=case-1')
  })

  describe('wires identity.getLaunchSignatureMode() into GET /api/assembly/v1/capabilities and /api/assembly/v1/profile', () => {
    const assembly = {
      capabilityScope: 'specialist-lite',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      worldMode: 'sandbox',
    } as const
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')

    const signInAsAdmin = async (runtime: Pick<ClinMeshSliceRuntime, 'app'>) => {
      const login = await runtime.app.request('/api/auth/sign-in/email', {
        body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: DEMO_PASSWORD }),
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        method: 'POST',
      })
      expect(login.status).toBe(200)
      return extractCookiePair(login.headers.get('set-cookie'))
    }

    it('reports asymmetric mode through capabilities and profile', async () => {
      const dir = await makeTempDir('clinmesh-w2-14-capabilities-asymmetric-')
      const ec = await generateKeyPair('ES256')
      const asymRuntime = await createClinMeshRuntime({
        assembly,
        authBaseUrl: 'http://localhost',
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: join(dir, 'asym.sqlite'),
        demoPassword: DEMO_PASSWORD,
        launch: {
          allowedIssuers: [TRUSTED_ISSUER],
          audience: LAUNCH_AUDIENCE,
          publicKeys: [{ alg: 'ES256', key: ec.publicKey, kid: 'ec-cap-1' }],
        },
        migrationMode: 'apply',
        now: () => new Date(nowMs),
        trustedOrigins: ['http://localhost'],
      })
      closeFns.push(() => asymRuntime.close())
      const asymCookie = await signInAsAdmin(asymRuntime)
      const asymCapRes = await asymRuntime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: asymCookie },
      })
      expect(asymCapRes.status).toBe(200)
      expect(capabilityMatrixResponseSchema.parse(await asymCapRes.json()).launchSignature).toBe('asymmetric')
      const asymProfileRes = await asymRuntime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: asymCookie },
      })
      expect(asymProfileRes.status).toBe(200)
      expect(z.object({ launchSignature: z.string() }).loose().parse(await asymProfileRes.json()).launchSignature)
        .toBe('asymmetric')
    })

    it('reports hmac-degraded mode through capabilities and profile', async () => {
      const dir = await makeTempDir('clinmesh-w2-14-capabilities-hmac-')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      let hmacRuntime: ClinMeshSliceRuntime
      try {
        hmacRuntime = await createClinMeshRuntime({
          assembly,
          authBaseUrl: 'http://localhost',
          authSecret: AUTH_SECRET,
          cursorSecret: CURSOR_SECRET,
          databasePath: join(dir, 'hmac.sqlite'),
          demoPassword: DEMO_PASSWORD,
          launch: {
            allowHmacDegraded: true,
            allowedIssuers: [TRUSTED_ISSUER],
            audience: LAUNCH_AUDIENCE,
            hmacSecret: 'explicit-hmac-degraded-secret-for-capabilities-test-32-chars',
          },
          migrationMode: 'apply',
          now: () => new Date(nowMs),
          trustedOrigins: ['http://localhost'],
        })
      } finally {
        warnSpy.mockRestore()
      }
      closeFns.push(() => hmacRuntime.close())
      const hmacCookie = await signInAsAdmin(hmacRuntime)
      const hmacCapRes = await hmacRuntime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: hmacCookie },
      })
      expect(hmacCapRes.status).toBe(200)
      expect(capabilityMatrixResponseSchema.parse(await hmacCapRes.json()).launchSignature).toBe('hmac-degraded')
      const hmacProfileRes = await hmacRuntime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: hmacCookie },
      })
      expect(hmacProfileRes.status).toBe(200)
      expect(z.object({ launchSignature: z.string() }).loose().parse(await hmacProfileRes.json()).launchSignature)
        .toBe('hmac-degraded')
    })

    it('reports disabled mode without launch configuration', async () => {
      const dir = await makeTempDir('clinmesh-w2-14-capabilities-disabled-')
      const disabledRuntime = await createClinMeshRuntime({
        assembly,
        authBaseUrl: 'http://localhost',
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: join(dir, 'disabled.sqlite'),
        demoPassword: DEMO_PASSWORD,
        migrationMode: 'apply',
        now: () => new Date(nowMs),
        trustedOrigins: ['http://localhost'],
      })
      closeFns.push(() => disabledRuntime.close())
      const disabledCookie = await signInAsAdmin(disabledRuntime)
      const disabledCapRes = await disabledRuntime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: disabledCookie },
      })
      expect(disabledCapRes.status).toBe(200)
      expect(capabilityMatrixResponseSchema.parse(await disabledCapRes.json()).launchSignature).toBe('disabled')
    })
  })

  it('rejects conflicting launch patientId and external patient-encounter-feed snapshot patient without opening a wrong chart or issuing a session', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-ext-patient-conflict-')
    const { privateKey, publicKey } = await generateKeyPair('ES256')
    const publicJwk = { ...(await exportJWK(publicKey)), alg: 'ES256', kid: 'conflict-kid', use: 'sig' }
    const nowMs = Date.parse('2026-12-08T11:30:00.000Z')

    const encounterFeedAdapter = createReferencePatientEncounterFeedAdapter({
      now: () => new Date(nowMs),
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'his.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        jwks: { keys: [publicJwk] },
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'clinical-evidence',
          'cds',
          'outpatient',
        ],
        externalPorts: [
          {
            implementation: encounterFeedAdapter,
            providerModuleId: 'external',
            token: PATIENT_ENCOUNTER_FEED_PORT,
          },
        ],
      },
    })
    closeFns.push(() => runtime.close())

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const patientA = `pat-conflict-a-${randomUUID()}`
    const patientB = `pat-conflict-b-${randomUUID()}`
    for (const [id, name, mrn] of [
      [patientA, '冲突测试患者甲', 'MRN-W214-CONFLICT-A'],
      [patientB, '冲突测试患者乙', 'MRN-W214-CONFLICT-B'],
    ] as const) {
      runtime.fhir.forModule('outpatient').create(scope, {
        resourceType: 'Patient',
        id,
        active: true,
        identifier: [{ system: 'urn:clinmesh:mrn', value: mrn }],
        name: [{ text: name }],
        gender: 'female',
        birthDate: '1988-07-07',
      })
    }

    // Emit external encounter for patient B
    encounterFeedAdapter.emitEvent({
      sourceId: 'ext-enc-belongs-to-b',
      sourceSystem: TRUSTED_ISSUER,
      payload: {
        departmentCode: 'organization-clinmesh',
        departmentName: '全科门诊',
        encounterClass: 'outpatient',
        encounterStatus: 'in-progress',
        eventType: 'encounter-admitted',
        externalEncounterId: 'ext-enc-belongs-to-b',
        externalPatientId: patientB,
        gender: 'female',
        patientName: '冲突测试患者乙',
        sourceSystem: TRUSTED_ISSUER,
      },
    })

    // Emit external encounter matching patient A via patient A's MRN identifier
    encounterFeedAdapter.emitEvent({
      sourceId: 'ext-enc-belongs-to-a-mrn',
      sourceSystem: TRUSTED_ISSUER,
      payload: {
        departmentCode: 'GM',
        departmentName: '全科门诊',
        encounterClass: 'outpatient',
        encounterStatus: 'in-progress',
        eventType: 'encounter-admitted',
        externalEncounterId: 'ext-enc-belongs-to-a-mrn',
        externalPatientId: 'MRN-W214-CONFLICT-A',
        gender: 'female',
        patientName: '冲突测试患者甲',
        sourceSystem: TRUSTED_ISSUER,
      },
    })

    const signTicket = (claims: Record<string, unknown>) =>
      new SignJWT({
        aud: LAUNCH_AUDIENCE,
        exp: Math.floor(nowMs / 1_000) + 45,
        iat: Math.floor(nowMs / 1_000),
        iss: TRUSTED_ISSUER,
        jti: randomUUID(),
        ...claims,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'conflict-kid' })
        .sign(privateKey)

    // 1. Ticket specifies patientA + external encounter belonging to patientB -> 409 WORKFLOW_CONFLICT, zero session, zero case created!
    const conflictABTicket = await signTicket({
      encounter: 'Encounter/ext-enc-belongs-to-b',
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      patient: `Patient/${patientA}`,
      sub: 'practitioner-outpatient-doctor',
    })
    const conflictABResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: conflictABTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(conflictABResp.status).toBe(409)
    expect(conflictABResp.headers.get('set-cookie')).toBeNull()
    expect(apiErrorSchema.parse(await conflictABResp.json()).error.code).toBe('WORKFLOW_CONFLICT')

    const casesAfterConflict = runtime.database.driver.prepare(`
      SELECT case_id FROM outpatient_case WHERE patient_id IN (?, ?)
    `).all(patientA, patientB)
    expect(casesAfterConflict).toHaveLength(0)

    // 2. Ticket specifies unknown patientId + external encounter belonging to patientB -> 409 WORKFLOW_CONFLICT (never silently falls back to patientB!)
    const conflictUnknownTicket = await signTicket({
      encounter: 'Encounter/ext-enc-belongs-to-b',
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      patient: 'Patient/nonexistent-patient-id',
      sub: 'practitioner-outpatient-doctor',
    })
    const conflictUnknownResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: conflictUnknownTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(conflictUnknownResp.status).toBe(409)
    expect(conflictUnknownResp.headers.get('set-cookie')).toBeNull()
    expect(apiErrorSchema.parse(await conflictUnknownResp.json()).error.code).toBe('WORKFLOW_CONFLICT')

    // 3. Matching patientA + external encounter using patientA's MRN identifier succeeds (303) and creates case for patientA!
    const consistentTicket = await signTicket({
      encounter: 'Encounter/ext-enc-belongs-to-a-mrn',
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      patient: `Patient/${patientA}`,
      sub: 'practitioner-outpatient-doctor',
    })
    const consistentResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: consistentTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(consistentResp.status).toBe(303)
    const redirectLocation = consistentResp.headers.get('location')
    expect(redirectLocation).toBeTruthy()
    const redirectUrl = new URL(redirectLocation!, 'http://localhost')
    expect(redirectUrl.searchParams.get('patientId')).toBe(patientA)
    expect(redirectUrl.searchParams.get('caseId')).toBeTruthy()
  })

  it('rejects contradictory patient and encounter for non-outpatient roles (inpatient-doctor, ward-nurse, pharmacist) with 409 WORKFLOW_CONFLICT and zero session cookie', async () => {
    const dir = await makeTempDir('clinmesh-w2-14-non-outpatient-conflict-')
    const { privateKey, publicKey } = await generateKeyPair('ES256')
    const publicJwk = { ...(await exportJWK(publicKey)), alg: 'ES256', kid: 'non-op-conflict-kid', use: 'sig' }
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z')

    const encounterFeedAdapter = createReferencePatientEncounterFeedAdapter({
      now: () => new Date(nowMs),
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'his.sqlite'),
      demoPassword: DEMO_PASSWORD,
      launch: {
        allowedIssuers: [TRUSTED_ISSUER],
        audience: LAUNCH_AUDIENCE,
        jwks: { keys: [publicJwk] },
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      trustedOrigins: ['http://localhost'],
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'clinical-evidence',
          'cds',
          'diagnostics',
          'pharmacy',
          'billing',
          'outpatient',
          'inpatient',
        ],
        externalPorts: [
          {
            implementation: encounterFeedAdapter,
            providerModuleId: 'external',
            token: PATIENT_ENCOUNTER_FEED_PORT,
          },
        ],
      },
    })
    closeFns.push(() => runtime.close())

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    if (!runtime.fhir.exists(scope, 'Organization', 'organization-inpatient-medicine')) {
      runtime.fhir.create(scope, {
        active: true,
        id: 'organization-inpatient-medicine',
        name: '内科住院部',
        resourceType: 'Organization',
      })
    }
    if (!runtime.fhir.exists(scope, 'Location', 'ward-general')) {
      runtime.fhir.create(scope, {
        id: 'ward-general',
        name: '综合内科病区',
        resourceType: 'Location',
        status: 'active',
      })
    }
    for (const [roleId, pracId, roleCode] of [
      ['practitioner-role-inpatient-doctor', 'practitioner-inpatient-doctor', 'inpatient-doctor'],
      ['practitioner-role-ward-nurse', 'practitioner-ward-nurse', 'ward-nurse'],
    ] as const) {
      if (!runtime.fhir.exists(scope, 'PractitionerRole', roleId)) {
        runtime.fhir.create(scope, {
          active: true,
          code: [{ text: roleCode }],
          id: roleId,
          location: [{ reference: 'Location/ward-general' }],
          organization: { reference: 'Organization/organization-inpatient-medicine' },
          practitioner: { reference: `Practitioner/${pracId}` },
          resourceType: 'PractitionerRole',
        })
      }
    }
    const patientA = `pat-ip-a-${randomUUID()}`
    const patientB = `pat-ip-b-${randomUUID()}`
    const localInpatientEncounterOfA = `enc-ip-a-${randomUUID()}`

    for (const [id, name, mrn] of [
      [patientA, '住院冲突测试患者甲', 'MRN-W214-IP-A'],
      [patientB, '住院冲突测试患者乙', 'MRN-W214-IP-B'],
    ] as const) {
      runtime.fhir.forModule('inpatient').create(scope, {
        resourceType: 'Patient',
        id,
        active: true,
        identifier: [{ system: 'urn:clinmesh:mrn', value: mrn }],
        name: [{ text: name }],
        gender: 'male',
        birthDate: '1975-03-20',
      })
    }

    runtime.fhir.forModule('inpatient').create(scope, {
      resourceType: 'Encounter',
      id: localInpatientEncounterOfA,
      status: 'in-progress',
      class: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'IMP' }] }],
      subject: { reference: `Patient/${patientA}` },
    })

    // External encounter feed snapshot belonging to patient B
    encounterFeedAdapter.emitEvent({
      sourceId: 'ext-ward-enc-b',
      sourceSystem: TRUSTED_ISSUER,
      payload: {
        departmentCode: 'organization-clinmesh',
        departmentName: '心内科病区',
        encounterClass: 'inpatient',
        encounterStatus: 'in-progress',
        eventType: 'encounter-admitted',
        externalEncounterId: 'ext-ward-enc-b',
        externalPatientId: patientB,
        gender: 'male',
        patientName: '住院冲突测试患者乙',
        sourceSystem: TRUSTED_ISSUER,
      },
    })

    const signTicket = (claims: Record<string, unknown>) =>
      new SignJWT({
        aud: LAUNCH_AUDIENCE,
        exp: Math.floor(nowMs / 1_000) + 45,
        iat: Math.floor(nowMs / 1_000),
        iss: TRUSTED_ISSUER,
        jti: randomUUID(),
        ...claims,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'non-op-conflict-kid' })
        .sign(privateKey)

    const countSessions = () => (
      runtime.database.driver.prepare('SELECT COUNT(*) AS count FROM auth_session_context').get() as { count: number }
    ).count
    const sessionsBefore = countSessions()

    // 1. Local FHIR Encounter (belongs to patientA) paired with patientB fails closed for inpatient-doctor, ward-nurse, and pharmacist
    for (const [sub, fhirUser, intent] of [
      ['practitioner-inpatient-doctor', 'Practitioner/practitioner-inpatient-doctor', 'inpatient-rounds'],
      ['practitioner-ward-nurse', 'Practitioner/practitioner-ward-nurse', 'ward-nursing'],
      ['practitioner-pharmacist', 'Practitioner/practitioner-pharmacist', 'pharmacy'],
    ] as const) {
      const ticket = await signTicket({
        encounter: `Encounter/${localInpatientEncounterOfA}`,
        fhirUser,
        intent,
        patient: `Patient/${patientB}`,
        sub,
      })
      const resp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
        body: JSON.stringify({ ticket }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      expect(resp.status, sub).toBe(409)
      expect(resp.headers.get('set-cookie'), sub).toBeNull()
      const err = apiErrorSchema.parse(await resp.json())
      expect(err.error.code).toBe('WORKFLOW_CONFLICT')
      expect(err.error.message).not.toContain(patientA)
    }

    // 2. External patient-encounter-feed snapshot (belongs to patientB) paired with patientA fails closed for inpatient-doctor & ward-nurse
    for (const [sub, fhirUser, intent] of [
      ['practitioner-inpatient-doctor', 'Practitioner/practitioner-inpatient-doctor', 'inpatient-rounds'],
      ['practitioner-ward-nurse', 'Practitioner/practitioner-ward-nurse', 'ward-nursing'],
    ] as const) {
      const ticket = await signTicket({
        encounter: 'Encounter/ext-ward-enc-b',
        fhirUser,
        intent,
        patient: `Patient/${patientA}`,
        sub,
      })
      const resp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
        body: JSON.stringify({ ticket }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      expect(resp.status, sub).toBe(409)
      expect(resp.headers.get('set-cookie'), sub).toBeNull()
      const err = apiErrorSchema.parse(await resp.json())
      expect(err.error.code).toBe('WORKFLOW_CONFLICT')
      expect(err.error.message).not.toContain(patientB)
    }

    // 3. Multi-role clinician with conflicting patient/encounter fails closed BEFORE returning role selection token
    const multi = seedMultiRoleClinician(runtime.database, runtime.fhir, {
      epoch: 'epoch-1',
      nowIso: new Date(nowMs).toISOString(),
      workspaceId: 'workspace-demo',
    })
    const multiConflictTicket = await signTicket({
      departmentId: 'org-cardiology',
      encounter: `Encounter/${localInpatientEncounterOfA}`,
      fhirUser: `Practitioner/${multi.practitionerId}`,
      intent: 'clinical-review',
      patient: `Patient/${patientB}`,
      sub: multi.actorId,
    })
    const multiConflictResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: multiConflictTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(multiConflictResp.status).toBe(409)
    expect(multiConflictResp.headers.get('set-cookie')).toBeNull()
    expect(apiErrorSchema.parse(await multiConflictResp.json()).error.code).toBe('WORKFLOW_CONFLICT')

    // Zero sessions were issued across all rejected conflict attempts!
    expect(countSessions()).toBe(sessionsBefore)

    // 4. Consistent inpatient-doctor launch (patientA + localInpatientEncounterOfA) succeeds with 303 & session cookie (without triggering outpatient direct-intake)
    const consistentIpTicket = await signTicket({
      encounter: `Encounter/${localInpatientEncounterOfA}`,
      fhirUser: 'Practitioner/practitioner-inpatient-doctor',
      intent: 'inpatient-rounds',
      patient: `Patient/${patientA}`,
      sub: 'practitioner-inpatient-doctor',
    })
    const consistentIpResp = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: consistentIpTicket }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(consistentIpResp.status).toBe(303)
    expect(consistentIpResp.headers.get('set-cookie')).toBeTruthy()
    expect(consistentIpResp.headers.get('location')).toBe(
      `/inpatient?practitionerRoleId=practitioner-role-inpatient-doctor&encounterId=${localInpatientEncounterOfA}&patientId=${patientA}`,
    )
    expect(countSessions()).toBe(sessionsBefore + 1)
  })
})
