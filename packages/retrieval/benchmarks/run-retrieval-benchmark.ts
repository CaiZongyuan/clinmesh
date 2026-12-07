import { existsSync, readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  SqliteFtsSearchIndex,
  type SearchIndexDocument,
  type SearchIndexPort,
} from '../src/index.ts'

interface BenchmarkQueryCase {
  readonly id: string
  readonly query: string
  readonly expectedIds: readonly string[]
  readonly category: 'cn-guideline' | 'en-clinical' | 'identifier' | 'drug-label'
}

interface BenchmarkMetrics {
  readonly engineName: string
  readonly documentCount: number
  readonly queryCount: number
  readonly coldStartMs: number
  readonly indexBuildMs: number
  readonly docsPerSec: number
  readonly hotLatencyP50Ms: number
  readonly hotLatencyP95Ms: number
  readonly hotLatencyP99Ms: number
  readonly qps: number
  readonly recallAt5: number
  readonly recallAt10: number
  readonly mrrAt10: number
  readonly ndcgAt10: number
  readonly rssDeltaMb: number
  readonly promotionGate: {
    readonly hotP95ThresholdMs: number
    readonly requiredQualityLiftPct: number
    readonly currentMeetsLatencyTarget: boolean
    readonly verdict: string
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx]!.toFixed(3))
}

function loadLocalGuidelineManifestDocs(repoRoot: string): SearchIndexDocument[] {
  const docs: SearchIndexDocument[] = []
  const manifestPaths = [
    resolve(repoRoot, 'data/manifests/guideline-sources.json'),
    resolve(repoRoot, 'data/manifests/local-guideline-sources.json'),
  ]

  for (const manifestPath of manifestPaths) {
    if (!existsSync(manifestPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        sources?: {
          id?: string
          title?: string
          publisher?: string
          specialty?: string
          topics?: { terms?: string[]; diagnosisQueries?: string[] }[]
          publishedAt?: string
        }[]
      }
      for (const src of parsed.sources ?? []) {
        if (!src.id || !src.title) continue
        const topicText = (src.topics ?? [])
          .flatMap(t => [...(t.terms ?? []), ...(t.diagnosisQueries ?? [])])
          .join(' ')
        docs.push({
          itemId: `gl_${src.id}`,
          workspaceId: 'bench',
          kind: 'guideline',
          providerId: 'local-guidelines',
          title: src.title,
          abstract: `${src.publisher ?? ''} ${src.specialty ?? ''} ${topicText}`.trim(),
          bodyText: `${src.title} ${topicText} 诊疗规范 临床推荐意见`,
          journal: src.publisher ?? 'Official Guideline',
          jurisdiction: src.publisher?.includes('WHO') ? 'WHO' : 'CN',
          retention: 'retained',
          retractionStatus: 'active',
          publishedAt: src.publishedAt ?? '2024-01-01',
          updatedAt: '2026-12-07T00:00:00Z',
        })
      }
    } catch {
      // Skip unreadable manifest gracefully
    }
  }
  return docs
}

function buildSyntheticClinicalBenchmarkCorpus(): {
  readonly docs: readonly SearchIndexDocument[]
  readonly queries: readonly BenchmarkQueryCase[]
} {
  const coreDocs: SearchIndexDocument[] = [
    {
      itemId: 'bm_stroke_large_core',
      workspaceId: 'bench',
      kind: 'paper',
      providerId: 'europe-pmc',
      title: '大核心急性缺血性卒中发病 24 小时内血管内取栓多中心 RCT',
      abstract: '针对 ASPECTS 3-5 分急性大核心梗死患者，发病 24 小时内机械取栓显著提高 90 天功能独立率（mRS 0-2）。',
      bodyText: 'Endovascular thrombectomy large core acute ischemic stroke ASPECTS 3-5 mRS 0-2 intracranial hemorrhage',
      journal: 'NEJM',
      identifiersText: '10.1056/nejmoa2401111 PMID:39001111',
      jurisdiction: 'Global',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2026-10-01',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_ckd_sglt2',
      workspaceId: 'bench',
      kind: 'paper',
      providerId: 'europe-pmc',
      title: 'Empagliflozin and Dapagliflozin in Chronic Kidney Disease',
      abstract: 'SGLT2 inhibition slowed eGFR decline and lowered cardiovascular death or renal progression by 28% (HR 0.72).',
      bodyText: '慢性肾脏病 达格列净 恩格列净 eGFR >= 20 蛋白尿 心肾保护 KDIGO',
      journal: 'N Engl J Med',
      identifiersText: '10.1056/nejmoa2204233 PMID:36331190 PMC7614055',
      jurisdiction: 'Global',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2025-04-12',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_fda_dapa_label',
      workspaceId: 'bench',
      kind: 'drug-label',
      providerId: 'openfda',
      title: 'FARXIGA / DAPAGLIFLOZIN — FDA 药品说明书',
      abstract: '10 mg orally once daily for CKD and heart failure. Do not initiate if eGFR < 25 mL/min/1.73m2; monitor ketoacidosis and volume depletion.',
      bodyText: '达格列净 肾功能调整 剂量禁忌 酮症酸中毒 黑框警告 boxed warning US-FDA',
      journal: 'openFDA Drug Labeling',
      identifiersText: 'spl:fda-dapa-001',
      jurisdiction: 'US-FDA',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2026-08-01',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_fda_fluoroquinolone',
      workspaceId: 'bench',
      kind: 'drug-label',
      providerId: 'openfda',
      title: 'LEVOFLOXACIN — FDA 药品说明书黑框警告',
      abstract: 'Boxed warning: tendinitis and tendon rupture, peripheral neuropathy, central nervous system effects, and exacerbation of myasthenia gravis.',
      bodyText: '左氧氟沙星 氟喹诺酮 黑框警告 肌腱断裂 周围神经病变 重症肌无力禁忌',
      journal: 'openFDA Drug Labeling',
      identifiersText: 'spl:fda-levo-002',
      jurisdiction: 'US-FDA',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2026-06-15',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_cap_pediatric',
      workspaceId: 'bench',
      kind: 'guideline',
      providerId: 'local-guidelines',
      title: '儿童社区获得性肺炎诊疗规范（阿莫西林一线推荐）',
      abstract: '轻症门诊儿童社区获得性肺炎首选口服阿莫西林，怀疑非典型病原体如肺炎支原体时评估大环内酯类或米诺环素。',
      bodyText: 'Pediatric community-acquired pneumonia amoxicillin mycoplasma pneumoniae macrolide resistance',
      journal: '中华儿科杂志',
      jurisdiction: 'CN',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2024-09-01',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_afib_doac',
      workspaceId: 'bench',
      kind: 'paper',
      providerId: 'pubmed',
      title: 'Direct Oral Anticoagulants in Elderly Patients with Atrial Fibrillation',
      abstract: 'Apixaban and rivaroxaban reduced major bleeding and intracranial hemorrhage compared with warfarin across CHA2DS2-VASc >= 3.',
      bodyText: '心房颤动 新型口服抗凝药 阿哌沙班 利伐沙班 华法林 出血风险 CHA2DS2-VASc',
      journal: 'Lancet',
      identifiersText: '10.1016/s0140-6736(25)00988-1 PMID:39887766',
      jurisdiction: 'Global',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2025-11-20',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_sepsis_bundle',
      workspaceId: 'bench',
      kind: 'guideline',
      providerId: 'local-guidelines',
      title: 'Surviving Sepsis Campaign 脓毒症 1 小时集束化治疗指南',
      abstract: '脓毒症休克早期乳酸监测、血培养、广谱抗菌药物静脉给药、晶体液 30 mL/kg 复苏与去甲肾上腺素升压。',
      bodyText: 'Sepsis septic shock 1-hour bundle lactate blood cultures norepinephrine crystalloid resuscitation',
      journal: 'Intensive Care Med',
      identifiersText: '10.1007/s00134-024-07001-2',
      jurisdiction: 'Global',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2024-11-01',
      updatedAt: '2026-12-07T00:00:00Z',
    },
    {
      itemId: 'bm_htn_bp_target',
      workspaceId: 'bench',
      kind: 'paper',
      providerId: 'pubmed',
      title: 'Intensive Blood Pressure Control Targeting Systolic BP Below 120 mmHg',
      abstract: 'ESPRIT and BPROAD trials demonstrated lower major cardiovascular events with intensive systolic blood pressure lowering below 120 mmHg.',
      bodyText: '高血压 强化降压 收缩压低于120 心血管事件 糖尿病合并高血压',
      journal: 'Lancet',
      identifiersText: '10.1016/s0140-6736(24)01028-6',
      jurisdiction: 'Global',
      retention: 'retained',
      retractionStatus: 'active',
      publishedAt: '2025-02-01',
      updatedAt: '2026-12-07T00:00:00Z',
    },
  ]

  // Generate 500 realistic distractor medical summaries so index scale reflects real clinic libraries
  const specialties = ['心血管内科', '神经内科', '呼吸与危重症', '消化内科', '内分泌科', '肾脏内科', '肿瘤内科', '骨科', '妇产科', '儿科']
  const distractors: SearchIndexDocument[] = Array.from({ length: 500 }, (_, i) => ({
    itemId: `bm_dist_${i + 1}`,
    workspaceId: 'bench',
    kind: i % 4 === 0 ? 'guideline' : 'paper',
    providerId: i % 2 === 0 ? 'pubmed' : 'europe-pmc',
    title: `${specialties[i % specialties.length]} 临床队列随访观察研究 #${i + 1}`,
    abstract: `Observational cohort study #${i + 1} evaluating routine biomarkers, outpatient follow-up adherence, and inpatient length of stay.`,
    bodyText: `Clinical registry report ${i + 1} biomarker validation subgroup analysis follow-up quality metric.`,
    journal: i % 3 === 0 ? 'BMJ Open' : 'Chinese Medical Journal',
    jurisdiction: i % 2 === 0 ? 'Global' : 'CN',
    retention: 'retained',
    retractionStatus: 'active',
    publishedAt: '2025-01-01',
    updatedAt: '2026-12-07T00:00:00Z',
  }))

  const queries: BenchmarkQueryCase[] = [
    { id: 'q1', query: '大核心缺血性卒中 血管内取栓', expectedIds: ['bm_stroke_large_core'], category: 'cn-guideline' },
    { id: 'q2', query: '慢性肾脏病 达格列净 eGFR', expectedIds: ['bm_ckd_sglt2', 'bm_fda_dapa_label'], category: 'cn-guideline' },
    { id: 'q3', query: '儿童社区获得性肺炎 阿莫西林', expectedIds: ['bm_cap_pediatric'], category: 'cn-guideline' },
    { id: 'q4', query: '脓毒症 1 小时集束化 去甲肾上腺素', expectedIds: ['bm_sepsis_bundle'], category: 'cn-guideline' },
    { id: 'q5', query: 'dapagliflozin eGFR chronic kidney disease', expectedIds: ['bm_ckd_sglt2', 'bm_fda_dapa_label'], category: 'en-clinical' },
    { id: 'q6', query: 'apixaban atrial fibrillation major bleeding', expectedIds: ['bm_afib_doac'], category: 'en-clinical' },
    { id: 'q7', query: 'intensive systolic blood pressure 120 mmHg', expectedIds: ['bm_htn_bp_target'], category: 'en-clinical' },
    { id: 'q8', query: '10.1056/nejmoa2204233', expectedIds: ['bm_ckd_sglt2'], category: 'identifier' },
    { id: 'q9', query: 'PMC7614055', expectedIds: ['bm_ckd_sglt2'], category: 'identifier' },
    { id: 'q10', query: 'fluoroquinolone boxed warning tendon rupture', expectedIds: ['bm_fda_fluoroquinolone'], category: 'drug-label' },
    { id: 'q11', query: '左氧氟沙星 黑框警告 肌腱断裂', expectedIds: ['bm_fda_fluoroquinolone'], category: 'drug-label' },
    { id: 'q12', query: '达格列净 酮症酸中毒 禁忌', expectedIds: ['bm_fda_dapa_label'], category: 'drug-label' },
  ]

  return { docs: [...coreDocs, ...distractors], queries }
}

export function runSearchIndexBenchmark(
  createIndex: () => SearchIndexPort,
  repoRoot = process.cwd(),
): BenchmarkMetrics {
  const rssBefore = process.memoryUsage().rss
  const coldStartBegin = performance.now()
  const index = createIndex()
  const coldStartMs = Number((performance.now() - coldStartBegin).toFixed(3))

  const guidelineDocs = loadLocalGuidelineManifestDocs(repoRoot)
  const { docs: syntheticDocs, queries } = buildSyntheticClinicalBenchmarkCorpus()
  const allDocs = [...guidelineDocs, ...syntheticDocs]

  const buildStart = performance.now()
  index.upsertBatch(allDocs)
  const indexBuildMs = Number((performance.now() - buildStart).toFixed(3))
  const docsPerSec = Math.round(allDocs.length / Math.max(indexBuildMs / 1000, 0.001))

  // Warm up 1 pass
  for (const q of queries) {
    index.search({ workspaceId: 'bench', query: q.query, limit: 10 })
  }

  // Quality metrics + 25 repeated hot passes for stable latency percentiles
  let recall5Sum = 0
  let recall10Sum = 0
  let mrr10Sum = 0
  let ndcg10Sum = 0

  for (const q of queries) {
    const expected = new Set(q.expectedIds)
    const hits = index.search({ workspaceId: 'bench', query: q.query, limit: 10 })
    const top5Ids = hits.slice(0, 5).map(h => h.itemId)
    const top10Ids = hits.map(h => h.itemId)

    const matched5 = top5Ids.filter(id => expected.has(id)).length
    const matched10 = top10Ids.filter(id => expected.has(id)).length
    recall5Sum += matched5 / expected.size
    recall10Sum += matched10 / expected.size

    const firstRank = top10Ids.findIndex(id => expected.has(id))
    if (firstRank !== -1) mrr10Sum += 1 / (firstRank + 1)

    let dcg = 0
    for (let i = 0; i < top10Ids.length; i += 1) {
      if (expected.has(top10Ids[i]!)) dcg += 1 / Math.log2(i + 2)
    }
    let idcg = 0
    for (let i = 0; i < expected.size; i += 1) {
      idcg += 1 / Math.log2(i + 2)
    }
    ndcg10Sum += idcg > 0 ? dcg / idcg : 0
  }

  const latencies: number[] = []
  const hotStart = performance.now()
  const rounds = 25
  for (let r = 0; r < rounds; r += 1) {
    for (const q of queries) {
      const t0 = performance.now()
      index.search({ workspaceId: 'bench', query: q.query, limit: 10 })
      latencies.push(performance.now() - t0)
    }
  }
  const totalHotSec = Math.max((performance.now() - hotStart) / 1000, 0.001)
  latencies.sort((a, b) => a - b)

  const rssAfter = process.memoryUsage().rss
  const rssDeltaMb = Number(Math.max(0, (rssAfter - rssBefore) / (1024 * 1024)).toFixed(2))
  const hotP95 = percentile(latencies, 95)
  const recallAt10 = Number((recall10Sum / queries.length).toFixed(4))
  const ndcgAt10 = Number((ndcg10Sum / queries.length).toFixed(4))

  const metrics: BenchmarkMetrics = {
    engineName: index.engineName,
    documentCount: allDocs.length,
    queryCount: queries.length,
    coldStartMs,
    indexBuildMs,
    docsPerSec,
    hotLatencyP50Ms: percentile(latencies, 50),
    hotLatencyP95Ms: hotP95,
    hotLatencyP99Ms: percentile(latencies, 99),
    qps: Math.round(latencies.length / totalHotSec),
    recallAt5: Number((recall5Sum / queries.length).toFixed(4)),
    recallAt10,
    mrrAt10: Number((mrr10Sum / queries.length).toFixed(4)),
    ndcgAt10,
    rssDeltaMb,
    promotionGate: {
      hotP95ThresholdMs: 100,
      requiredQualityLiftPct: 10,
      currentMeetsLatencyTarget: hotP95 <= 100,
      verdict: hotP95 <= 100 && recallAt10 >= 0.9
        ? 'KEEP_SQLITE_FTS5_DEFAULT (baseline meets <=100ms P95 & high bilingual recall; candidate vector engines must beat Recall@10 or nDCG@10 by >= +10% with P95 <= 100ms)'
        : 'EVALUATE_HYBRID_VECTOR_CANDIDATE',
    },
  }

  index.close()
  return metrics
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runSearchIndexBenchmark(() => new SqliteFtsSearchIndex({ dbPath: ':memory:' }))
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}
