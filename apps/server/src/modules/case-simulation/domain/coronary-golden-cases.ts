import type { CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import type {
  AuthoredCasePackDefinitionInput,
  AuthoredLabObservation,
} from './authored-case-pack-compiler.ts'
import type { CaseTruthStage } from './truth-stage.ts'

const wst886 = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026'
const loinc = 'http://loinc.org'
const icd10 = 'http://hl7.org/fhir/sid/icd-10'
const snomed = 'http://snomed.info/sct'

export function isChestCt3dGoldenCase(draftId: CoronarySelection['draftId'] | undefined): boolean {
  return draftId === 'chest-ct-3d'
}

function yearsBefore(visit: string, years: number) {
  const day = new Date(visit)
  day.setUTCFullYear(day.getUTCFullYear() - years)
  if (day.getUTCMonth() !== new Date(visit).getUTCMonth()) day.setUTCDate(0)
  return day.toISOString().slice(0, 10)
}

type LabSpec = {
  codings: AuthoredLabObservation['codings']
  unit: string
  unitDisplay?: string
}

const labCatalog = {
  alt: { codings: [{ code: '1742-6', display: '丙氨酸氨基转移酶', system: loinc, version: '2.83' }], unit: 'U/L' },
  apoa1: {
    codings: [
      { code: '2000604A', display: '载脂蛋白A1测定', system: wst886, version: '2026' },
      { code: '1869-7', display: 'Apolipoprotein A-I', system: loinc, version: '2.83' },
    ],
    unit: 'g/L',
  },
  apob: {
    codings: [
      { code: '2000704A', display: '载脂蛋白B测定', system: wst886, version: '2026' },
      { code: '1884-6', display: 'Apolipoprotein B', system: loinc, version: '2.83' },
    ],
    unit: 'g/L',
  },
  ast: { codings: [{ code: '1920-8', display: '天冬氨酸氨基转移酶', system: loinc, version: '2.83' }], unit: 'U/L' },
  bnp: {
    codings: [
      { code: '2100604A', display: '脑利钠肽测定', system: wst886, version: '2026' },
      { code: '30934-4', display: 'Natriuretic peptide B', system: loinc, version: '2.83' },
    ],
    unit: 'ng/L',
  },
  calcium: {
    codings: [
      { code: '1400705A', display: '总钙测定', system: wst886, version: '2026' },
      { code: '17861-6', display: 'Calcium', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  chloride: {
    codings: [
      { code: '1400505A', display: '氯测定', system: wst886, version: '2026' },
      { code: '2075-0', display: 'Chloride', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  ckmb: {
    codings: [
      { code: '2100104A', display: '肌酸激酶同工酶测定', system: wst886, version: '2026' },
      { code: '2157-6', display: 'Creatine kinase.MB', system: loinc, version: '2.83' },
    ],
    unit: 'U/L',
  },
  creatinine: {
    codings: [
      { code: '1700404A', display: '肌酐测定', system: wst886, version: '2026' },
      { code: '2160-0', display: '肌酐:质量浓度:时间点:血清/血浆:定量型', system: loinc, version: '2.83' },
      { code: '14682-9', display: 'Creatinine [Moles/volume] in Serum or Plasma', system: loinc, version: '2.83' },
    ],
    unit: 'umol/L',
    unitDisplay: 'μmol/L',
  },
  ctnt: {
    codings: [
      { code: '2100504A', display: '心肌肌钙蛋白T测定', system: wst886, version: '2026' },
      { code: '6597-9', display: 'Troponin T.cardiac', system: loinc, version: '2.83' },
    ],
    unit: 'ng/mL',
  },
  cystatinC: {
    codings: [
      { code: '1101204A', display: '胱抑素C测定', system: wst886, version: '2026' },
      { code: '33863-2', display: 'Cystatin C', system: loinc, version: '2.83' },
    ],
    unit: 'mg/L',
  },
  dDimer: {
    codings: [
      { code: '0501703A', display: 'D-二聚体测定', system: wst886, version: '2026' },
      { code: '48065-7', display: 'Fibrin D-dimer FEU', system: loinc, version: '2.83' },
    ],
    unit: 'mg/L',
  },
  glucose: {
    codings: [{ code: '2339-0', display: '随机血糖', system: loinc, version: '2.83' }],
    unit: 'mmol/L',
  },
  hba1c: {
    codings: [
      { code: '1100301A', display: '糖化血红蛋白测定', system: wst886, version: '2026' },
      { code: '4548-4', display: 'Hemoglobin A1c/Hemoglobin.total in Blood', system: loinc, version: '2.83' },
    ],
    unit: '%',
  },
  hdl: {
    codings: [
      { code: '2000304A', display: '高密度脂蛋白胆固醇测定', system: wst886, version: '2026' },
      { code: '2085-9', display: 'Cholesterol in HDL', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  hematocrit: {
    codings: [
      { code: '0100501A', display: '红细胞比容', system: wst886, version: '2026' },
      { code: '20570-8', display: 'Hematocrit [Volume Fraction] of Blood by calculation', system: loinc, version: '2.83' },
    ],
    unit: 'L/L',
  },
  hemoglobin: {
    codings: [
      { code: '0100401A', display: '血红蛋白测定', system: wst886, version: '2026' },
      { code: '718-7', display: 'Hemoglobin [Mass/volume] in Blood', system: loinc, version: '2.83' },
    ],
    unit: 'g/L',
  },
  hsCtni: {
    codings: [
      { code: '2100404B', display: '高敏心肌肌钙蛋白I测定', system: wst886, version: '2026' },
      { code: '2100404A', display: '心肌肌钙蛋白I测定', system: wst886, version: '2026' },
      { code: '89579-7', display: 'Troponin I.cardiac [Mass/volume] High Sensitivity', system: loinc, version: '2.83' },
      { code: '10839-9', display: 'Troponin I.cardiac [Mass/volume] in Serum or Plasma', system: loinc, version: '2.83' },
    ],
    unit: 'ng/mL',
  },
  inr: {
    codings: [
      { code: '6301-6', display: '组织因子诱导型凝血过程.INR:相对时间:时间点:贫血小板血浆:定量型:凝血功能分析', system: loinc, version: '2.83' },
    ],
    unit: '1',
  },
  ldl: {
    codings: [
      { code: '2000404A', display: '低密度脂蛋白胆固醇测定', system: wst886, version: '2026' },
      { code: '2089-1', display: 'Cholesterol in LDL', system: loinc, version: '2.83' },
      { code: '13457-7', display: 'Cholesterol in LDL [Mass/volume] by calculation', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  magnesium: {
    codings: [
      { code: '1400305A', display: '镁测定', system: wst886, version: '2026' },
      { code: '19123-9', display: 'Magnesium', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  mch: {
    codings: [
      { code: '0100701A', display: '平均红细胞血红蛋白含量', system: wst886, version: '2026' },
      { code: '785-6', display: 'MCH', system: loinc, version: '2.83' },
    ],
    unit: 'pg',
  },
  mchc: {
    codings: [
      { code: '0100801A', display: '平均红细胞血红蛋白浓度', system: wst886, version: '2026' },
      { code: '786-4', display: 'MCHC', system: loinc, version: '2.83' },
    ],
    unit: 'g/L',
  },
  mcv: {
    codings: [
      { code: '0100601A', display: '平均红细胞体积', system: wst886, version: '2026' },
      { code: '787-2', display: 'MCV [Entitic mean volume] in Red Blood Cells by Automated count', system: loinc, version: '2.83' },
    ],
    unit: 'fL',
  },
  myoglobin: {
    codings: [
      { code: '2100304A', display: '肌红蛋白测定', system: wst886, version: '2026' },
      { code: '2639-3', display: 'Myoglobin', system: loinc, version: '2.83' },
    ],
    unit: 'ng/mL',
  },
  ntProbnp: {
    codings: [
      { code: '2100704A', display: '氨基末端脑利钠肽前体测定', system: wst886, version: '2026' },
      { code: '33762-6', display: 'Natriuretic peptide.B prohormone N-Terminal', system: loinc, version: '2.83' },
    ],
    unit: 'ng/L',
  },
  phosphorus: {
    codings: [
      { code: '1400404A', display: '无机磷测定', system: wst886, version: '2026' },
      { code: '2777-1', display: 'Phosphate', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  platelets: {
    codings: [
      { code: '0100301A', display: '血小板计数', system: wst886, version: '2026' },
      { code: '777-3', display: 'Platelets [#/volume] in Blood by Automated count', system: loinc, version: '2.83' },
    ],
    unit: '10*9/L',
  },
  potassium: {
    codings: [
      { code: '1400605A', display: '钾测定', system: wst886, version: '2026' },
      { code: '2823-3', display: '钾:物质的量浓度:时间点:血清/血浆:定量型', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  rbc: {
    codings: [
      { code: '0100201A', display: '红细胞计数', system: wst886, version: '2026' },
      { code: '789-8', display: 'Erythrocytes [#/volume] in Blood by Automated count', system: loinc, version: '2.83' },
    ],
    unit: '10*12/L',
  },
  sodium: {
    codings: [
      { code: '1400205A', display: '钠测定', system: wst886, version: '2026' },
      { code: '2951-2', display: '钠:物质的量浓度:时间点:血清/血浆:定量型', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  tc: {
    codings: [
      { code: '2000104A', display: '总胆固醇测定', system: wst886, version: '2026' },
      { code: '2093-3', display: 'Cholesterol [Mass/volume] in Serum or Plasma', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  tg: {
    codings: [
      { code: '2000204A', display: '甘油三酯测定', system: wst886, version: '2026' },
      { code: '2571-8', display: 'Triglyceride', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  urea: {
    codings: [
      { code: '1700204A', display: '尿素测定', system: wst886, version: '2026' },
      { code: '3094-0', display: 'Urea nitrogen', system: loinc, version: '2.83' },
    ],
    unit: 'mmol/L',
  },
  uricAcid: {
    codings: [
      { code: '1700304A', display: '尿酸测定', system: wst886, version: '2026' },
      { code: '3084-1', display: 'Urate', system: loinc, version: '2.83' },
    ],
    unit: 'umol/L',
    unitDisplay: 'μmol/L',
  },
  wbc: {
    codings: [
      { code: '0100101A', display: '白细胞计数', system: wst886, version: '2026' },
      { code: '6690-2', display: 'Leukocytes [#/volume] in Blood by Automated count', system: loinc, version: '2.83' },
    ],
    unit: '10*9/L',
  },
} as const satisfies Record<string, LabSpec>

type LabKey = keyof typeof labCatalog

function lab(
  key: LabKey,
  value: number,
  options: {
    idSuffix?: string
    interpretation?: 'H' | 'L' | 'N'
    stage?: CaseTruthStage
  } = {},
): AuthoredLabObservation {
  const spec = labCatalog[key]
  const id = options.idSuffix === undefined
    ? options.stage === undefined ? key : `${key}-${options.stage}`
    : `${key}-${options.idSuffix}`
  return {
    codings: [...spec.codings],
    id,
    ...(options.interpretation === undefined ? {} : { interpretation: options.interpretation }),
    ...(options.stage === undefined ? {} : { stage: options.stage }),
    unit: spec.unit,
    ...('unitDisplay' in spec ? { unitDisplay: spec.unitDisplay } : {}),
    value,
  }
}

function panelLabs(overrides: Partial<Record<LabKey, number>> & { female?: boolean }): AuthoredLabObservation[] {
  const f = overrides.female === true
  const defaults: Record<LabKey, number> = {
    alt: f ? 19 : 28,
    apoa1: f ? 1.42 : 1.18,
    apob: f ? 0.92 : 1.38,
    ast: f ? 18 : 25,
    bnp: f ? 32 : 58,
    calcium: 2.31,
    chloride: 103,
    ckmb: f ? 9 : 13,
    creatinine: f ? 58 : 84,
    ctnt: f ? 0.003 : 0.007,
    cystatinC: f ? 0.78 : 0.94,
    dDimer: f ? 0.18 : 0.24,
    glucose: f ? 5.1 : 6.2,
    hba1c: f ? 5.3 : 6.1,
    hdl: f ? 1.48 : 1.04,
    hematocrit: f ? 0.38 : 0.44,
    hemoglobin: f ? 124 : 148,
    hsCtni: f ? 0.003 : 0.008,
    inr: 1.0,
    ldl: f ? 3.2 : 5.2,
    magnesium: 0.87,
    mch: 30.1,
    mchc: 332,
    mcv: 90.2,
    myoglobin: f ? 28 : 39,
    ntProbnp: f ? 42 : 96,
    phosphorus: 1.11,
    platelets: f ? 236 : 212,
    potassium: 4.1,
    rbc: f ? 4.28 : 4.86,
    sodium: 141,
    tc: f ? 5.1 : 7.35,
    tg: f ? 1.18 : 1.92,
    urea: f ? 4.6 : 5.9,
    uricAcid: f ? 268 : 386,
    wbc: f ? 5.8 : 6.7,
  }
  const merged = { ...defaults, ...overrides }
  return (Object.keys(labCatalog) as LabKey[]).map(key => lab(key, merged[key]))
}

export interface CoronaryOutsideMaterialDefinition {
  readonly institution: string
  readonly date: string
  readonly title: string
  readonly page: number
  readonly finding: string
  readonly stenosis: 'severe' | 'moderate' | 'none-significant'
}

export interface CoronaryGoldenCaseDefinition {
  readonly authoredCase: AuthoredCasePackDefinitionInput['cases'][number]
  readonly outsideMaterial: CoronaryOutsideMaterialDefinition
}

export interface ChestCt3dGoldenCaseDefinition {
  readonly authoredCase: AuthoredCasePackDefinitionInput['cases'][number]
  readonly outsideMaterial?: undefined
}

export interface CoronaryGoldenCaseMap {
  readonly 'chest-a': CoronaryGoldenCaseDefinition
  readonly 'chest-b': CoronaryGoldenCaseDefinition
  readonly 'chest-ct-3d': ChestCt3dGoldenCaseDefinition
}

/**
 * 三例彼此独立、临床自洽的门诊黄金病例：
 * - `chest-a`：56 岁男性，劳力性胸闷三周，合并高血压、吸烟史与血脂升高，随身携带外院冠脉 CTA（前降支近中段重度狭窄）。
 * - `chest-b`：46 岁女性，间断活动后胸闷两周，无传统心血管高危慢病史，随身携带外院冠脉 CTA（各主要冠脉未见明显狭窄）。
 * - `chest-ct-3d`：58 岁男性（周明远），持续刺激性干咳三周伴偶发痰中带血丝，合并原发性高血压，隐藏真值匹配胸部 CT 平扫
 *   （`solitary-lung-mass-male` → `lidc-idri-0094-chest-ct`），一键自动出具本院胸部 CT 平扫报告供直接演示三维 MPR 阅片。
 * 入口标题、主诉与角色卡文案保持完全中性，绝不向模型或界面泄露最终诊断或隐藏真值。
 */
export function coronaryGoldenCases(visit: string): CoronaryGoldenCaseMap {
  const indexDateTime = visit + 'T08:00:00+08:00'
  const date = new Date(Date.parse(visit) - 3 * 86400000).toISOString().slice(0, 10)
  return {
  'chest-a': {
    authoredCase: {
      id: 'chest-a',
      title: '劳力性胸闷三周伴外院资料',
      titleEn: 'Three weeks of exertional chest tightness with outside records',
      recommendedEntry: 'outpatient',
      plannedStentCount: 0,
      patient: {
        id: 'coronary-golden-chest-a',
        name: '沈明辉',
        birthDate: yearsBefore(visit, 56),
        gender: 'male',
      },
      indexDateTime,
      chiefComplaint: '快走及上坡时胸骨后发紧发闷三周，休息数分钟可缓解。',
      indexConditions: [
        {
          id: 'chest-a-symptom',
          system: icd10,
          code: 'R07.4',
          display: '胸部不适待查',
        },
      ],
      visibleHistory: [
        {
          id: 'chest-a-checkup-2024',
          encounterDateTime: yearsBefore(visit, 2) + 'T09:15:00+08:00',
          reasonText: '外院年度健康体检',
          conditions: [
            { id: 'chest-a-htn-2024', system: icd10, code: 'I10', display: '原发性高血压', note: '血压控制欠规律，偶测 148/92 mmHg。' },
            { id: 'chest-a-lipid-2024', system: icd10, code: 'E78.5', display: '血脂异常', note: '体检提示低密度脂蛋白胆固醇升高，未规律用药。' },
          ],
          observations: [
            lab('ldl', 4.9, { idSuffix: 'chest-a-2024', interpretation: 'H' }),
            lab('tc', 6.85, { idSuffix: 'chest-a-2024', interpretation: 'H' }),
            lab('apob', 1.38, { idSuffix: 'chest-a-2024', interpretation: 'H' }),
            lab('hdl', 1.08, { idSuffix: 'chest-a-2024', interpretation: 'N' }),
            lab('tg', 1.74, { idSuffix: 'chest-a-2024', interpretation: 'H' }),
            lab('creatinine', 80, { idSuffix: 'chest-a-2024', interpretation: 'N' }),
          ],
          medications: [
            { id: 'chest-a-amlodipine-2024', code: 'CM-DRUG-AMLODIPINE-5MG-ORAL-TABLET', display: '苯磺酸氨氯地平片', dosageText: '5 mg 每日一次 口服（不规律）' },
          ],
        },
        {
          id: 'chest-a-followup-2025',
          encounterDateTime: yearsBefore(visit, 1) + 'T09:40:00+08:00',
          reasonText: '外院复查血压、血脂及心血管家族史登记',
          conditions: [
            { id: 'chest-a-lipid-2025', system: icd10, code: 'E78.5', display: '血脂异常', note: '复查低密度脂蛋白胆固醇 5.1 mmol/L，建议规范降脂并戒烟。' },
            { id: 'chest-a-htn-2025', system: icd10, code: 'I10', display: '原发性高血压', note: '血压仍轻度波动，嘱规律服药监测。' },
            { id: 'chest-a-fhx-2025', system: icd10, code: 'Z82.4', display: '缺血性心脏病及其他循环系统疾病家族史', note: '兄长 54 岁因冠心病接受冠脉支架植入治疗。' },
          ],
          observations: [
            lab('ldl', 5.1, { idSuffix: 'chest-a-2025', interpretation: 'H' }),
            lab('tc', 7.15, { idSuffix: 'chest-a-2025', interpretation: 'H' }),
            lab('apob', 1.46, { idSuffix: 'chest-a-2025', interpretation: 'H' }),
            lab('hdl', 1.06, { idSuffix: 'chest-a-2025', interpretation: 'N' }),
            lab('tg', 1.88, { idSuffix: 'chest-a-2025', interpretation: 'H' }),
            lab('creatinine', 82, { idSuffix: 'chest-a-2025', interpretation: 'N' }),
            lab('hba1c', 6.0, { idSuffix: 'chest-a-2025', interpretation: 'N' }),
          ],
          medications: [
            { id: 'chest-a-atorvastatin-2025', code: 'CM-DRUG-ATORVASTATIN-20MG-ORAL-TABLET', display: '阿托伐他汀钙片', dosageText: '20 mg 每晚一次 口服（服用两个月后自行停药）' },
          ],
        },
      ],
      laboratories: [
        ...panelLabs({
          female: false,
          apob: 1.48,
          creatinine: 84,
          ctnt: 0.007,
          dDimer: 0.24,
          glucose: 6.2,
          hba1c: 6.1,
          hdl: 1.04,
          hsCtni: 0.008,
          ldl: 5.2,
          tc: 7.35,
          tg: 1.92,
        }).filter(item => !['hsCtni', 'ldl'].includes(item.id)),
        lab('hsCtni', 0.008, { interpretation: 'N', stage: 'initial' }),
        lab('ldl', 5.2, { interpretation: 'H', stage: 'initial' }),
        lab('ldl', 2.2, { interpretation: 'N', stage: 'follow-up' }),
      ],
      ecgs: [
        {
          stage: 'initial',
          rhythm: { text: '窦性心律', interpretation: 'N' },
          ventricularRateBpm: 76,
          prIntervalMs: 162,
          qrsDurationMs: 92,
          qtcIntervalMs: 418,
          stTAnterior: { text: 'V4-V6 导联 T 波轻度低平', interpretation: 'A' },
          stTInferior: { text: '未见明显 ST 段偏移', interpretation: 'N' },
          stTLateral: { text: '未见明显异常', interpretation: 'N' },
          conclusion: '窦性心律（76 次/分），V4-V6 导联 T 波轻度低平，未见急性 ST 段抬高。',
        },
      ],
      ttes: [
        {
          lvefPercent: 59,
          lveddMm: 49,
          regionalWallMotion: '静息状态下左室各壁未见明显节段性室壁运动异常',
          valves: '主动脉瓣轻度钙化，余瓣膜启闭正常',
          diastolicFunction: '左室舒张功能 I 级减低',
          conclusion: '左室收缩功能正常（LVEF 59%），左室舒张功能轻度减低。',
        },
      ],
      persona: {
        version: 'chest-a-persona-v1',
        content: {
          chiefComplaint: '最近三个星期快步走或者上坡时胸口发紧，停下来五分钟就缓解了。',
          openingStatement: '医生您好，我今年五十六岁，最近三个星期快步走或上坡时胸口发紧，停下来五分钟就缓解了。',
          knownHistorySummary: '有六年高血压史和二十年吸烟史，前两次体检都说低密度脂蛋白偏高；手头有一份近期外院冠脉检查纸质资料，还没请医生解读。',
          symptomExperience: '发作时胸骨中上段压迫发闷约五分钟，静息时一般不痛，没有大汗或晕厥。',
          medicationMemory: '平时断断续续吃苯磺酸氨氯地平片降压，去年外院开过阿托伐他汀，吃了两个月自己停了。',
          persona: {
            character: '务实克制但担心运动时突发风险',
            speechStyle: '条理清晰，能回忆症状诱因与既往用药',
            healthLiteracy: '中等',
            attitude: '配合检查，希望明确胸闷原因并获得清晰治疗建议',
          },
        },
      },
    },
    outsideMaterial: {
      institution: '青川市第二医院',
      date,
      title: '冠脉 CTA 文字报告',
      page: 2,
      finding: '左前降支近中段钙化伴非钙化混合斑块，局部管腔重度狭窄（约 75%–80%）。左主干、回旋支及右冠状动脉管壁轻度不规则，未见明显狭窄。建议结合临床症状进一步评估心肌缺血及冠脉干预指征。',
      stenosis: 'severe',
    },
  },
  'chest-b': {
    authoredCase: {
      id: 'chest-b',
      title: '间断活动后胸闷两周伴外院资料',
      titleEn: 'Two weeks of intermittent exertional chest tightness with outside records',
      recommendedEntry: 'outpatient',
      plannedStentCount: 0,
      patient: {
        id: 'coronary-golden-chest-b',
        name: '林婉清',
        birthDate: yearsBefore(visit, 46),
        gender: 'female',
      },
      indexDateTime,
      chiefComplaint: '近两周快步走或爬楼梯后偶感胸口发闷，休息数分钟可缓解。',
      indexConditions: [
        {
          id: 'chest-b-symptom',
          system: icd10,
          code: 'R07.4',
          display: '胸部不适待查',
        },
      ],
      visibleHistory: [
        {
          id: 'chest-b-checkup-2025',
          encounterDateTime: yearsBefore(visit, 1) + 'T08:50:00+08:00',
          reasonText: '外院社区年度健康体检',
          conditions: [
            { id: 'chest-b-sleep-2025', system: icd10, code: 'G47.0', display: '入睡和维持睡眠障碍', note: '近期工作节奏较快，夜间睡眠偏浅。' },
          ],
          observations: [
            lab('ldl', 3.3, { idSuffix: 'chest-b-2025', interpretation: 'N' }),
            lab('tc', 5.18, { idSuffix: 'chest-b-2025', interpretation: 'N' }),
            lab('hdl', 1.46, { idSuffix: 'chest-b-2025', interpretation: 'N' }),
            lab('creatinine', 56, { idSuffix: 'chest-b-2025', interpretation: 'N' }),
          ],
          medications: [],
        },
      ],
      laboratories: [
        ...panelLabs({
          female: true,
          apob: 0.92,
          creatinine: 58,
          ctnt: 0.003,
          dDimer: 0.18,
          glucose: 5.1,
          hba1c: 5.3,
          hdl: 1.48,
          hemoglobin: 124,
          hsCtni: 0.003,
          ldl: 3.2,
          ntProbnp: 42,
          tc: 5.1,
          tg: 1.18,
        }).filter(item => !['hsCtni', 'ldl'].includes(item.id)),
        lab('hsCtni', 0.003, { interpretation: 'N', stage: 'initial' }),
        lab('ldl', 3.2, { interpretation: 'N', stage: 'initial' }),
      ],
      ecgs: [
        {
          stage: 'initial',
          rhythm: { text: '窦性心律', interpretation: 'N' },
          ventricularRateBpm: 72,
          prIntervalMs: 152,
          qrsDurationMs: 84,
          qtcIntervalMs: 408,
          stTAnterior: { text: '未见明显 ST-T 改变', interpretation: 'N' },
          stTInferior: { text: '未见明显 ST 段偏移', interpretation: 'N' },
          stTLateral: { text: '未见明显异常', interpretation: 'N' },
          conclusion: '窦性心律（72 次/分），静息 12 导联心电图大致正常。',
        },
      ],
      ttes: [
        {
          lvefPercent: 65,
          lveddMm: 44,
          regionalWallMotion: '静息状态下左室各壁运动正常',
          valves: '各瓣膜形态及启闭正常',
          diastolicFunction: '左室舒张功能正常',
          conclusion: '心脏结构与功能未见明显异常（LVEF 65%）。',
        },
      ],
      persona: {
        version: 'chest-b-persona-v1',
        content: {
          chiefComplaint: '最近两个星期快步走或爬楼梯时胸口发闷，休息几分钟就好了。',
          openingStatement: '医生您好，我今年四十六岁，最近两个星期快步走或爬楼梯时胸口发闷，休息几分钟就好了。',
          knownHistorySummary: '平时没有高血压和糖尿病，也不抽烟，家里人没有早发心脏病史；去年社区体检血脂大致在边缘范围，最近加班较多睡眠偏浅；手头有一份外院冠脉检查文字报告还没请医生看。',
          symptomExperience: '发作时前胸轻微闷胀约三四分钟，情绪紧张时偶有类似感觉，没有向左肩放射痛、大汗或明显气促。',
          medicationMemory: '目前没有规律服用心血管药物，偶尔反酸时临时吃过铝碳酸镁，无已知药物过敏。',
          persona: {
            character: '细致谨慎，担心是否存在心脏器质性问题',
            speechStyle: '表达温和清晰，愿意补充日常作息与情绪背景',
            healthLiteracy: '较高',
            attitude: '希望结合检查明确病因并避免不必要的长期服药',
          },
        },
      },
    },
    outsideMaterial: {
      institution: '明州市中心医院',
      date,
      title: '冠脉 CTA 文字报告',
      page: 2,
      finding: '左主干、左前降支、回旋支及右冠状动脉起源及走行正常，管腔通畅，未见明显狭窄，前降支近段仅见微小点状钙化斑块，无明显管腔受累。',
      stenosis: 'none-significant',
    },
  },
  'chest-ct-3d': {
    authoredCase: {
      id: 'chest-ct-3d',
      title: '持续刺激性干咳三周伴胸部影像评估',
      titleEn: 'Three weeks of persistent dry cough with chest CT evaluation',
      recommendedEntry: 'outpatient',
      plannedStentCount: 0,
      patient: {
        id: 'golden-chest-ct-3d',
        name: '周明远',
        birthDate: yearsBefore(visit, 58),
        gender: 'male',
      },
      indexDateTime,
      chiefComplaint: '持续刺激性干咳三周伴偶发痰中带血丝。',
      indexConditions: [
        {
          id: 'chest-ct-3d-condition',
          system: snomed,
          code: '254637007',
          display: '非小细胞肺癌',
        },
      ],
      visibleHistory: [
        {
          id: 'chest-ct-3d-htn-checkup',
          encounterDateTime: yearsBefore(visit, 1) + 'T09:00:00+08:00',
          reasonText: '高血压常规门诊复查',
          conditions: [
            { id: 'chest-ct-3d-htn', system: icd10, code: 'I10', display: '原发性高血压', note: '规律口服氨氯地平，近期诊室血压约 142/86 mmHg。' },
          ],
          observations: [
            lab('creatinine', 78, { idSuffix: 'chest-ct-3d-prior', interpretation: 'N' }),
            lab('hemoglobin', 142, { idSuffix: 'chest-ct-3d-prior', interpretation: 'N' }),
            lab('wbc', 6.8, { idSuffix: 'chest-ct-3d-prior', interpretation: 'N' }),
            lab('platelets', 224, { idSuffix: 'chest-ct-3d-prior', interpretation: 'N' }),
          ],
          medications: [
            { id: 'chest-ct-3d-amlodipine', code: 'CM-DRUG-AMLODIPINE-5MG-ORAL-TABLET', display: '苯磺酸氨氯地平片', dosageText: '5 mg 每日一次 口服' },
          ],
        },
      ],
      laboratories: panelLabs({
        female: false,
        creatinine: 80,
        dDimer: 0.28,
        glucose: 5.5,
        hba1c: 5.6,
        hdl: 1.18,
        hemoglobin: 138,
        hsCtni: 0.005,
        ldl: 2.9,
        platelets: 230,
        tc: 4.9,
        tg: 1.35,
        wbc: 7.1,
      }),
      persona: {
        version: 'chest-ct-3d-persona-v1',
        content: {
          chiefComplaint: '最近三个星期一直干咳，偶尔咳出的痰里带一点血丝，想来查查清楚。',
          openingStatement: '医生您好，我今年五十八岁，最近三周一直刺激性干咳，偶尔痰里带点血丝，想请您帮我系统查一下。',
          knownHistorySummary: '既往有原发性高血压，一直在规律吃降压药，去年门诊复查血压基本稳定；平时没有糖尿病或心脏病史，也没做过胸部手术。',
          symptomExperience: '近三周持续干咳，夜间和清晨稍微明显一些，偶有少量痰中带血丝，没有明显高热、剧烈胸痛或喘憋，近几周活动耐量稍有下降。',
          medicationMemory: '每天按时吃苯磺酸氨氯地平片 5 mg 降压，否认已知药物过敏史。',
          persona: {
            character: '沉稳务实，希望尽早明确咳嗽原因',
            speechStyle: '表达简洁清楚，能准确复述症状时长和既往高血压用药',
            healthLiteracy: '中等',
            attitude: '积极配合医生安排胸部影像等必要检查并按医嘱随访',
          },
        },
      },
    },
  },
}
}
