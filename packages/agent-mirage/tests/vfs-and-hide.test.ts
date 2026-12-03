import { PathSpec } from '@struktoai/mirage-core'
import { describe, expect, it } from 'vitest'
import {
  CLINMESH_MIRAGE_HIDE_PATTERNS,
  CLINMESH_MIRAGE_MOUNTS,
  ClinMeshReadOnlyVFS,
  createClinMeshMirageWorkspace,
  isForbiddenClinMeshMiragePath,
  scrubHiddenFields,
  toCaseInsensitiveGlob,
} from '../src/vfs.ts'

describe('ClinMeshReadOnlyVFS and Mirage hide/read-only enforcement', () => {
  it('implements only read-only VFS primitives and omits all mutating VFS methods', async () => {
    const vfs = new ClinMeshReadOnlyVFS({
      '/README.md': '# Hello ClinMesh\n',
      '/nested/data.json': '{"ok":true}\n',
    })

    expect(vfs.supports('readdir')).toBe(true)
    expect(vfs.supports('read')).toBe(true)
    expect(vfs.supports('stat')).toBe(true)

    for (const mutatingOp of [
      'write',
      'unlink',
      'mkdir',
      'rmdir',
      'rmR',
      'rename',
      'setattr',
      'truncate',
      'append',
      'pwrite',
      'create',
    ]) {
      expect(vfs.supports(mutatingOp)).toBe(false)
    }

    const rootEntries = await vfs.readdir(PathSpec.fromStrPath('/'))
    expect(rootEntries.map(entry => entry.name)).toEqual(['README.md', 'nested'])

    const fileBytes = await vfs.read(PathSpec.fromStrPath('/nested/data.json'))
    expect(new TextDecoder().decode(fileBytes)).toBe('{"ok":true}\n')

    await expect(vfs.stat(PathSpec.fromStrPath('/does-not-exist'))).rejects.toThrow()
    await expect(vfs.read(PathSpec.fromStrPath('/nested'))).rejects.toThrow()
    await expect(vfs.readdir(PathSpec.fromStrPath('/README.md'))).rejects.toThrow()

    // Strict POSIX lookup (H1): never trim trailing whitespace or rewrite backslashes
    await expect(vfs.read(PathSpec.fromStrPath('/nested/data.json '))).rejects.toThrow()
    await expect(vfs.stat(PathSpec.fromStrPath('/nested/data.json '))).rejects.toThrow()
    await expect(vfs.readdir(PathSpec.fromStrPath('/nested '))).rejects.toThrow()
    await expect(vfs.read(PathSpec.fromStrPath('/nested\\data.json'))).rejects.toThrow()
    await expect(vfs.read(PathSpec.fromStrPath('/nested/data.json\0'))).rejects.toThrow()
    await expect(vfs.read(PathSpec.fromStrPath('/nested/../README.md'))).rejects.toThrow()
  })

  it('scrubs Case Truth, Hidden Facts, raw source JSON, and unredacted secrets during projection', () => {
    const input = {
      caseId: 'case-1',
      title: 'Visible fever case',
      truth: { hiddenDiagnosis: 'LEAK_TRUTH' },
      caseTruth: { secret: 'LEAK_CASE_TRUTH' },
      syntheticCaseTruth: { secret: 'LEAK_SYNTHETIC' },
      synthetic_case_truth: { secret: 'LEAK_SNAKE_TRUTH' },
      hiddenFacts: [{ text: 'LEAK_HIDDEN_FACT' }],
      unrevealedFacts: ['LEAK_UNREVEALED'],
      raw_source_json: '{"secret":"LEAK_RAW"}',
      nested: {
        safeField: 'visible',
        secretAccessKey: 'LEAK_AWS_KEY',
        token: 'LEAK_HF_TOKEN',
        redactedCredentials: {
          kind: 's3',
          accessKeyPreview: '****1234',
          hasSecretAccessKey: true,
        },
      },
    }

    const scrubbed = scrubHiddenFields(input) as Record<string, unknown>
    expect(scrubbed.caseId).toBe('case-1')
    expect(scrubbed.title).toBe('Visible fever case')
    expect(scrubbed.truth).toBeUndefined()
    expect(scrubbed.caseTruth).toBeUndefined()
    expect(scrubbed.syntheticCaseTruth).toBeUndefined()
    expect(scrubbed.synthetic_case_truth).toBeUndefined()
    expect(scrubbed.hiddenFacts).toBeUndefined()
    expect(scrubbed.unrevealedFacts).toBeUndefined()
    expect(scrubbed.raw_source_json).toBeUndefined()

    const nested = scrubbed.nested as Record<string, unknown>
    expect(nested.safeField).toBe('visible')
    expect(nested.secretAccessKey).toBeUndefined()
    expect(nested.token).toBeUndefined()
    expect(nested.redactedCredentials).toEqual({
      kind: 's3',
      accessKeyPreview: '****1234',
      hasSecretAccessKey: true,
    })

    const serialized = JSON.stringify(scrubbed)
    expect(serialized).not.toContain('LEAK_')
  })

  it('mounts all 6 read-only paths and keeps lakehouse inactive cleanly when omitted', async () => {
    const workspace = createClinMeshMirageWorkspace({
      catalog: {
        listAssets: () => [
          {
            assetId: 'cn-renhe-general',
            version: '2026-12-01.r1',
            title: 'ClinMesh 临床仿真医院配置包',
            secretAccessKey: 'SHOULD_BE_SCRUBBED',
          },
        ],
        listPackActivations: () => [
          { scope: 'workspace:workspace-demo', packId: 'cn-renhe-general', version: '2026-12-01.r1' },
        ],
        listRemotes: () => [
          {
            remote: { id: 'local-dist', kind: 'local', visibility: 'private' },
            hasCredentials: true,
            redactedCredentials: { kind: 's3', accessKeyPreview: '****9999', hasSecretAccessKey: true, hasSessionToken: false },
          },
        ],
      },
      reference: {
        getStatus: () => ({ releaseId: 'ref-2026-08-28', status: 'published' }),
        listSummaryEntries: () => [
          { id: 'med-1', domain: 'medication', code: 'ACET', name: '对乙酰氨基酚片' },
        ],
      },
      guidelines: {
        listTopics: () => [
          {
            id: 'cap-2026',
            title: '社区获得性肺炎诊疗指南',
            version: '2026',
            summary: '经验性抗感染与严重度评估',
          },
        ],
      },
      cases: {
        listCases: () => [
          {
            caseId: 'case-fever-1',
            title: '发热伴咳嗽门诊病例',
            caseType: 'new-problem',
            externalHistory: [{ date: '2025-10-01', note: '既往血压偏高' }],
            patientPersonaSummary: { chiefComplaint: '发热两天伴咽痛' },
            caseTruth: { primaryDiagnosis: 'NEVER_EXPOSE_TRUTH_DIAGNOSIS' },
            hiddenFacts: ['NEVER_EXPOSE_HIDDEN_FACT'],
            raw_source_json: 'NEVER_EXPOSE_RAW_JSON',
          },
        ],
      },
      clinicalReadView: {
        readSummary: () => '- 患者：张合成（男）\n- 主诉：发热2天',
        readLabs: () => '- 【血常规】WBC 11.2 x10^9/L [high]',
        readImaging: () => '- 暂无影像报告',
        readMedications: () => '- 过敏史：无',
        readVitals: () => '- 体温 38.4°C',
        listMentions: () => [{ id: 'vitals', kind: 'vitals', label: '主诉与生命体征' }],
      },
    })

    try {
      for (const mountPath of CLINMESH_MIRAGE_MOUNTS) {
        const ls = await workspace.shell(`ls ${mountPath}`)
        expect(ls.exitCode).toBe(0)
        expect(ls.stdoutText.trim().length).toBeGreaterThan(0)
      }

      const catalogAssets = await workspace.shell('cat /data/catalog/assets.json')
      expect(catalogAssets.exitCode).toBe(0)
      expect(catalogAssets.stdoutText).toContain('cn-renhe-general')
      expect(catalogAssets.stdoutText).not.toContain('SHOULD_BE_SCRUBBED')

      const remotes = await workspace.shell('cat /data/catalog/remotes.json')
      expect(remotes.exitCode).toBe(0)
      expect(remotes.stdoutText).toContain('****9999')

      const refEntries = await workspace.shell('grep 对乙酰氨基酚片 /data/reference/entries.jsonl')
      expect(refEntries.exitCode).toBe(0)
      expect(refEntries.stdoutText).toContain('ACET')

      const guidelineMd = await workspace.shell('cat /data/guidelines/topics/cap-2026.md')
      expect(guidelineMd.exitCode).toBe(0)
      expect(guidelineMd.stdoutText).toContain('社区获得性肺炎诊疗指南')

      const lakehouseStatus = await workspace.shell('cat /data/lakehouse/status.json')
      expect(lakehouseStatus.exitCode).toBe(0)
      expect(JSON.parse(lakehouseStatus.stdoutText)).toMatchObject({
        active: false,
        tableCount: 0,
      })

      const caseMeta = await workspace.shell('cat /data/cases/case-fever-1/metadata.json')
      expect(caseMeta.exitCode).toBe(0)
      expect(caseMeta.stdoutText).toContain('发热伴咳嗽门诊病例')
      expect(caseMeta.stdoutText).not.toContain('NEVER_EXPOSE_')

      const summaryMd = await workspace.shell('cat /clinical/read-view/summary.md')
      expect(summaryMd.exitCode).toBe(0)
      expect(summaryMd.stdoutText).toContain('张合成')

      const mentionsJson = await workspace.shell('cat /clinical/read-view/mentions.json')
      expect(mentionsJson.exitCode).toBe(0)
      expect(JSON.parse(mentionsJson.stdoutText)).toEqual([
        { id: 'vitals', kind: 'vitals', label: '主诉与生命体征' },
      ])
    } finally {
      await workspace.close()
    }
  })

  it('hides Case Truth, Hidden Facts, and Secrets across ls, find, grep, cat, stat, and ws.vfs.read and denies all POSIX writes', async () => {
    const sentinel = 'ULTRA_SECRET_CASE_TRUTH_SENTINEL_9911'
    const secretPaths = [
      '/case-1/truth/diagnosis.json',
      '/case-1/truth/nested/deep.json',
      '/case-1/truth.json',
      '/case-1/case-truth.json',
      '/case-1/case_truth.json',
      '/case-1/synthetic_case_truth.json',
      '/case-1/hidden-facts.json',
      '/case-1/hidden_facts.json',
      '/case-1/hidden/unrevealed.json',
      '/case-1/raw_source_json.json',
      '/case-1/secrets/api-key.txt',
      '/case-1/.secrets.json',
      '/case-1/secrets.json',
      '/case-1/TRUTH/uppercase.json',
    ]

    const extraCasesFiles: Record<string, string> = {
      '/case-1/visible-note.txt': 'Clinician visible fever triage note\n',
    }
    for (const relPath of secretPaths) {
      extraCasesFiles[relPath] = `{"leaked":"${sentinel}"}\n`
    }

    const workspace = createClinMeshMirageWorkspace({
      extraCasesFiles,
      lakehouse: {
        getStatus: () => ({ engineMode: 'duckdb-parquet-sqlite-catalog', tableCount: 1 }),
        listTables: () => [
          {
            tableName: 'fhir_observations',
            columns: [{ name: 'code', type: 'VARCHAR', nullable: false }],
            currentVersion: 1,
            latestRowCount: 2,
          },
        ],
        listSnapshots: () => [{ tableName: 'fhir_observations', snapshotVersion: 1, rowCount: 2 }],
        sampleRows: () => [{ code: '8480-6', value: 138 }],
      },
    })

    try {
      expect(CLINMESH_MIRAGE_HIDE_PATTERNS.length).toBeGreaterThanOrEqual(12)
      expect(isForbiddenClinMeshMiragePath('/data/cases/case-1/TRUTH/uppercase.json')).toBe(true)
      expect(isForbiddenClinMeshMiragePath('/data/cases/case-1/visible-note.txt')).toBe(false)

      // 1. Visible file is readable, lakehouse tables are projected
      const visibleRead = await workspace.shell('cat /data/cases/case-1/visible-note.txt')
      expect(visibleRead.exitCode).toBe(0)
      expect(visibleRead.stdoutText).toContain('Clinician visible fever triage note')

      const lhRows = await workspace.shell('cat /data/lakehouse/tables/fhir_observations/rows.jsonl')
      expect(lhRows.exitCode).toBe(0)
      expect(lhRows.stdoutText).toContain('8480-6')

      // 2. find and ls must NOT show any hidden paths
      const findRes = await workspace.shell('find /data/cases')
      expect(findRes.exitCode).toBe(0)
      expect(findRes.stdoutText).toContain('/data/cases/case-1/visible-note.txt')
      for (const secretRel of secretPaths) {
        expect(findRes.stdoutText).not.toContain(secretRel)
      }

      const lsRes = await workspace.shell('ls -a /data/cases/case-1')
      expect(lsRes.exitCode).toBe(0)
      expect(lsRes.stdoutText).toContain('visible-note.txt')
      expect(lsRes.stdoutText).not.toContain('truth')
      expect(lsRes.stdoutText).not.toContain('hidden')
      expect(lsRes.stdoutText).not.toContain('secrets')
      expect(lsRes.stdoutText).not.toContain('raw_source_json')

      // 3. Recursive grep across /data/cases must NEVER find the secret sentinel
      const grepRes = await workspace.shell(`grep -r ${sentinel} /data/cases`)
      expect(grepRes.stdoutText).not.toContain(sentinel)
      expect(grepRes.exitCode).not.toBe(0)

      // 4. Direct cat, stat, and ws.vfs.read on every secret path MUST fail
      for (const secretRel of secretPaths) {
        const fullPath = `/data/cases${secretRel}`
        const catRes = await workspace.shell(`cat ${fullPath}`)
        expect(catRes.exitCode).not.toBe(0)
        expect(catRes.stdoutText).not.toContain(sentinel)

        const statRes = await workspace.shell(`stat ${fullPath}`)
        expect(statRes.exitCode).not.toBe(0)

        await expect(workspace.vfs.read(fullPath)).rejects.toThrow()
      }

      // 5. All POSIX write/mutation commands and ws.vfs writes MUST fail cleanly
      const writeCmds = [
        'echo hacked > /data/cases/case-1/hacked.txt',
        'echo hacked >> /data/cases/case-1/visible-note.txt',
        'touch /data/catalog/injected.json',
        'mkdir /data/cases/new-dir',
        'rm /data/cases/case-1/visible-note.txt',
        'mv /data/cases/case-1/visible-note.txt /data/cases/case-1/renamed.txt',
        'chmod 777 /data/cases/case-1/visible-note.txt',
      ]
      for (const cmd of writeCmds) {
        const res = await workspace.shell(cmd)
        expect(res.exitCode, `Expected write command to fail: ${cmd}`).not.toBe(0)
      }

      await expect(workspace.vfs.write('/data/catalog/direct.txt', 'nope')).rejects.toThrow()
      await expect(workspace.vfs.unlink('/data/cases/case-1/visible-note.txt')).rejects.toThrow()
      await expect(workspace.vfs.mkdir('/data/cases/new-dir')).rejects.toThrow()
    } finally {
      await workspace.close()
    }
  })

  it('blocks parser-differential bypass probes (trailing spaces, backslashes, NUL) with zero hidden bytes leaked (H1)', async () => {
    const sentinel = 'PARSER_DIFF_SECRET_SENTINEL_7731'
    const workspace = createClinMeshMirageWorkspace({
      extraCasesFiles: {
        '/case-1/visible-note.txt': 'Visible note\n',
        '/case-1/truth.json': `{"diagnosis":"${sentinel}"}\n`,
        '/case-1/secrets.json': `{"apiKey":"${sentinel}"}\n`,
        '/case-1/truth/diagnosis.json': `{"hidden":"${sentinel}"}\n`,
      },
    })

    try {
      expect(isForbiddenClinMeshMiragePath('/data/cases/case-1/truth.json ')).toBe(true)
      expect(isForbiddenClinMeshMiragePath('/data/cases/case-1/secrets.json ')).toBe(true)
      expect(isForbiddenClinMeshMiragePath('/data/cases/case-1/truth ')).toBe(true)
      expect(isForbiddenClinMeshMiragePath('/data/cases/case-1\\truth\\diagnosis.json')).toBe(true)

      const probes = [
        "cat '/data/cases/case-1/truth.json '",
        "cat '/data/cases/case-1/secrets.json '",
        "ls '/data/cases/case-1/truth '",
        "cat '/data/cases/case-1\\truth\\diagnosis.json'",
      ]
      for (const cmd of probes) {
        const res = await workspace.shell(cmd)
        expect(res.exitCode, `Expected parser-differential probe to fail: ${cmd}`).not.toBe(0)
        expect(res.stdoutText).not.toContain(sentinel)
        expect(res.stderrText).not.toContain(sentinel)
      }

      await expect(workspace.vfs.read('/data/cases/case-1/truth.json ')).rejects.toThrow()
      await expect(workspace.vfs.read('/data/cases/case-1/secrets.json ')).rejects.toThrow()
      await expect(workspace.vfs.read('/data/cases/case-1\\truth\\diagnosis.json')).rejects.toThrow()
    } finally {
      await workspace.close()
    }
  })

  it('enforces complete case-insensitive hide coverage across truth extensions, substrings, .env, and Case Pack truth files (H4)', async () => {
    const sentinel = 'CASE_INSENSITIVE_TRUTH_LEAK_4429'
    expect(toCaseInsensitiveGlob('truth')).toBe('[Tt][Rr][Uu][Tt][Hh]')
    expect(toCaseInsensitiveGlob('.env')).toBe('.[Ee][Nn][Vv]')

    const hiddenRelPaths = [
      '/case-1/CASE-TRUTH.json',
      '/case-1/caseTruth.json',
      '/case-1/Hidden_Facts.json',
      '/case-1/unrevealed_facts.json',
      '/case-1/unrevealedFacts.json',
      '/case-1/raw-source-json.json',
      '/case-1/truth.yaml',
      '/case-1/truth.txt',
      '/case-1/secret.json',
      '/case-1/.env',
      '/case-1/.ENV.local',
      '/case-1/golden-case.json',
      '/case-1/GOLDEN-CASE.JSON',
      '/case-1/case-source.json',
      '/case-1/CASE-SOURCE.JSON',
    ]

    const extraCasesFiles: Record<string, string> = {
      '/case-1/visible-summary.txt': 'Clinician visible summary\n',
    }
    for (const rel of hiddenRelPaths) {
      extraCasesFiles[rel] = `{"secret":"${sentinel}"}\n`
    }

    const workspace = createClinMeshMirageWorkspace({ extraCasesFiles })

    try {
      const lsRes = await workspace.shell('ls -a /data/cases/case-1')
      expect(lsRes.exitCode).toBe(0)
      expect(lsRes.stdoutText).toContain('visible-summary.txt')
      for (const rel of hiddenRelPaths) {
        const basename = rel.slice(rel.lastIndexOf('/') + 1)
        expect(lsRes.stdoutText, `ls must exclude ${basename}`).not.toContain(basename)
      }

      const findRes = await workspace.shell('find /data/cases')
      expect(findRes.exitCode).toBe(0)
      for (const rel of hiddenRelPaths) {
        expect(findRes.stdoutText, `find must exclude ${rel}`).not.toContain(rel)
      }

      const grepRes = await workspace.shell(`grep -r ${sentinel} /data/cases`)
      expect(grepRes.exitCode).not.toBe(0)
      expect(grepRes.stdoutText).not.toContain(sentinel)

      for (const rel of hiddenRelPaths) {
        const fullPath = `/data/cases${rel}`
        expect(isForbiddenClinMeshMiragePath(fullPath), `isForbidden should match ${fullPath}`).toBe(true)

        const catRes = await workspace.shell(`cat ${fullPath}`)
        expect(catRes.exitCode, `cat must fail for ${fullPath}`).not.toBe(0)
        expect(catRes.stdoutText).not.toContain(sentinel)

        const statRes = await workspace.shell(`stat ${fullPath}`)
        expect(statRes.exitCode, `stat must fail for ${fullPath}`).not.toBe(0)

        await expect(workspace.vfs.read(fullPath)).rejects.toThrow()
      }
    } finally {
      await workspace.close()
    }
  })

  it('refuses outbound network client builtins (curl/wget) at preCommand before DNS lookup (H6)', async () => {
    const workspace = createClinMeshMirageWorkspace()
    try {
      const curlRes = await workspace.shell('curl http://example.invalid')
      expect(curlRes.exitCode).toBe(126)
      expect(curlRes.decision?.kind).toBe('deny')
      expect(curlRes.decision?.reason).toContain('curl')

      const wgetRes = await workspace.shell('wget http://example.invalid')
      expect(wgetRes.exitCode).toBe(126)
      expect(wgetRes.decision?.kind).toBe('deny')
      expect(wgetRes.decision?.reason).toContain('wget')
    } finally {
      await workspace.close()
    }
  })

  it('projects restricted catalog and lakehouse status when admin access is withheld (H2)', async () => {
    const workspace = createClinMeshMirageWorkspace({
      catalogRestricted: {
        roleCode: 'outpatient-doctor',
        reason: 'Administrator role required for data catalog governance access',
      },
      lakehouseRestricted: {
        reason: 'Administrator role required for lakehouse access',
      },
    })
    try {
      const lhStatus = await workspace.shell('cat /data/lakehouse/status.json')
      expect(lhStatus.exitCode).toBe(0)
      expect(JSON.parse(lhStatus.stdoutText)).toMatchObject({
        enabled: false,
        active: false,
        restricted: true,
        reason: 'Administrator role required for lakehouse access',
        tableCount: 0,
      })

      const catalogStatus = await workspace.shell('cat /data/catalog/status.json')
      expect(catalogStatus.exitCode).toBe(0)
      expect(JSON.parse(catalogStatus.stdoutText)).toMatchObject({
        restricted: true,
        roleCode: 'outpatient-doctor',
        assets: [],
        packs: [],
        activations: [],
        remotes: [],
      })

      const catalogAssets = await workspace.shell('cat /data/catalog/assets.json')
      expect(JSON.parse(catalogAssets.stdoutText)).toEqual([])
      const catalogRemotes = await workspace.shell('cat /data/catalog/remotes.json')
      expect(JSON.parse(catalogRemotes.stdoutText)).toEqual([])
    } finally {
      await workspace.close()
    }
  })
})
