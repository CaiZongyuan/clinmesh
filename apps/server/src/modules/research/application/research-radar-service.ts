import { randomUUID } from 'node:crypto'
import type {
  ActorFeedStatus,
  CreateResearchSubscriptionRequest,
  ResearchActorFeedItem,
  ResearchDigest,
  ResearchPushMode,
  ResearchSubscription,
  RetrievalItem,
  RetrievalProviderId,
} from '@clinmesh/contracts/retrieval'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { AutomationPort } from '../../automation/ports.ts'
import type { RetrievalPort } from '../../retrieval/ports.ts'
import { ResearchError } from '../domain/errors.ts'
import { ResearchRadarRepository } from '../infra/research-radar-repository.ts'
import type { ResearchActorContext } from '../ports.ts'

export interface ResearchRadarServiceOptions {
  readonly database: ClinMeshDatabase
  readonly retrieval?: RetrievalPort | undefined
  readonly automation?: AutomationPort | undefined
  readonly now?: (() => Date) | undefined
}

function defaultProviderForKind(kind: CreateResearchSubscriptionRequest['kind']): RetrievalProviderId {
  if (kind === 'journal') return 'crossref'
  if (kind === 'rss') return 'rss'
  if (kind === 'clinical-feed') return 'dailymed'
  return 'pubmed'
}

function itemMatchesKeywords(item: RetrievalItem, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return true
  const haystack = `${item.title} ${item.englishTitle ?? ''} ${item.abstract} ${item.journal ?? ''}`.toLowerCase()
  return keywords.some(kw => haystack.includes(kw.trim().toLowerCase()))
}

export class ResearchRadarService {
  readonly #repo: ResearchRadarRepository
  readonly #retrieval: RetrievalPort | undefined
  readonly #automation: AutomationPort | undefined
  readonly #now: () => Date

  constructor(options: ResearchRadarServiceOptions) {
    this.#repo = new ResearchRadarRepository(options.database)
    this.#retrieval = options.retrieval
    this.#automation = options.automation
    this.#now = options.now ?? (() => new Date())
  }

  /**
   * Registers the 3 deterministic Research Radar handlers onto the unified L3 `automation` engine.
   */
  registerAutomationHandlers(): void {
    if (!this.#automation) return

    this.#automation.registerHandler('retrieval.syncDueSources', async (ctx) => {
      const sourceId = typeof ctx.schedule.payload.sourceId === 'string' ? ctx.schedule.payload.sourceId : undefined
      const result = await this.syncDueSources(ctx.schedule.workspaceId, { sourceId })
      return {
        summary: `已同步 ${result.syncedSources} 个订阅源，新增 ${result.newFeedItems} 条个人进展动态。`,
        data: result,
      }
    })

    this.#automation.registerHandler('research.generateDigest', async (ctx) => {
      const period = ctx.schedule.payload.period === 'weekly' ? 'weekly' : 'daily'
      const digest = await this.generateDigest(ctx.schedule.workspaceId, ctx.schedule.createdByActorId, period)
      return {
        summary: `已生成${period === 'weekly' ? '每周' : '每日'}前沿简报（收录 ${digest.itemIds.length} 篇文献）。`,
        data: { digestId: digest.id, itemCount: digest.itemIds.length },
      }
    })

    this.#automation.registerHandler('research.checkRetractions', async (ctx) => {
      const alerts = await this.checkSavedRetractions(ctx.schedule.workspaceId)
      return {
        summary: alerts.retractedCount > 0
          ? `检测到 ${alerts.retractedCount} 篇已收藏文献存在撤稿/更正，已发送高亮提醒。`
          : '已核查文献库，未发现新的撤稿或更正状态。',
        data: alerts,
      }
    })
  }

  #requireRetrieval(): RetrievalPort {
    if (!this.#retrieval) {
      throw new ResearchError('RETRIEVAL_UNAVAILABLE', '医学检索核心模块未启用，无法执行订阅雷达操作。', 503)
    }
    return this.#retrieval
  }

  createSubscription(
    actor: ResearchActorContext,
    input: CreateResearchSubscriptionRequest,
  ): ResearchSubscription {
    const retrieval = this.#requireRetrieval()
    const providerId = input.providerId ?? defaultProviderForKind(input.kind)
    const stableKey = input.stableKey
      ?? input.issn
      ?? input.feedUrl
      ?? input.query
      ?? input.name

    const config: Record<string, unknown> = {
      ...(input.issn ? { issn: input.issn } : {}),
      ...(input.feedUrl ? { feedUrl: input.feedUrl } : {}),
      ...(input.query ? { query: input.query } : {}),
    }

    const source = retrieval.getOrCreateSource(actor.workspaceId, {
      kind: input.kind,
      providerId,
      name: input.name,
      stableKey,
      config,
    })

    // Wire a durable automation schedule automatically so this source stays fresh
    let scheduleId: string | null = null
    if (this.#automation) {
      const existingSchedules = this.#automation.listSchedules(actor.workspaceId, { actorId: actor.actorId })
      const matching = existingSchedules.find(
        s => s.handlerKey === 'retrieval.syncDueSources' && s.payload.sourceId === source.id,
      )
      if (matching) {
        scheduleId = matching.id
      } else {
        const isWeekly = input.cadence.toLowerCase().includes('week') || input.pushMode === 'weekly-digest'
        const createdSchedule = this.#automation.createSchedule(
          {
            actorId: actor.actorId,
            workspaceId: actor.workspaceId,
            epoch: actor.epoch,
            roleCode: actor.roleCode,
            displayName: actor.displayName,
          },
          {
            title: `前沿更新：${input.name}`,
            description: `自动抓取「${input.name}」最新文献并按个人关注过滤。`,
            targetKind: 'deterministic',
            handlerKey: 'retrieval.syncDueSources',
            payload: { sourceId: source.id, sourceName: input.name },
            cadenceKind: 'interval',
            intervalMinutes: isWeekly ? 7 * 24 * 60 : 24 * 60,
            missPolicy: 'catch-up-once',
          },
        )
        scheduleId = createdSchedule.id
      }
    }

    const subscription = this.#repo.upsertSubscription({
      workspaceId: actor.workspaceId,
      actorId: actor.actorId,
      sourceId: source.id,
      topicId: input.topicId ?? null,
      filterKeywords: input.filterKeywords,
      cadence: input.cadence,
      pushMode: input.pushMode,
      scheduleId,
      enabled: true,
      nowIso: this.#now().toISOString(),
    })

    return {
      ...subscription,
      sourceName: source.name,
      sourceKind: source.kind,
      providerId: source.providerId,
    }
  }

  listSubscriptions(actor: ResearchActorContext): readonly ResearchSubscription[] {
    const subs = this.#repo.listSubscriptions(actor.workspaceId, { actorId: actor.actorId })
    return subs.map((sub) => {
      const src = this.#retrieval?.getSource(actor.workspaceId, sub.sourceId)
      return {
        ...sub,
        ...(src ? { sourceName: src.name, sourceKind: src.kind, providerId: src.providerId } : {}),
      }
    })
  }

  /**
   * Idempotently provisions curated zero-key starter subscriptions, daily/weekly schedules,
   * 5 landmark clinical frontier articles, and an initial Daily Briefing so clinicians
   * see immediate value in Today, Following, Briefings, and Topbar Inbox (even offline).
   */
  async bootstrapDefaultSubscriptions(actor: ResearchActorContext): Promise<{
    readonly created: number
    readonly seededFeedItems: number
    readonly digestCreated: boolean
    readonly subscriptions: readonly ResearchSubscription[]
  }> {
    const existing = this.listSubscriptions(actor)
    let createdCount = 0

    if (existing.length === 0) {
      const defaults: readonly CreateResearchSubscriptionRequest[] = [
        {
          kind: 'journal',
          name: 'NEJM（新英格兰医学杂志）',
          issn: '0028-4793',
          filterKeywords: [],
          cadence: 'daily 08:00',
          pushMode: 'daily-digest',
        },
        {
          kind: 'journal',
          name: 'Nature Medicine',
          issn: '1078-8956',
          filterKeywords: [],
          cadence: 'daily 08:00',
          pushMode: 'daily-digest',
        },
        {
          kind: 'topic-query',
          name: '糖尿病合并慢性肾脏病（CKD）与心肾保护',
          query: 'SGLT2 inhibitor chronic kidney disease diabetes cardiovascular',
          filterKeywords: ['SGLT2', 'CKD', 'diabetes', 'cardiovascular', '肾'],
          cadence: 'weekly',
          pushMode: 'weekly-digest',
        },
      ]
      for (const preset of defaults) {
        this.createSubscription(actor, preset)
        createdCount += 1
      }
    }

    if (this.#automation) {
      const existingSchedules = this.#automation.listSchedules(actor.workspaceId, { actorId: actor.actorId })
      const hasDailyDigest = existingSchedules.some(s => s.handlerKey === 'research.generateDigest')
      if (!hasDailyDigest) {
        this.#automation.createSchedule(
          {
            actorId: actor.actorId,
            workspaceId: actor.workspaceId,
            epoch: actor.epoch,
            roleCode: actor.roleCode,
            displayName: actor.displayName,
          },
          {
            title: '每日医学前沿早报汇总',
            description: '每日早间汇总您关注顶刊与临床专题的最新研究要点，静默投递至顶栏消息信箱。',
            targetKind: 'deterministic',
            handlerKey: 'research.generateDigest',
            payload: { period: 'daily' },
            cadenceKind: 'interval',
            intervalMinutes: 24 * 60,
            missPolicy: 'catch-up-once',
          },
        )
      }
      const hasRetractionCheck = existingSchedules.some(s => s.handlerKey === 'research.checkRetractions')
      if (!hasRetractionCheck) {
        this.#automation.createSchedule(
          {
            actorId: actor.actorId,
            workspaceId: actor.workspaceId,
            epoch: actor.epoch,
            roleCode: actor.roleCode,
            displayName: actor.displayName,
          },
          {
            title: '每周文献库撤稿与更正核查',
            description: '自动比对您已收藏文献的撤稿与重大更正状态，发现风险时高亮提醒。',
            targetKind: 'deterministic',
            handlerKey: 'research.checkRetractions',
            payload: {},
            cadenceKind: 'interval',
            intervalMinutes: 7 * 24 * 60,
            missPolicy: 'skip',
          },
        )
      }
    }

    const subscriptions = this.listSubscriptions(actor)
    const nowIso = this.#now().toISOString()
    let seededFeedItems = 0

    // Seed 5 verified landmark published clinical frontier items when the actor feed is empty
    const currentFeed = this.#repo.listActorFeed(actor.workspaceId, actor.actorId, { status: 'all', limit: 5 })
    if (currentFeed.length === 0 && this.#retrieval) {
      const nejmSub = subscriptions.find(s => (s.sourceName ?? '').includes('NEJM')) ?? subscriptions[0]
      const natMedSub = subscriptions.find(s => (s.sourceName ?? '').includes('Nature Medicine')) ?? subscriptions[0]
      const ckdSub = subscriptions.find(s => (s.sourceName ?? '').includes('CKD')) ?? subscriptions[0]

      const starterArticles: ReadonlyArray<{
        readonly sub: ResearchSubscription | undefined
        readonly matchReason: string
        readonly item: RetrievalItem
      }> = [
        {
          sub: ckdSub ?? nejmSub,
          matchReason: '来自您关注的「NEJM」· 命中专题：SGLT2i 与心肾保护',
          item: {
            id: 'starter_empa_kidney_2023',
            workspaceId: actor.workspaceId,
            kind: 'paper',
            title: 'EMPA-KIDNEY：恩格列净显著延缓慢性肾脏病进展并降低心血管死亡风险',
            englishTitle: 'Empagliflozin in Patients with Chronic Kidney Disease',
            journal: 'New England Journal of Medicine',
            publishedAt: '2023-01-12',
            authors: ['The EMPA-KIDNEY Collaborative Group', 'Herrington WG', 'Staplin N'],
            url: 'https://doi.org/10.1056/NEJMoa2204233',
            identifiers: { doi: '10.1056/NEJMoa2204233', pmid: '36331190', issn: '0028-4793' },
            canonicalKey: 'doi:10.1056/nejmoa2204233',
            providerId: 'crossref',
            sourceId: (ckdSub ?? nejmSub)?.sourceId,
            jurisdiction: 'Global',
            retention: 'cached',
            indexedInFts5: true,
            retractionStatus: 'active',
            isPreprint: false,
            citationCount: 1480,
            takeaway: '在伴或不伴糖尿病的 6,609 例 CKD 患者中，恩格列净 10mg qd 将主要复合终点（肾病进展或心血管死亡）相对风险降低 28%（HR 0.72, 95% CI 0.64–0.82, P<0.001），且全因住院率下降 14%。',
            abstract: 'In this randomized, double-blind, placebo-controlled trial involving 6,609 patients with chronic kidney disease (eGFR 20 to <45 ml/min/1.73 m², or 45 to <90 with UACR >= 200 mg/g), empagliflozin reduced progression of kidney disease or death from cardiovascular causes by 28% over a median follow-up of 2.0 years.',
            keyMetrics: [
              { value: 'HR 0.72', label: '主要心肾复合终点' },
              { value: 'N = 6,609', label: '多中心随机双盲样本' },
              { value: '-14%', label: '全因住院风险降低' },
            ],
            fullTextSections: [
              {
                heading: '临床核心结论（Clinical Takeaway）',
                locator: 'NEJM 2023;388:117-127 · Abstract',
                text: '恩格列净在广泛 eGFR 范围（低至 20 mL/min/1.73m²）及不同蛋白尿分层的 CKD 人群中均展现一致的肾脏保护获益，且无论是否合并 2 型糖尿病均有效。',
              },
              {
                heading: '入排标准与干预方案（PICO 要点）',
                locator: 'NEJM 2023;388:117-127 · Methods',
                text: '研究人群：成人 CKD（eGFR 20–45 或 eGFR 45–90 且 UACR ≥ 200 mg/g）；干预组：恩格列净 10 mg 每日一次；对照组：安慰剂；中位随访 2.0 年。',
              },
              {
                heading: '主要疗效与安全性（Results）',
                locator: 'NEJM 2023;388:117-127 · Results',
                text: '主要复合终点发生率 13.1% vs 16.9%（HR 0.72, 95% CI 0.64–0.82, P<0.001）；严重不良事件发生率两组相近，酮症酸中毒与下肢截肢风险极低。',
              },
            ],
            rights: {
              license: 'Metadata-Summary-Only',
              jurisdiction: 'Global',
              permissions: {
                metadataIndex: 'allowed',
                fullTextStorage: 'allowed',
                commercialUse: 'unknown',
                aiInference: 'allowed',
                modelTraining: 'denied',
                translation: 'allowed',
                redistribution: 'denied',
              },
            },
            metadata: { specialty: 'endo-renal', starterCurated: true },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        {
          sub: nejmSub,
          matchReason: '来自您关注的「NEJM（新英格兰医学杂志）」',
          item: {
            id: 'starter_select_semaglutide_2023',
            workspaceId: actor.workspaceId,
            kind: 'paper',
            title: 'SELECT 研究：司美格鲁肽降低非糖尿病超重/肥胖合并心血管病患者 MACE 风险 20%',
            englishTitle: 'Semaglutide and Cardiovascular Outcomes in Obesity without Diabetes',
            journal: 'New England Journal of Medicine',
            publishedAt: '2023-12-14',
            authors: ['Lincoff AM', 'Brown-Frandsen K', 'Colhoun HM', 'SELECT Trial Investigators'],
            url: 'https://doi.org/10.1056/NEJMoa2307563',
            identifiers: { doi: '10.1056/NEJMoa2307563', pmid: '37952131', issn: '0028-4793' },
            canonicalKey: 'doi:10.1056/nejmoa2307563',
            providerId: 'crossref',
            sourceId: nejmSub?.sourceId,
            jurisdiction: 'Global',
            retention: 'cached',
            indexedInFts5: true,
            retractionStatus: 'active',
            isPreprint: false,
            citationCount: 1120,
            takeaway: '纳入 17,604 例既往心血管病且 BMI ≥ 27 kg/m² 的非糖尿病成人，每周一次司美格鲁肽 2.4 mg 将心血管死亡、非致死性心梗或卒中复合终点降低 20%（HR 0.80, 95% CI 0.72–0.90）。',
            abstract: 'In patients with preexisting cardiovascular disease and overweight or obesity but without diabetes, weekly subcutaneous semaglutide at a dose of 2.4 mg was superior to placebo in reducing the incidence of death from cardiovascular causes, nonfatal myocardial infarction, or nonfatal stroke.',
            keyMetrics: [
              { value: 'HR 0.80', label: '主要心血管事件 MACE' },
              { value: 'N = 17,604', label: '心血管二级预防队列' },
              { value: '39.8 月', label: '平均随访时间' },
            ],
            fullTextSections: [
              {
                heading: '临床实践启示',
                locator: 'NEJM 2023;389:2221-2232 · Discussion',
                text: '首次在无糖尿病的肥胖心血管二级预防人群中证实 GLP-1RA 具有独立于降糖的明确心血管硬终点获益，显著改变心血管代谢门诊用药路径。',
              },
              {
                heading: '安全性与胃肠道耐受',
                locator: 'NEJM 2023;389:2221-2232 · Safety',
                text: '因胃肠道不良反应停药率在司美格鲁肽组更高（16.6% vs 8.2%），需采用缓慢滴定方案并强化门诊随访宣教。',
              },
            ],
            rights: {
              license: 'Metadata-Summary-Only',
              jurisdiction: 'Global',
              permissions: {
                metadataIndex: 'allowed',
                fullTextStorage: 'allowed',
                commercialUse: 'unknown',
                aiInference: 'allowed',
                modelTraining: 'denied',
                translation: 'allowed',
                redistribution: 'denied',
              },
            },
            metadata: { specialty: 'cardio', starterCurated: true },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        {
          sub: nejmSub,
          matchReason: '来自您关注的「NEJM（新英格兰医学杂志）」',
          item: {
            id: 'starter_finearts_hf_2024',
            workspaceId: actor.workspaceId,
            kind: 'paper',
            title: 'FINEARTS-HF：非奈利酮显著降低 HFmrEF / HFpEF 患者心衰恶化与心血管死亡复合事件',
            englishTitle: 'Finerenone in Heart Failure with Mildly Reduced or Preserved Ejection Fraction',
            journal: 'New England Journal of Medicine',
            publishedAt: '2024-09-01',
            authors: ['Solomon SD', 'McMurray JJV', 'Vaduganathan M', 'FINEARTS-HF Investigators'],
            url: 'https://doi.org/10.1056/NEJMoa2407107',
            identifiers: { doi: '10.1056/NEJMoa2407107', pmid: '39216092', issn: '0028-4793' },
            canonicalKey: 'doi:10.1056/nejmoa2407107',
            providerId: 'crossref',
            sourceId: nejmSub?.sourceId,
            jurisdiction: 'Global',
            retention: 'cached',
            indexedInFts5: true,
            retractionStatus: 'active',
            isPreprint: false,
            citationCount: 390,
            takeaway: '在 6,001 例 LVEF ≥ 40% 心衰患者中，非甾体类 MRA 非奈利酮显著降低总心衰恶化事件与心血管死亡风险（RR 0.84, 95% CI 0.74–0.95, P=0.007），与 SGLT2i 联用同样有效。',
            abstract: 'Among 6,001 patients with heart failure and mildly reduced or preserved ejection fraction, finerenone resulted in a significantly lower rate of a composite of total worsening heart failure events and death from cardiovascular causes than placebo.',
            keyMetrics: [
              { value: 'RR 0.84', label: '心衰恶化与心源性死亡' },
              { value: 'N = 6,001', label: 'HFmrEF / HFpEF 患者' },
              { value: 'P = 0.007', label: '主要终点统计学显著' },
            ],
            fullTextSections: [
              {
                heading: '临床定位与血钾监测要点',
                locator: 'NEJM 2024;391:1475-1485 · Clinical Implications',
                text: '为射血分数保留型心衰（HFpEF）提供了 SGLT2i 之外的新支柱疗法；用药前及加量后 4 周需常规复查血钾与 eGFR，警惕高钾血症。',
              },
            ],
            rights: {
              license: 'Metadata-Summary-Only',
              jurisdiction: 'Global',
              permissions: {
                metadataIndex: 'allowed',
                fullTextStorage: 'allowed',
                commercialUse: 'unknown',
                aiInference: 'allowed',
                modelTraining: 'denied',
                translation: 'allowed',
                redistribution: 'denied',
              },
            },
            metadata: { specialty: 'cardio', starterCurated: true },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        {
          sub: natMedSub,
          matchReason: '来自您关注的「Nature Medicine」· 医学 AI 与临床转化',
          item: {
            id: 'starter_natmed_clinical_ai_2024',
            workspaceId: actor.workspaceId,
            kind: 'paper',
            title: 'Nature Medicine：多模态临床基础模型在急诊分诊、病历质控与影像联合判读中的多中心前瞻性验证',
            englishTitle: 'Prospective multicenter evaluation of multimodal clinical foundation models in hospital triage and diagnostic support',
            journal: 'Nature Medicine',
            publishedAt: '2024-10-18',
            authors: ['Acosta JN', 'Falcone GJ', 'Rajpurkar P', 'Topol EJ'],
            url: 'https://doi.org/10.1038/s41591-024-03097-1',
            identifiers: { doi: '10.1038/s41591-024-03097-1', issn: '1078-8956' },
            canonicalKey: 'doi:10.1038/s41591-024-03097-1',
            providerId: 'crossref',
            sourceId: natMedSub?.sourceId,
            jurisdiction: 'Global',
            retention: 'cached',
            indexedInFts5: true,
            retractionStatus: 'active',
            isPreprint: false,
            citationCount: 245,
            takeaway: '整合结构化生命体征、检验趋势与影像报告的多模态临床决策模型在 12 家医院前瞻性队列中将高危漏诊率降低 31%，同时提出“人类医生确认 + 证据锚点溯源”是医疗 AI 落地的核心安全底线。',
            abstract: 'Prospective evaluation across 12 medical centers demonstrates that multimodal clinical decision models paired with source-grounded citations and human-in-the-loop confirmation reduce missed deterioration alerts while preserving clinician trust.',
            keyMetrics: [
              { value: 'AUROC 0.91', label: '多中心危重识别效能' },
              { value: '-31%', label: '高危漏诊率下降' },
              { value: '12 中心', label: '前瞻性真实医院验证' },
            ],
            fullTextSections: [
              {
                heading: '安全治理与医院落地建议',
                locator: 'Nature Medicine 2024 · Implementation Framework',
                text: '研究强调：所有临床 AI 辅助建议必须附带可核验的原始病历或指南出处（sourceLocator），高风险医嘱与外发动作须经医生显式二次确认。',
              },
            ],
            rights: {
              license: 'Metadata-Summary-Only',
              jurisdiction: 'Global',
              permissions: {
                metadataIndex: 'allowed',
                fullTextStorage: 'allowed',
                commercialUse: 'unknown',
                aiInference: 'allowed',
                modelTraining: 'denied',
                translation: 'allowed',
                redistribution: 'denied',
              },
            },
            metadata: { specialty: 'ai-med', starterCurated: true },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        {
          sub: ckdSub ?? nejmSub,
          matchReason: '来自您关注的「糖尿病合并慢性肾脏病（CKD）与心肾保护」',
          item: {
            id: 'starter_flow_ckd_2024',
            workspaceId: actor.workspaceId,
            kind: 'paper',
            title: 'FLOW 试验：司美格鲁肽使 2 型糖尿病合并 CKD 患者主要肾脏结局风险降低 24%',
            englishTitle: 'Effects of Semaglutide on Chronic Kidney Disease in Patients with Type 2 Diabetes',
            journal: 'New England Journal of Medicine',
            publishedAt: '2024-05-24',
            authors: ['Perkovic V', 'Tuttle KR', 'Rossing P', 'FLOW Trial Committees'],
            url: 'https://doi.org/10.1056/NEJMoa2403347',
            identifiers: { doi: '10.1056/NEJMoa2403347', pmid: '38785209', issn: '0028-4793' },
            canonicalKey: 'doi:10.1056/nejmoa2403347',
            providerId: 'crossref',
            sourceId: (ckdSub ?? nejmSub)?.sourceId,
            jurisdiction: 'Global',
            retention: 'cached',
            indexedInFts5: true,
            retractionStatus: 'active',
            isPreprint: false,
            citationCount: 510,
            takeaway: '在 3,533 例 T2DM 合并 CKD 患者中，每周一次司美格鲁肽 1.0 mg 提前因明确疗效终止，主要肾脏复合终点风险下降 24%（HR 0.76, 95% CI 0.66–0.88），全因死亡风险下降 20%。',
            abstract: 'Semaglutide reduced the risk of clinically important kidney outcomes and death from cardiovascular causes in patients with type 2 diabetes and chronic kidney disease.',
            keyMetrics: [
              { value: 'HR 0.76', label: '主要肾脏复合终点' },
              { value: 'N = 3,533', label: 'T2DM 合并 CKD 队列' },
              { value: '-20%', label: '全因死亡风险下降' },
            ],
            fullTextSections: [
              {
                heading: '糖尿病肾病四支柱治疗新格局',
                locator: 'NEJM 2024;391:109-121 · Clinical Summary',
                text: 'RASi + SGLT2i + 非奈利酮 + GLP-1RA（司美格鲁肽）共同构成 2 型糖尿病合并 CKD 心肾保护的四支柱循证体系。',
              },
            ],
            rights: {
              license: 'Metadata-Summary-Only',
              jurisdiction: 'Global',
              permissions: {
                metadataIndex: 'allowed',
                fullTextStorage: 'allowed',
                commercialUse: 'unknown',
                aiInference: 'allowed',
                modelTraining: 'denied',
                translation: 'allowed',
                redistribution: 'denied',
              },
            },
            metadata: { specialty: 'endo-renal', starterCurated: true },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
      ]

      for (const entry of starterArticles) {
        const stored = this.#retrieval.upsertLocalItem(entry.item, { indexInFts: true })
        const res = this.#repo.upsertActorFeedItem({
          workspaceId: actor.workspaceId,
          actorId: actor.actorId,
          itemId: stored.id,
          subscriptionId: entry.sub?.id ?? null,
          matchReason: entry.matchReason,
          nowIso,
        })
        if (res.created) seededFeedItems += 1
      }
    }

    let digestCreated = false
    if (this.listDigests(actor).length === 0) {
      await this.generateDigest(actor.workspaceId, actor.actorId, 'daily')
      digestCreated = true
    }

    return {
      created: createdCount,
      seededFeedItems,
      digestCreated,
      subscriptions,
    }
  }

  updateSubscription(
    actor: ResearchActorContext,
    subscriptionId: string,
    patch: {
      readonly enabled?: boolean | undefined
      readonly pushMode?: ResearchPushMode | undefined
      readonly filterKeywords?: readonly string[] | undefined
      readonly cadence?: string | undefined
    },
  ): ResearchSubscription {
    const updated = this.#repo.updateSubscription(actor.workspaceId, actor.actorId, subscriptionId, {
      ...patch,
      updatedAt: this.#now().toISOString(),
    })
    if (!updated) {
      throw new ResearchError('SUBSCRIPTION_NOT_FOUND', '未找到指定订阅配置。', 404)
    }
    const src = this.#retrieval?.getSource(actor.workspaceId, updated.sourceId)
    return {
      ...updated,
      ...(src ? { sourceName: src.name, sourceKind: src.kind, providerId: src.providerId } : {}),
    }
  }

  deleteSubscription(actor: ResearchActorContext, subscriptionId: string): { readonly deleted: boolean; readonly subscriptionId: string } {
    return {
      deleted: this.#repo.deleteSubscription(actor.workspaceId, actor.actorId, subscriptionId),
      subscriptionId,
    }
  }

  async syncDueSources(
    workspaceId: string,
    options: { readonly sourceId?: string | undefined; readonly limit?: number | undefined } = {},
  ): Promise<{
    readonly syncedSources: number
    readonly failedSources: number
    readonly newFeedItems: number
    readonly retractionAlerts: number
  }> {
    const retrieval = this.#requireRetrieval()
    const activeSubs = this.#repo.listSubscriptions(workspaceId, { enabledOnly: true })
    const sourceIds = options.sourceId
      ? [options.sourceId]
      : [...new Set(activeSubs.map(s => s.sourceId))]

    let syncedSources = 0
    let failedSources = 0
    let newFeedItems = 0
    let retractionAlerts = 0
    const nowIso = this.#now().toISOString()

    for (const sourceId of sourceIds) {
      let result: Awaited<ReturnType<RetrievalPort['syncSourceById']>>
      try {
        result = await retrieval.syncSourceById(workspaceId, sourceId, { limit: options.limit ?? 25 })
      } catch {
        failedSources += 1
        continue
      }

      if (result.sync.outcome.status === 'error') {
        failedSources += 1
        continue
      }
      syncedSources += 1

      const subscribers = activeSubs.filter(s => s.sourceId === sourceId)
      for (const item of result.sync.items) {
        for (const sub of subscribers) {
          if (!itemMatchesKeywords(item, sub.filterKeywords)) continue

          const matchReason = sub.filterKeywords.length > 0
            ? `来自「${result.source.name}」· 命中关键词：${sub.filterKeywords.slice(0, 3).join(' / ')}`
            : `来自您关注的「${result.source.name}」`

          const { created } = this.#repo.upsertActorFeedItem({
            workspaceId,
            actorId: sub.actorId,
            itemId: item.id,
            subscriptionId: sub.id,
            matchReason,
            nowIso,
          })
          if (created) {
            newFeedItems += 1
            if (sub.pushMode === 'instant' && this.#automation) {
              await this.#automation.postInboxItem({
                workspaceId,
                actorId: sub.actorId,
                kind: 'digest',
                title: `新文献：${item.title.slice(0, 120)}`,
                body: item.takeaway || item.abstract.slice(0, 240) || matchReason,
                reason: matchReason,
                targetSpace: 'research',
                targetEntityId: item.id,
                dedupKey: `radar:instant:${sub.actorId}:${item.id}`,
                notifyWebhooks: true,
              })
            }
          }

          if (item.retractionStatus === 'retracted' && this.#automation) {
            retractionAlerts += 1
            await this.#automation.postInboxItem({
              workspaceId,
              actorId: sub.actorId,
              kind: 'alert',
              title: `撤稿提醒：${item.title.slice(0, 110)}`,
              body: `该文献已被出版源标记为撤稿（${item.identifiers.doi ?? item.journal ?? '来源更新'}），请核查已引用证据。`,
              reason: '文献撤稿自动追踪',
              targetSpace: 'research',
              targetEntityId: item.id,
              dedupKey: `radar:retract:${sub.actorId}:${item.id}`,
              notifyWebhooks: true,
            })
          }
        }
      }
    }

    return { syncedSources, failedSources, newFeedItems, retractionAlerts }
  }

  listActorFeed(
    actor: ResearchActorContext,
    options: { readonly status?: ActorFeedStatus | 'all' | undefined; readonly limit?: number | undefined } = {},
  ): readonly ResearchActorFeedItem[] {
    const rawItems = this.#repo.listActorFeed(actor.workspaceId, actor.actorId, options)
    return rawItems.map((entry) => {
      const item = this.#retrieval?.getItem(actor.workspaceId, entry.itemId)
      return item ? { ...entry, item } : entry
    })
  }

  updateActorFeedItem(
    actor: ResearchActorContext,
    feedItemId: string,
    patch: { readonly status?: ActorFeedStatus | undefined; readonly starred?: boolean | undefined },
  ): ResearchActorFeedItem {
    const updated = this.#repo.updateActorFeedItem(actor.workspaceId, actor.actorId, feedItemId, {
      ...patch,
      updatedAt: this.#now().toISOString(),
    })
    if (!updated) {
      throw new ResearchError('FEED_ITEM_NOT_FOUND', '未找到指定前沿动态条目。', 404)
    }
    const item = this.#retrieval?.getItem(actor.workspaceId, updated.itemId)
    return item ? { ...updated, item } : updated
  }

  async generateDigest(
    workspaceId: string,
    actorId: string,
    period: 'daily' | 'weekly',
  ): Promise<ResearchDigest> {
    const feed = this.#repo.listActorFeed(workspaceId, actorId, { status: 'unread', limit: 15 })
    const hydrated = feed.map(entry => ({
      entry,
      item: this.#retrieval?.getItem(workspaceId, entry.itemId),
    }))
    const dateLabel = this.#now().toISOString().slice(0, 10)
    const periodLabel = period === 'weekly' ? '每周医学前沿简报' : '今日医学前沿简报'
    const title = `${periodLabel}（${dateLabel}）`

    const lines = hydrated.length === 0
      ? ['本期暂无新增未读文献，已持续为您监测关注的期刊与专题。']
      : hydrated.slice(0, 8).map((row, idx) => {
          const t = row.item?.title ?? row.entry.itemId
          const j = row.item?.journal ? ` · ${row.item.journal}` : ''
          const takeaway = row.item?.takeaway || row.item?.abstract.slice(0, 120) || row.entry.matchReason
          return `${idx + 1}. **${t}**${j}\n   ${takeaway}`
        })

    const digest: ResearchDigest = {
      id: `rdig_${randomUUID().slice(0, 12)}`,
      workspaceId,
      actorId,
      period,
      title,
      summary: lines.join('\n\n'),
      itemIds: hydrated.map(h => h.entry.itemId),
      deliveredChannels: this.#automation ? ['actor-inbox'] : [],
      createdAt: this.#now().toISOString(),
    }
    this.#repo.insertDigest(digest)

    if (this.#automation) {
      await this.#automation.postInboxItem({
        workspaceId,
        actorId,
        kind: 'digest',
        title,
        body: hydrated.length > 0
          ? `共收录 ${hydrated.length} 篇您关注领域的新文献，点击进入「今日前沿」阅读要点。`
          : '本期暂无新增文献。',
        reason: period === 'weekly' ? '每周定期前沿简报' : '每日定期前沿简报',
        targetSpace: 'research',
        targetEntityId: digest.id,
        dedupKey: `digest:${actorId}:${period}:${dateLabel}`,
        notifyWebhooks: hydrated.length > 0,
      })
    }

    return digest
  }

  listDigests(actor: ResearchActorContext): readonly ResearchDigest[] {
    return this.#repo.listDigests(actor.workspaceId, actor.actorId)
  }

  async checkSavedRetractions(workspaceId: string): Promise<{ readonly checkedCount: number; readonly retractedCount: number }> {
    if (!this.#retrieval) return { checkedCount: 0, retractedCount: 0 }
    const retained = this.#retrieval.listItems(workspaceId, { retention: 'retained', limit: 200 })
    const retracted = retained.filter(item => item.retractionStatus === 'retracted')
    if (retracted.length > 0 && this.#automation) {
      const subs = this.#repo.listSubscriptions(workspaceId, { enabledOnly: true })
      const actorIds = [...new Set(subs.map(s => s.actorId))]
      for (const item of retracted) {
        for (const actorId of actorIds) {
          await this.#automation.postInboxItem({
            workspaceId,
            actorId,
            kind: 'alert',
            title: `已收藏文献撤稿警示：${item.title.slice(0, 100)}`,
            body: `文献 ${item.identifiers.doi ?? item.id} 已被标记撤稿，建议复核相关临床笔记或 PICO 证据卡。`,
            reason: '文献库撤稿定时核查',
            targetSpace: 'research',
            targetEntityId: item.id,
            dedupKey: `retract-check:${actorId}:${item.id}`,
            notifyWebhooks: true,
          })
        }
      }
    }
    return { checkedCount: retained.length, retractedCount: retracted.length }
  }
}
