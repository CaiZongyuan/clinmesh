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

// Previsit red-flag screening is intentionally disabled; triage urgency is determined by clinician acuity grading.
export function screenPrevisitFreeTextRedFlags(_text: string): string[] {
  return []
}

// ── Shared Option Banks ──────────────────────────────────────────────────────

export const PREVISIT_SEVERITY_LEVELS: readonly PrevisitSeverityLevel[] = [
  { tier: 'none', max: 0, label: '0 分 · 无痛 / 指标复查', desc: '没有明显疼痛，主要咨询或复查指标' },
  { tier: 'mild', max: 3, label: '轻度不适', desc: '轻微隐痛或发闷，基本不影响吃饭睡眠' },
  { tier: 'moderate', max: 6, label: '中度不适', desc: '明显不舒服，活动、工作或入睡受影响' },
  { tier: 'severe', max: 8, label: '重度疼痛', desc: '痛得坐立不安或夜里痛醒，明显影响休息' },
  { tier: 'extreme', max: 10, label: '极剧烈疼痛', desc: '难以忍受、伴出汗或虚弱' },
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
  },
  {
    id: 'revisit_syncope',
    title: '新发晕厥、黑便、呕血或剧烈头痛',
    desc: '近期新出现的重要伴随表现',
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
      { id: 'melena', title: '黑便 / 呕血', desc: '大便发黑像柏油或吐血' },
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
      { id: 'ear_hearing', title: '耳鸣 / 听力下降', desc: '嗡嗡响、听不清或耳朵发闷' },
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
        desc: '牵扯痛或放射痛线索',
      },
      {
        id: 'rest_15min',
        title: '静息时持续胸痛超过 15 分钟不缓解',
        desc: '安静休息时仍持续疼痛',
      },
    ],
  },
  {
    id: 'cardio_assoc',
    title: '重点伴随症状排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '大汗淋漓、晕厥及呼吸困难',
    options: [
      {
        id: 'sweat',
        title: '伴大汗淋漓、恶心或濒死感',
        desc: '发作时伴随出冷汗或恶心',
      },
      {
        id: 'syncope_dyspnea',
        title: '伴晕厥、意识模糊或呼吸困难',
        desc: '发作时伴眼前发黑或明显气短',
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
      { id: 'fatty_food', title: '吃油腻食物 / 大餐后加重', desc: '进食油腻后疼痛更明显' },
      { id: 'radiate_back', title: '向右肩部或后背放射', desc: '牵扯到右肩或后背发痛' },
      { id: 'nausea_vomit', title: '伴明显恶心、呕吐', desc: '消化道常见伴随表现' },
    ],
  },
  {
    id: 'gi_ruq_redflag',
    title: '肝胆相关伴随排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '发热寒战、眼黄及呕血黑便',
    options: [
      {
        id: 'fever_jaundice',
        title: '伴发烧、怕冷打寒战或眼白/皮肤发黄',
        desc: '肝胆系统重点排查线索',
      },
      {
        id: 'gi_bleed',
        title: '伴呕血、咖啡样呕吐物或柏油样黑便',
        desc: '消化道出血相关线索',
      },
    ],
  },
]

const GI_RLQ_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gi_rlq_main',
    title: '右下腹痛重点鉴别',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '转移性右下腹痛、走路震痛及高热',
    options: [
      { id: 'migratory', title: '先肚脐周围痛，后来转移到右下腹', desc: '典型转移性右下腹痛' },
      {
        id: 'rebound',
        title: '走路颠簸、咳嗽或一松手更痛',
        desc: '震痛或按压反跳痛线索',
      },
      {
        id: 'rlq_severe',
        title: '持续剧痛伴高热、呕吐或全腹发硬',
        desc: '急性腹痛重点评估线索',
      },
    ],
  },
]

const GI_GENERAL_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gi_general_meal',
    title: '进食规律与伴随排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '空腹/餐后规律痛及呕血黑便',
    options: [
      { id: 'meal_rel', title: '空腹痛、夜间痛或吃完饭就痛', desc: '与进食时间相关的规律痛' },
      { id: 'acid_reflux', title: '伴明显反酸、烧心或吞咽发噎', desc: '食管与上消化道线索' },
      {
        id: 'gi_bleed',
        title: '伴呕血、柏油样黑便或晕厥乏力',
        desc: '消化道出血相关线索',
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
    title: '代谢波动相关伴随排查',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '酮症酸中毒与严重低血糖表现',
    options: [
      {
        id: 'endo_dka',
        title: '血糖极高伴恶心呕吐、呼吸深快或嗜睡',
        desc: '明显高血糖相关伴随表现',
      },
      {
        id: 'endo_hypo',
        title: '突发心慌大汗、手抖或意识模糊',
        desc: '常见低血糖相关表现',
      },
    ],
  },
]

const GENERAL_FOLLOW_UPS: readonly PrevisitFollowUpGroup[] = [
  {
    id: 'gen_assoc',
    title: '关键伴随症状排查（可多选）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary: '持续高热、胸痛呼吸困难及意识异常',
    options: [
      { id: 'gen_fever', title: '伴发烧、畏寒或明显乏力', desc: '感染或炎症排查线索' },
      {
        id: 'gen_chest_dyspnea',
        title: '伴剧烈胸痛、呼吸困难或嘴唇发紫',
        desc: '心肺重点伴随表现',
      },
      {
        id: 'gen_neuro_bleed',
        title: '伴晕厥、意识模糊、抽搐或呕血黑便',
        desc: '全身重点伴随表现',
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

// ── Plain-Language Term & Question Helper for Nonlinear Interjections ────────

const TERM_EXPLANATIONS: ReadonlyArray<readonly [keyword: string, explanation: string]> = [
  ['气短', '「气短 / 喘不上气」是指觉得气不够用、呼吸比平时费力，比如走几步路、爬楼梯甚至平躺时容易喘憋。'],
  ['喘不上气', '「喘不上气 / 气短」是指感觉吸不进足够空气、呼吸费力或发憋，常见于活动后或平躺时加重。'],
  ['胸闷', '「胸闷」是指胸口发堵、发沉、像压了东西一样不透气，但不一定有明显的刺痛或剧痛。'],
  ['头晕', '「头晕」包括头昏沉、站起来发黑或感觉周围天旋地转，描述时可以顺便说一下是不是起身时更明显。'],
  ['浮肿', '「浮肿 / 水肿」常见于双脚踝或小腿肿胀、发紧，用手指按压皮肤松开后容易留一个小坑。'],
  ['水肿', '「水肿 / 浮肿」常见于双脚踝、小腿或眼皮发肿，按下去可能出现凹陷。'],
  ['乏力', '「乏力」是指浑身没劲、容易累，和平时相比体力明显下降。'],
  ['慢病', '常见「慢性病」主要包括高血压、糖尿病、高血脂、冠心病、慢阻肺／哮喘、慢性肾病、痛风或甲状腺疾病等需要长期随访或规律服药的疾病。'],
  ['慢性病', '常见「慢性病」主要包括高血压、糖尿病、高血脂、冠心病、慢阻肺／哮喘、慢性肾病、痛风或甲状腺疾病等需要长期随访或规律服药的疾病。'],
  ['三高', '「三高」通常指高血压、高血糖（糖尿病）和高血脂，医生了解这些基础情况有助于安全用药。'],
  ['过敏', '「药物过敏」是指以前吃药、打针或输液后出现过皮疹、瘙痒、眼皮／嘴唇水肿或胸闷喘憋等反应（常见如青霉素、头孢、磺胺、阿司匹林等）。'],
  ['冠心病', '「冠心病」是指给心脏供血的冠状动脉变窄或硬化，常表现为劳累或情绪激动时胸口发紧、闷痛。'],
  ['高血脂', '「高血脂」常见于体检胆固醇或甘油三酯偏高；如果带了外院血脂化验单，可以直接点击左下角回形针拍照上传给医生看。'],
  ['血脂', '「血脂」化验主要看胆固醇和甘油三酯等指标；如果带了外院化验单，可直接点击左下角回形针上传图片或 PDF。'],
  ['房颤', '「房颤 / 心律不齐」是指心跳节奏不规律、忽快忽慢或有明显漏跳感。'],
  ['劳力', '「劳力诱发」是指快走、爬楼梯、提重物或活动后容易诱发不适，停下来休息几分钟能慢慢缓解。'],
  ['黄疸', '「黄疸」是指眼白（巩膜）或皮肤明显发黄，有时还会伴随尿色像浓茶一样深。'],
  ['晕厥', '「晕厥」是指突然短暂失去意识、站不住倒地，通常几秒到几分钟后自行清醒。'],
  ['绞痛', '「绞痛」是指像拧毛巾一样一阵阵加剧、过几分钟又稍微缓解的痛。'],
  ['压榨', '「压榨感」是指胸口像被攥紧或压着大石头一样的发闷紧缩感。'],
  ['放射痛', '「放射痛」是指原发部位疼痛时，牵扯着肩膀、后背、左臂或下巴一起发痛。'],
  ['反酸', '「反酸 / 烧心」是指胃酸往上反到喉咙发酸，或胸口正中火辣辣的灼烧感。'],
  ['黑便', '「柏油样黑便」是指大便发黑发亮、黏稠像沥青一样（排除吃动物血或铁剂）。'],
  ['心悸', '「心悸 / 心慌」是指能明显感觉到心跳很快、很重、乱跳或像漏跳了一拍。'],
  ['里急后重', '「里急后重」是指总觉得急着要上厕所，但蹲下又解不出多少或总觉得没拉干净。'],
  ['低血糖', '「低血糖」常见表现为突然心慌、手抖、出冷汗、饥饿感明显，严重时会头晕发黑。'],
  ['药盒', '可以直接点击左下角回形针按钮，拍正在服用的药盒或处方照片上传，医生接诊时会直接查看，不用手打药名。'],
  ['报告', '可以直接点击左下角回形针按钮，上传外院检查／化验报告（支持照片或 PDF），医生接诊时会直接查看。'],
]

const PURE_TERM_QUESTION_PATTERN = /^(?:什么是|啥叫|请问什么是|请问)?[^\s，。！？,?!]{1,16}(?:有哪些|是什么|什么意思|啥意思|指什么|什么叫)?[？?]?$/u
const GENERAL_QUESTION_CUE_PATTERN = /(?:[？?]|有哪些|是什么|什么意思|啥意思|啥叫|怎么|为什么|能不能|可以吗|需要吗|算不算|指什么|什么叫)/u

export function explainPrevisitUserQuestion(
  input: string,
  subjectPronoun: string,
): { readonly explanation: string; readonly capturedNote: string } {
  const trimmed = input.trim()
  const looksLikeQuestion = GENERAL_QUESTION_CUE_PATTERN.test(trimmed)
  if (looksLikeQuestion) {
    for (const [keyword, explanation] of TERM_EXPLANATIONS) {
      if (trimmed.includes(keyword)) {
        const isPureTermQuestion = PURE_TERM_QUESTION_PATTERN.test(trimmed) || trimmed.length <= 24
        return {
          explanation: isPureTermQuestion
            ? `${explanation}对照后可继续点选下方卡片，或直接告诉我具体情况。`
            : `${explanation}已帮${subjectPronoun}把补充情况记入说明，继续点选下方卡片即可。`,
          capturedNote: isPureTermQuestion ? '' : trimmed.slice(0, 160),
        }
      }
    }
    return {
      explanation: `关于「${trimmed}」，如果一时拿不准可以先选「不清楚 / 以上都没有」，或直接用大白话告诉我实际感受，进诊室医生也会当面为您解答。`,
      capturedNote: '',
    }
  }
  return {
    explanation: `收到，已帮${subjectPronoun}记下「${trimmed}」，继续点选下方卡片或提交给医生即可。`,
    capturedNote: trimmed.slice(0, 160),
  }
}
