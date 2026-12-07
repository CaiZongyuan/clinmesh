export type ResearchLocale = 'zh-CN' | 'en-US' | 'en'

export interface SpecialtyJournalPreset {
  readonly name: string
  readonly issn: string
  readonly specialty: 'general' | 'cardio' | 'endo-renal' | 'neuro' | 'ai-med'
  readonly tagZh: string
  readonly tagEn: string
}

export const SPECIALTY_JOURNAL_PRESETS: readonly SpecialtyJournalPreset[] = [
  { name: 'NEJM', issn: '0028-4793', specialty: 'general', tagZh: '综合临床顶刊', tagEn: 'General Medicine' },
  { name: 'The Lancet', issn: '0140-6736', specialty: 'general', tagZh: '综合临床顶刊', tagEn: 'General Medicine' },
  { name: 'Nature Medicine', issn: '1078-8956', specialty: 'ai-med', tagZh: '转化与医学 AI', tagEn: 'Translational & AI' },
  { name: 'JAMA', issn: '0098-7484', specialty: 'general', tagZh: '综合临床顶刊', tagEn: 'General Medicine' },
  { name: 'Circulation', issn: '0009-7322', specialty: 'cardio', tagZh: '心血管权威', tagEn: 'Cardiology' },
  { name: 'Diabetes Care', issn: '0149-5992', specialty: 'endo-renal', tagZh: '内分泌与糖尿病', tagEn: 'Endocrinology' },
  { name: 'Kidney International', issn: '0085-2538', specialty: 'endo-renal', tagZh: '肾脏病权威', tagEn: 'Nephrology' },
  { name: 'Stroke', issn: '0039-2499', specialty: 'neuro', tagZh: '脑卒中与神内', tagEn: 'Neurology' },
]

export function formatSourceKindLabel(kind: string | undefined, zh: boolean): string {
  if (!kind) return zh ? '学术文献' : 'Literature'
  const mapZh: Record<string, string> = {
    'journal': '期刊追踪',
    'rss': '学会 / 期刊订阅',
    'topic-query': '临床专题雷达',
    'clinical-feed': '药品与临床动态',
    'pubmed': 'PubMed',
    'europe-pmc': 'Europe PMC',
    'openalex': 'OpenAlex',
    'crossref': 'Crossref',
    'clinicaltrials': 'ClinicalTrials',
    'preprints': '预印本',
    'local-guidelines': '本院离线指南',
    'local-library': '个人文献库',
    'openfda': 'FDA 药物安全',
    'dailymed': '药品说明书',
    'medlineplus': '临床科普',
  }
  const mapEn: Record<string, string> = {
    'journal': 'Journal',
    'rss': 'Feed',
    'topic-query': 'Topic Radar',
    'clinical-feed': 'Clinical Feed',
    'local-guidelines': 'Local Guidelines',
    'local-library': 'Library',
  }
  return zh ? (mapZh[kind] ?? kind) : (mapEn[kind] ?? kind)
}

export function formatJurisdictionLabel(jurisdiction: string | undefined, zh: boolean): string {
  if (!jurisdiction) return ''
  const mapZh: Record<string, string> = {
    'CN': '中国指南 / 规范',
    'US-FDA': '美国 FDA',
    'US-NIH': '美国 NIH',
    'EU': '欧洲规范',
    'Global': '国际循证',
    'INTL': '国际循证',
  }
  return zh ? (mapZh[jurisdiction] ?? jurisdiction) : jurisdiction
}

export function formatStudyDesignLabel(design: string, zh: boolean): string {
  const mapZh: Record<string, string> = {
    'cross-sectional-survey': '横断面复杂抽样调查',
    'retrospective-cohort': '回顾性队列研究',
    'prospective-cohort': '前瞻性队列研究',
    'case-control': '病例对照研究',
    'rct': '随机对照试验（RCT）',
    'systematic-review': '系统综述 / Meta 分析',
    'clinical-guideline': '临床实践指南',
    'prediction-model': '临床预测模型研究',
    'observational': '观察性临床研究',
  }
  const mapEn: Record<string, string> = {
    'cross-sectional-survey': 'Cross-Sectional Survey',
    'retrospective-cohort': 'Retrospective Cohort',
    'prospective-cohort': 'Prospective Cohort',
    'case-control': 'Case-Control',
    'rct': 'RCT',
    'systematic-review': 'Systematic Review',
    'clinical-guideline': 'Clinical Guideline',
    'prediction-model': 'Prediction Model',
    'observational': 'Observational Study',
  }
  return zh ? (mapZh[design] ?? design) : (mapEn[design] ?? design)
}

export function formatProjectStatusLabel(status: string, zh: boolean): string {
  const mapZh: Record<string, string> = {
    'draft': '方案起草中',
    'feasible': '可行性已通过',
    'verified': '质控已通过',
    'bundled': '已归档报告包',
    'failed-verification': '质控待修订',
    'running': '分析运行中',
    'completed': '已完成',
    'failed': '执行异常',
    'pending': '待运行',
  }
  const mapEn: Record<string, string> = {
    'draft': 'Draft',
    'feasible': 'Feasible',
    'verified': 'Verified',
    'bundled': 'Report Packaged',
    'failed-verification': 'Needs Revision',
  }
  return zh ? (mapZh[status] ?? status) : (mapEn[status] ?? status)
}

export function formatVerdictLabel(verdict: string, zh: boolean): string {
  const mapZh: Record<string, string> = {
    'pass': '方法学复核通过',
    'pass-with-limitations': '通过（附临床局限性说明）',
    'needs-revision': '建议修订后复跑',
    'fail': '未通过方法学核查',
  }
  const mapEn: Record<string, string> = {
    'pass': 'Methodology Passed',
    'pass-with-limitations': 'Passed with Limitations',
    'needs-revision': 'Revision Recommended',
    'fail': 'Failed Review',
  }
  return zh ? (mapZh[verdict] ?? verdict) : (mapEn[verdict] ?? verdict)
}

export function slugifyNoteTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 48)
  if (ascii.length >= 3) return ascii
  // Deterministic short hash for pure Chinese titles so doctors never hand-type URL slugs
  let hash = 2166136261
  for (let i = 0; i < title.length; i += 1) {
    hash ^= title.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `clinical-note-${(hash >>> 0).toString(36)}`
}
