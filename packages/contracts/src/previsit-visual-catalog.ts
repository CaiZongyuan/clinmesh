export type PrevisitAtlasView = 'front' | 'back' | 'abdomen'

export interface PrevisitBodyPartMeta {
  readonly id: string
  readonly shortLabel: string
  readonly label: string
  readonly subLabel?: string
  readonly view: PrevisitAtlasView
}

export interface PrevisitOptionCard {
  readonly id: string
  readonly title: string
  readonly desc: string
  readonly redFlag?: boolean | undefined
  readonly redFlagLabel?: string | undefined
  readonly familyHistory?: boolean | undefined
}

export interface PrevisitFollowUpGroup {
  readonly id: string
  readonly title: string
  readonly denyLabel: string
  readonly deniedSummary: string
  readonly options: readonly PrevisitOptionCard[]
}

export type PrevisitSeverityTier = 'none' | 'mild' | 'moderate' | 'severe' | 'extreme'

export interface PrevisitSeverityLevel {
  readonly tier: PrevisitSeverityTier
  readonly max: number
  readonly label: string
  readonly desc: string
}

export type PrevisitDepartmentProfileId =
  | 'cardiology'
  | 'gastroenterology'
  | 'endocrinology'
  | 'general'

export interface PrevisitDepartmentBlueprint {
  readonly profileId: PrevisitDepartmentProfileId
  readonly defaultMapView: PrevisitAtlasView
  readonly complaints: readonly PrevisitOptionCard[]
  readonly qualities: readonly PrevisitOptionCard[]
  readonly interjectPlaceholder: string
}

// ── Shared Anatomical Part Vocabulary (SVG Geometry Lives Privately in patient-h5) ──

export const PREVISIT_FRONT_BODY_PARTS: readonly PrevisitBodyPartMeta[] = [
  { id: 'head', shortLabel: '头面部', label: '头面部', view: 'front' },
  { id: 'neck', shortLabel: '颈部 / 咽喉', label: '颈部 / 咽喉', view: 'front' },
  { id: 'chest_right', shortLabel: '右侧胸部', label: '右侧胸部', view: 'front' },
  { id: 'chest_center', shortLabel: '胸骨后', label: '胸骨后 / 心前区', view: 'front' },
  { id: 'chest_left', shortLabel: '左侧心前区', label: '左侧心前区', view: 'front' },
  { id: 'upper_abd', shortLabel: '上腹部', label: '上腹部（胃/肝胆）', view: 'front' },
  { id: 'right_arm', shortLabel: '右臂 / 右手', label: '右肩 / 右臂 / 右手', view: 'front' },
  { id: 'left_arm', shortLabel: '左臂 / 左手', label: '左肩 / 左臂 / 左手', view: 'front' },
  { id: 'lower_abd', shortLabel: '下腹部', label: '下腹部 / 盆腔', view: 'front' },
  { id: 'legs', shortLabel: '双下肢 / 踝', label: '双下肢 / 脚踝', view: 'front' },
] as const

export const PREVISIT_BACK_BODY_PARTS: readonly PrevisitBodyPartMeta[] = [
  { id: 'occiput', shortLabel: '后脑 / 后颈', label: '后脑 / 后颈', view: 'back' },
  { id: 'left_shoulder_back', shortLabel: '左肩背部', label: '左肩背部', view: 'back' },
  { id: 'mid_back', shortLabel: '后背正中', label: '肩胛间 / 后背正中', view: 'back' },
  { id: 'right_shoulder_back', shortLabel: '右肩背部', label: '右肩背部', view: 'back' },
  { id: 'lumbar', shortLabel: '双侧腰背', label: '双侧腰背部', view: 'back' },
  { id: 'posterior_legs', shortLabel: '臀 / 腿后侧', label: '臀部 / 下肢后侧', view: 'back' },
] as const

export const PREVISIT_ABDOMEN_9_BODY_PARTS: readonly PrevisitBodyPartMeta[] = [
  { id: 'ruq', shortLabel: '右上腹', label: '右上腹', subLabel: '肝胆区', view: 'abdomen' },
  { id: 'epigastric', shortLabel: '上腹正中', label: '上腹正中', subLabel: '心窝 / 胃', view: 'abdomen' },
  { id: 'luq', shortLabel: '左上腹', label: '左上腹', subLabel: '胃脾区', view: 'abdomen' },
  { id: 'right_flank', shortLabel: '右侧腹', label: '右侧腹', subLabel: '右腰腹', view: 'abdomen' },
  { id: 'umbilical', shortLabel: '肚脐周围', label: '肚脐周围', subLabel: '脐周', view: 'abdomen' },
  { id: 'left_flank', shortLabel: '左侧腹', label: '左侧腹', subLabel: '左腰腹', view: 'abdomen' },
  { id: 'rlq', shortLabel: '右下腹', label: '右下腹', subLabel: '阑尾区', view: 'abdomen' },
  { id: 'suprapubic', shortLabel: '下腹正中', label: '下腹正中', subLabel: '小腹', view: 'abdomen' },
  { id: 'llq', shortLabel: '左下腹', label: '左下腹', subLabel: '左下结肠', view: 'abdomen' },
] as const

const BODY_PART_LABEL_MAP = new Map<string, string>([
  ...PREVISIT_FRONT_BODY_PARTS.map(part => [part.id, part.label] as const),
  ...PREVISIT_BACK_BODY_PARTS.map(part => [part.id, part.label] as const),
  ...PREVISIT_ABDOMEN_9_BODY_PARTS.map(part => [part.id, part.label] as const),
])

export function resolvePrevisitBodyPartLabels(ids: readonly string[]): string[] {
  return ids.map(id => BODY_PART_LABEL_MAP.get(id) ?? id)
}

// ── Shared Negation-Aware Free-Text Red-Flag Screening ───────────────────────

const RED_FLAG_KEYWORDS: ReadonlyArray<readonly [keyword: string, label: string]> = [
  ['胸痛', '胸痛'],
  ['胸闷', '胸闷'],
  ['呼吸困难', '呼吸困难'],
  ['喘憋', '呼吸困难'],
  ['晕厥', '晕厥'],
  ['昏迷', '意识障碍'],
  ['意识障碍', '意识障碍'],
  ['意识模糊', '意识障碍'],
  ['呕血', '呕血'],
  ['黑便', '黑便'],
  ['咯血', '咯血'],
  ['抽搐', '抽搐'],
  ['大出血', '大出血'],
  ['吞咽困难', '吞咽困难'],
]

const CLAUSE_SPLIT_PATTERN = /[，。！？；,.!?;:\n\r]+/u
const NEGATION_AND_RESET_CUE_PATTERN =
  /(不伴(?:有)?|无明显|未出现|未见|未诉|没有|并无|并非|否认|未|无|没|非|\bno\b|\bwithout\b|\bdenies\b|\bdeny\b)|(但是|但|不过|却|伴有|合并|出现|仍有|伴|有|\bbut\b|\bwith\b)/giu

function isNegatedClausePrefix(prefix: string): boolean {
  let negated = false
  for (const match of prefix.matchAll(NEGATION_AND_RESET_CUE_PATTERN)) {
    if (match[1] !== undefined) {
      negated = true
    } else if (match[2] !== undefined) {
      negated = false
    }
  }
  return negated
}

function hasAffirmedKeyword(clauses: readonly string[], keyword: string): boolean {
  for (const clause of clauses) {
    let searchFrom = 0
    while (searchFrom < clause.length) {
      const index = clause.indexOf(keyword, searchFrom)
      if (index === -1) break
      const prefix = clause.slice(0, index)
      if (!isNegatedClausePrefix(prefix)) {
        return true
      }
      searchFrom = index + keyword.length
    }
  }
  return false
}

export function screenPrevisitFreeTextRedFlags(text: string): string[] {
  const clauses = text
    .split(CLAUSE_SPLIT_PATTERN)
    .map(clause => clause.trim())
    .filter(clause => clause.length > 0)
  const found = new Set<string>()
  for (const [keyword, label] of RED_FLAG_KEYWORDS) {
    if (hasAffirmedKeyword(clauses, keyword)) {
      found.add(label)
    }
  }
  return [...found]
}

// ── Shared Option Banks ──────────────────────────────────────────────────────

export const PREVISIT_SEVERITY_LEVELS: readonly PrevisitSeverityLevel[] = [
  { tier: 'none', max: 0, label: '0 分 · 无痛 / 指标复查', desc: '没有明显疼痛，主要咨询或复查指标' },
  { tier: 'mild', max: 3, label: '轻度不适', desc: '轻微隐痛或发闷，基本不影响吃饭睡眠' },
  { tier: 'moderate', max: 6, label: '中度不适', desc: '明显不舒服，活动、工作或入睡受影响' },
  { tier: 'severe', max: 8, label: '重度疼痛', desc: '痛得坐立不安或夜里痛醒，需尽快评估' },
  { tier: 'extreme', max: 10, label: '极剧烈疼痛', desc: '难以忍受、伴出汗或虚弱，请立即急诊' },
] as const

export function resolvePrevisitSeverityLevel(score: number): PrevisitSeverityLevel {
  return PREVISIT_SEVERITY_LEVELS.find(item => score <= item.max)
    ?? PREVISIT_SEVERITY_LEVELS[PREVISIT_SEVERITY_LEVELS.length - 1]!
}

export const PREVISIT_DURATIONS: readonly string[] = [
  '刚出现（几小时内）',
  '半天 ~ 1 天',
  '2 ~ 3 天',
  '1 周以上',
  '反复发作多年',
] as const

export const PREVISIT_TIMINGS: readonly string[] = [
  '活动/走路后加重',
  '吃油腻/饭后加重',
  '空腹时更明显',
  '夜间/平躺加重',
  '无明显规律',
] as const

export const PREVISIT_ALLERGIES: readonly string[] = [
  '青霉素类',
  '头孢类',
  '磺胺类',
  '阿司匹林/止痛药',
  '碘造影剂',
  '其他药物/食物',
] as const

export const PREVISIT_CHRONIC_CONDITIONS: readonly string[] = [
  '高血压',
  '高血脂',
  '糖尿病',
  '冠心病',
  '胃炎/胃溃疡',
  '哮喘/慢阻肺',
] as const

export const PREVISIT_PRE_MEDICATIONS: readonly string[] = [
  '未自行服药',
  '吃过止痛/胃药',
  '已按时服降压/降脂药',
  '吃过退烧/感冒药',
] as const

export const PREVISIT_REVISIT_CHANGES: readonly string[] = [
  '总体平稳，无明显不适',
  '较上次略有好转',
  '偶有轻微波动',
  '比上次明显加重',
] as const

export const PREVISIT_REVISIT_ADHERENCE: readonly string[] = [
  '每天按时规律服药',
  '偶尔漏服 1 ~ 2 次',
  '已自行减量或停药',
  '近期未服药',
] as const

export const PREVISIT_REVISIT_NEEDS: readonly string[] = [
  '继续开原处方药',
  '看化验 / 检查结果',
  '调整药物或剂量',
  '咨询新出现的不适',
] as const

export const PREVISIT_REVISIT_RED_FLAGS: readonly PrevisitOptionCard[] = [
  {
    id: 'revisit_chest',
    title: '新发胸痛、胸闷或明显气短',
    desc: '比平时明显加重或休息不缓解',
    redFlag: true,
    redFlagLabel: '复诊新发胸痛/气短',
  },
  {
    id: 'revisit_syncope',
    title: '新发晕厥、黑便、呕血或剧烈头痛',
    desc: '属于急危警示信号，需立即现场评估',
    redFlag: true,
    redFlagLabel: '复诊急危警示症状',
  },
] as const

// ── Department Blueprints (Globally Unique Option IDs, Zero Cross-Dept Collisions) ──

const DEPARTMENT_BLUEPRINTS: Readonly<Record<PrevisitDepartmentProfileId, PrevisitDepartmentBlueprint>> = {
  cardiology: {
    profileId: 'cardiology',
    defaultMapView: 'front',
    complaints: [
      { id: 'chest_pain', title: '胸痛 / 胸口发紧', desc: '闷痛、压迫感或活动后加重' },
      { id: 'palpitation', title: '心慌 / 心跳乱', desc: '跳得快、漏跳或咚咚响' },
      { id: 'dyspnea', title: '气短 / 喘不上气', desc: '爬楼喘憋或平躺胸闷' },
      { id: 'dizziness', title: '头晕 / 眼前发黑', desc: '起身发黑、差点晕倒' },
      { id: 'bp_lipid', title: '血压 / 血脂偏高', desc: '体检异常或外院指标高' },
      { id: 'edema', title: '双腿浮肿 / 乏力', desc: '脚踝按下去有坑、没劲' },
    ],
    qualities: [
      { id: 'squeezing', title: '压榨 / 发紧', desc: '像胸口压了块大石头' },
      { id: 'dull', title: '闷痛 / 隐痛', desc: '说不清界限的发闷不适' },
      { id: 'stabbing', title: '针扎样刺痛', desc: '一跳一跳、几秒就过去' },
      { id: 'burning', title: '烧灼痛', desc: '火辣辣的，像反酸烧心' },
      { id: 'unsure', title: '说不清', desc: '进诊室再当面形容' },
    ],
    interjectPlaceholder: '例如：什么是压榨感？我昨晚爬楼梯还出了冷汗',
  },
  gastroenterology: {
    profileId: 'gastroenterology',
    defaultMapView: 'abdomen',
    complaints: [
      { id: 'abd_pain', title: '肚子痛', desc: '胃痛、右下腹或全腹隐痛' },
      { id: 'reflux', title: '反酸 / 烧心', desc: '胸口火辣辣、往上反酸水' },
      { id: 'nausea', title: '恶心 / 呕吐', desc: '吃不下、反胃想吐' },
      { id: 'diarrhea', title: '拉肚子 / 腹胀', desc: '大便稀、次数多或胀气' },
      { id: 'melena', title: '黑便 / 呕血', desc: '大便发黑像柏油或吐血', redFlag: true, redFlagLabel: '黑便/呕血' },
      { id: 'constipation', title: '便秘 / 排便变化', desc: '排便费力或近期有变化' },
    ],
    qualities: [
      { id: 'distending', title: '胀痛', desc: '像肚子里灌了气一样发胀' },
      { id: 'colicky', title: '绞痛', desc: '一阵阵拧着痛、痛完缓一会' },
      { id: 'gi_burning', title: '烧灼痛', desc: '火辣辣的，空腹或饭后明显' },
      { id: 'gi_dull', title: '隐隐作痛', desc: '不太剧烈但一直不舒服' },
      { id: 'unsure', title: '说不清', desc: '进诊室当面形容给医生' },
    ],
    interjectPlaceholder: '例如：什么是绞痛？我昨晚还发烧了',
  },
  endocrinology: {
    profileId: 'endocrinology',
    defaultMapView: 'front',
    complaints: [
      { id: 'polydipsia', title: '口干多饮 / 尿多', desc: '总想喝水、夜尿次数明显增多' },
      { id: 'glucose_high', title: '血糖偏高 / 波动大', desc: '空腹或餐后血糖控制不理想' },
      { id: 'thyroid_symp', title: '手抖 / 心慌 / 怕热', desc: '容易出汗、心烦或颈部发紧' },
      { id: 'weight_fatigue', title: '乏力 / 体重明显变化', desc: '近期明显变瘦、变胖或没劲' },
      { id: 'numbness', title: '手脚麻木 / 刺痛', desc: '像戴手套袜套发麻或蚂蚁爬' },
      { id: 'endo_check', title: '体检甲状腺 / 代谢异常', desc: '结节、尿酸或激素指标偏高' },
    ],
    qualities: [
      { id: 'numb_tingle', title: '麻木 / 针刺感', desc: '指尖或脚底发麻发木' },
      { id: 'endo_dull', title: '隐痛 / 发沉', desc: '持续乏力或局部酸胀' },
      { id: 'endo_tight', title: '发紧 / 憋闷', desc: '颈部发紧或活动发慌' },
      { id: 'endo_burning', title: '烧灼 / 发烫', desc: '手足灼热或烘热出汗' },
      { id: 'unsure', title: '说不清', desc: '进诊室再当面形容' },
    ],
    interjectPlaceholder: '例如：什么是低血糖？我今早空腹还头晕出汗',
  },
  general: {
    profileId: 'general',
    defaultMapView: 'front',
    complaints: [
      { id: 'fever_cough', title: '发热 / 咳嗽 / 咽痛', desc: '感冒发烧、嗓子痛或咳痰' },
      { id: 'gen_chest_pain', title: '胸痛 / 胸闷 / 心慌', desc: '胸口发紧、气短或心跳快' },
      { id: 'gen_abd_pain', title: '腹痛 / 恶心 / 腹泻', desc: '胃痛、肚子痛、反胃或拉肚子' },
      { id: 'headache_dizzy', title: '头晕 / 头痛', desc: '天旋地转、发沉或一跳一跳痛' },
      { id: 'msk_pain', title: '腰背 / 关节酸痛', desc: '颈肩腰腿痛或活动受限' },
      { id: 'general_check', title: '体检异常 / 开药复查', desc: '带报告咨询或慢病常规随诊' },
    ],
    qualities: [
      { id: 'gen_dull', title: '闷痛 / 隐痛', desc: '说不清界限的发闷或隐隐作痛' },
      { id: 'gen_distending', title: '胀痛 / 酸胀', desc: '像灌了气或肌肉发酸发沉' },
      { id: 'gen_colicky', title: '绞痛 / 阵痛', desc: '一阵阵拧着痛，痛完缓一会' },
      { id: 'gen_stabbing', title: '针扎样刺痛', desc: '突然一刺、几秒过去' },
      { id: 'unsure', title: '说不清', desc: '进诊室再当面形容' },
    ],
    interjectPlaceholder: '例如：什么是放射痛？我昨晚还发烧了',
  },
}

export function resolvePrevisitDepartmentBlueprint(
  departmentId: string,
  departmentNameZh: string,
): PrevisitDepartmentBlueprint {
  const combined = `${departmentId} ${departmentNameZh}`.toLowerCase()
  if (combined.includes('cardio') || combined.includes('心内') || combined.includes('心血管')) {
    return DEPARTMENT_BLUEPRINTS.cardiology
  }
  if (combined.includes('gastro') || combined.includes('digest') || combined.includes('消化')) {
    return DEPARTMENT_BLUEPRINTS.gastroenterology
  }
  if (combined.includes('endocrin') || combined.includes('内分泌') || combined.includes('糖尿')) {
    return DEPARTMENT_BLUEPRINTS.endocrinology
  }
  return DEPARTMENT_BLUEPRINTS.general
}

// ── Dynamic Follow-Up Groups (Driven by Department + Anatomical Site) ────────

const CARDIO_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'cardio_trigger',
    title: '胸痛 / 胸闷关键诱因与缓解方式（可多选）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '劳累诱发、向左肩臂放射及静息持续剧痛',
    options: [
      { id: 'exertion', title: '快走、上坡或劳累时诱发', desc: '停下休息 3 ~ 5 分钟可缓解' },
      {
        id: 'radiate_arm',
        title: '向左肩、左臂或下巴放射',
        desc: '牵扯痛，心源性高危线索',
        redFlag: true,
        redFlagLabel: '胸痛向左肩臂或下颌放射',
      },
      {
        id: 'rest_15min',
        title: '静息时持续胸痛超过 15 分钟不缓解',
        desc: '急性冠脉综合征高危红旗',
        redFlag: true,
        redFlagLabel: '静息持续胸痛超过 15 分钟不缓解',
      },
    ],
  },
  {
    id: 'cardio_assoc',
    title: '急危伴随症状排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '大汗淋漓、晕厥及呼吸困难',
    options: [
      {
        id: 'sweat',
        title: '伴大汗淋漓、恶心或濒死感',
        desc: '需立即心电图优先评估',
        redFlag: true,
        redFlagLabel: '伴大汗淋漓/恶心或濒死感',
      },
      {
        id: 'syncope_dyspnea',
        title: '伴晕厥、意识模糊或呼吸困难',
        desc: '高危生命体征警示',
        redFlag: true,
        redFlagLabel: '伴晕厥/意识模糊或呼吸困难',
      },
      {
        id: 'fam_cad',
        title: '父母或亲属年轻时得过心梗 / 高血脂',
        desc: '早发心血管家族史线索',
        familyHistory: true,
      },
    ],
  },
]

const GI_RUQ_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gi_ruq_trigger',
    title: '右上腹痛常见诱因与放射（可多选）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '油腻饮食诱发及右肩背放射痛',
    options: [
      { id: 'fatty_food', title: '吃油腻食物 / 大餐后加重', desc: '胆囊炎、胆结石常见诱因' },
      { id: 'radiate_back', title: '向右肩部或后背放射', desc: '胆道牵涉痛线索' },
      { id: 'nausea_vomit', title: '伴明显恶心、呕吐', desc: '消化道梗阻或急性炎症' },
    ],
  },
  {
    id: 'gi_ruq_redflag',
    title: '肝胆高危警示排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '发热寒战、眼黄及呕血黑便',
    options: [
      {
        id: 'fever_jaundice',
        title: '伴发烧、怕冷打寒战或眼白/皮肤发黄',
        desc: '急性胆管炎高危红旗',
        redFlag: true,
        redFlagLabel: '右上腹痛伴发热寒战或黄疸',
      },
      {
        id: 'gi_bleed',
        title: '伴呕血、咖啡样呕吐物或柏油样黑便',
        desc: '消化道出血高危红旗',
        redFlag: true,
        redFlagLabel: '呕血或黑便',
      },
    ],
  },
]

const GI_RLQ_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gi_rlq_main',
    title: '右下腹痛重点鉴别（阑尾炎排查）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '转移性右下腹痛、走路震痛及高热',
    options: [
      { id: 'migratory', title: '先肚脐周围痛，后来转移到右下腹', desc: '典型转移性右下腹痛' },
      {
        id: 'rebound',
        title: '走路颠簸、咳嗽或一松手更痛',
        desc: '腹膜刺激征线索',
        redFlag: true,
        redFlagLabel: '右下腹痛伴走路震痛/反跳痛',
      },
      {
        id: 'rlq_severe',
        title: '持续剧痛伴高热、呕吐或全腹发硬',
        desc: '急腹症高危红旗',
        redFlag: true,
        redFlagLabel: '持续剧烈腹痛伴高热/板状腹',
      },
    ],
  },
]

const GI_GENERAL_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gi_general_meal',
    title: '进食规律与急危伴随排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '空腹/餐后规律痛及呕血黑便',
    options: [
      { id: 'meal_rel', title: '空腹痛、夜间痛或吃完饭就痛', desc: '胃/十二指肠溃疡常见规律' },
      { id: 'acid_reflux', title: '伴明显反酸、烧心或吞咽发噎', desc: '食管与上消化道线索' },
      {
        id: 'gi_bleed',
        title: '伴呕血、柏油样黑便或晕厥乏力',
        desc: '消化道出血高危红旗',
        redFlag: true,
        redFlagLabel: '呕血或黑便',
      },
    ],
  },
]

const ENDO_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'endo_pattern',
    title: '血糖与代谢关键线索（可多选）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '明显三多一少、视物模糊及手足麻木',
    options: [
      { id: 'endo_poly', title: '近期口干多饮、多尿或体重明显下降', desc: '血糖显著升高线索' },
      { id: 'endo_vision', title: '伴视物模糊或伤口久不愈合', desc: '微血管并发症排查线索' },
      { id: 'fam_endo', title: '父母或亲属有糖尿病 / 甲状腺病史', desc: '内分泌家族史线索', familyHistory: true },
    ],
  },
  {
    id: 'endo_redflag',
    title: '急危代谢风险排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '酮症酸中毒与严重低血糖表现',
    options: [
      {
        id: 'endo_dka',
        title: '血糖极高伴恶心呕吐、呼吸深快或嗜睡',
        desc: '疑似糖尿病酮症酸中毒高危红旗',
        redFlag: true,
        redFlagLabel: '高血糖伴呕吐/呼吸深快或嗜睡',
      },
      {
        id: 'endo_hypo',
        title: '突发心慌大汗、手抖或意识模糊',
        desc: '疑似严重低血糖红旗，请立即测血糖并告知分诊台',
        redFlag: true,
        redFlagLabel: '突发心慌大汗/意识模糊（疑似低血糖）',
      },
    ],
  },
]

const GENERAL_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gen_assoc',
    title: '关键伴随症状与高危排查（可多选）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '持续高热、胸痛呼吸困难及意识异常',
    options: [
      { id: 'gen_fever', title: '伴发烧、畏寒或明显乏力', desc: '感染或炎症排查线索' },
      {
        id: 'gen_chest_dyspnea',
        title: '伴剧烈胸痛、呼吸困难或嘴唇发紫',
        desc: '心肺急危红旗',
        redFlag: true,
        redFlagLabel: '胸痛或呼吸困难',
      },
      {
        id: 'gen_neuro_bleed',
        title: '伴晕厥、意识模糊、抽搐或呕血黑便',
        desc: '急危生命体征警示',
        redFlag: true,
        redFlagLabel: '晕厥/意识异常或急性出血',
      },
    ],
  },
]

const ALL_FOLLOW_UP_GROUPS: readonly PrevisitFollowUpGroup[] = [
  ...CARDIO_FOLLOW_UPS,
  ...GI_RUQ_FOLLOW_UPS,
  ...GI_RLQ_FOLLOW_UPS,
  ...GI_GENERAL_FOLLOW_UPS,
  ...ENDO_FOLLOW_UPS,
  ...GENERAL_FOLLOW_UPS,
]

const ALL_COMPLAINT_MAP = new Map<string, PrevisitOptionCard>(
  Object.values(DEPARTMENT_BLUEPRINTS).flatMap(bp => bp.complaints.map(item => [item.id, item] as const)),
)

const ALL_QUALITY_MAP = new Map<string, PrevisitOptionCard>(
  Object.values(DEPARTMENT_BLUEPRINTS).flatMap(bp => bp.qualities.map(item => [item.id, item] as const)),
)

const ALL_FOLLOW_UP_OPTION_MAP = new Map<string, PrevisitOptionCard>([
  ...ALL_FOLLOW_UP_GROUPS.flatMap(group => group.options.map(opt => [opt.id, opt] as const)),
  ...PREVISIT_REVISIT_RED_FLAGS.map(opt => [opt.id, opt] as const),
])

const ALL_FOLLOW_UP_GROUP_MAP = new Map<string, PrevisitFollowUpGroup>(
  ALL_FOLLOW_UP_GROUPS.map(group => [group.id, group] as const),
)

export function resolvePrevisitFollowUpGroups(
  blueprint: PrevisitDepartmentBlueprint,
  selectedComplaints: readonly string[],
  selectedBodyParts: readonly string[],
): readonly PrevisitFollowUpGroup[] {
  const parts = new Set(selectedBodyParts)
  const complaints = new Set(selectedComplaints)

  if (blueprint.profileId === 'gastroenterology') {
    if (parts.has('ruq')) return GI_RUQ_FOLLOW_UPS
    if (parts.has('rlq')) return GI_RLQ_FOLLOW_UPS
    return GI_GENERAL_FOLLOW_UPS
  }
  if (blueprint.profileId === 'cardiology') {
    return CARDIO_FOLLOW_UPS
  }
  if (blueprint.profileId === 'endocrinology') {
    return ENDO_FOLLOW_UPS
  }
  if (
    parts.has('chest_center')
    || parts.has('chest_left')
    || complaints.has('chest_pain')
    || complaints.has('gen_chest_pain')
  ) {
    return CARDIO_FOLLOW_UPS
  }
  if (parts.has('ruq')) return GI_RUQ_FOLLOW_UPS
  if (parts.has('rlq')) return GI_RLQ_FOLLOW_UPS
  if (
    parts.has('upper_abd')
    || parts.has('epigastric')
    || parts.has('lower_abd')
    || complaints.has('abd_pain')
    || complaints.has('gen_abd_pain')
  ) {
    return GI_GENERAL_FOLLOW_UPS
  }
  return GENERAL_FOLLOW_UPS
}

export function findPrevisitComplaintOption(id: string): PrevisitOptionCard | undefined {
  return ALL_COMPLAINT_MAP.get(id)
}

export function findPrevisitQualityOption(id: string): PrevisitOptionCard | undefined {
  return ALL_QUALITY_MAP.get(id)
}

export function findPrevisitFollowUpOption(id: string): PrevisitOptionCard | undefined {
  return ALL_FOLLOW_UP_OPTION_MAP.get(id)
}

export function findPrevisitFollowUpGroup(id: string): PrevisitFollowUpGroup | undefined {
  return ALL_FOLLOW_UP_GROUP_MAP.get(id)
}

export function resolvePrevisitComplaintLabels(
  ids: readonly string[],
  blueprint?: PrevisitDepartmentBlueprint,
): string[] {
  const localMap = blueprint === undefined
    ? undefined
    : new Map(blueprint.complaints.map(item => [item.id, item.title] as const))
  return ids.map(id => localMap?.get(id) ?? ALL_COMPLAINT_MAP.get(id)?.title ?? id)
}

export function resolvePrevisitQualityLabels(
  ids: readonly string[],
  blueprint?: PrevisitDepartmentBlueprint,
): string[] {
  const localMap = blueprint === undefined
    ? undefined
    : new Map(blueprint.qualities.map(item => [item.id, item.title] as const))
  return ids.map(id => localMap?.get(id) ?? ALL_QUALITY_MAP.get(id)?.title ?? id)
}

export function resolvePrevisitFollowUpLabels(ids: readonly string[]): string[] {
  return ids.map(id => ALL_FOLLOW_UP_OPTION_MAP.get(id)?.title ?? id)
}

// ── Plain-Language Term Helper for Step 4 Nonlinear Interjections ────────────

const TERM_EXPLANATIONS: ReadonlyArray<readonly [keyword: string, explanation: string]> = [
  ['绞痛', '「绞痛」是指像拧毛巾一样一阵阵加剧、过几分钟又稍微缓解的痛。'],
  ['压榨', '「压榨感」是指胸口像被攥紧或压着大石头一样的发闷紧缩感。'],
  ['放射痛', '「放射痛」是指原发部位疼痛时，牵扯着肩膀、后背、左臂或下巴一起发痛。'],
  ['反酸', '「反酸 / 烧心」是指胃酸往上反到喉咙发酸，或胸口正中火辣辣的灼烧感。'],
  ['黑便', '「柏油样黑便」是指大便发黑发亮、黏稠像沥青一样（排除吃动物血或铁剂）。'],
  ['心悸', '「心悸 / 心慌」是指能明显感觉到心跳很快、很重、乱跳或像漏跳了一拍。'],
  ['里急后重', '「里急后重」是指总觉得急着要上厕所，但蹲下又解不出多少或总觉得没拉干净。'],
  ['低血糖', '「低血糖」常见表现为突然心慌、手抖、出冷汗、饥饿感明显，严重时会头晕发黑。'],
]

const PURE_TERM_QUESTION_PATTERN = /^(?:什么是|啥叫|请问什么是)?[^\s，。！？,?!]{1,12}[？?]?$/u

export function explainPrevisitUserQuestion(
  input: string,
  subjectPronoun: string,
): { readonly explanation: string; readonly capturedNote: string } {
  const trimmed = input.trim()
  for (const [keyword, explanation] of TERM_EXPLANATIONS) {
    if (trimmed.includes(keyword)) {
      const isPureTermQuestion = PURE_TERM_QUESTION_PATTERN.test(trimmed)
      return {
        explanation: isPureTermQuestion
          ? `${explanation}可对照后继续点选下方卡片。`
          : `${explanation}已帮${subjectPronoun}把补充情况记入说明，继续点选下方卡片即可。`,
        capturedNote: isPureTermQuestion ? '' : trimmed.slice(0, 160),
      }
    }
  }
  return {
    explanation: `已帮${subjectPronoun}把「${trimmed}」顺手记入诊前补充说明，不用重来，继续点选卡片或提交给医生即可。`,
    capturedNote: trimmed.slice(0, 160),
  }
}
