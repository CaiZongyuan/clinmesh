import {
  virtualPatientLocalizationSchema,
  type VirtualPatientLocalization,
  type VirtualPatientSex,
} from '@clinmesh/contracts/virtual-patient'
import { canonicalJsonHash } from './canonical-json.ts'
import { hasValidResidentIdChecksum, withResidentIdChecksum } from './synthetic-resident-id.ts'

export interface CnRegionTemplate {
  readonly province: string
  readonly city: string
  readonly district: string
  readonly streetBase: string
  readonly postalCode: string
}

const CN_SURNAMES: readonly string[] = [
  '张', '李', '王', '刘', '陈', '杨', '黄', '赵', '周', '吴',
  '徐', '孙', '马', '朱', '胡', '郭', '林', '何', '高', '罗',
  '郑', '梁', '谢', '宋', '唐', '许', '韩', '冯', '邓', '曹',
  '彭', '曾', '肖', '田', '董', '袁', '潘', '于', '蒋', '蔡',
]

const CN_MALE_GIVEN_NAMES: readonly string[] = [
  '建国', '明轩', '志强', '文博', '子涵', '浩宇', '伟杰', '思远',
  '振华', '德明', '家豪', '宇航', '俊杰', '晓东', '海涛', '永康',
  '国强', '启明', '鹏飞', '立军', '晓辉', '宏伟', '庆华', '承泽',
]

const CN_FEMALE_GIVEN_NAMES: readonly string[] = [
  '秀英', '桂芳', '淑芬', '丽华', '美玲', '静怡', '思琪', '雨桐',
  '慧敏', '雅婷', '晓燕', '婷婷', '雪梅', '婉清', '梦瑶', '佳怡',
  '心怡', '素珍', '玉兰', '红梅', '海燕', '春梅', '欣怡', '若曦',
]

export const CN_REGION_TEMPLATES: readonly CnRegionTemplate[] = [
  { province: '北京市', city: '北京市', district: '朝阳区', streetBase: '合成建国路', postalCode: '100020' },
  { province: '上海市', city: '上海市', district: '浦东新区', streetBase: '合成世纪大道', postalCode: '200120' },
  { province: '广东省', city: '广州市', district: '越秀区', streetBase: '合成东风东路', postalCode: '510080' },
  { province: '广东省', city: '深圳市', district: '南山区', streetBase: '合成科技南路', postalCode: '518057' },
  { province: '浙江省', city: '杭州市', district: '西湖区', streetBase: '合成文三路', postalCode: '310012' },
  { province: '江苏省', city: '南京市', district: '鼓楼区', streetBase: '合成中山北路', postalCode: '210008' },
  { province: '江苏省', city: '苏州市', district: '姑苏区', streetBase: '合成干将东路', postalCode: '215005' },
  { province: '四川省', city: '成都市', district: '武侯区', streetBase: '合成人民南路', postalCode: '610041' },
  { province: '湖北省', city: '武汉市', district: '江汉区', streetBase: '合成解放大道', postalCode: '430022' },
  { province: '陕西省', city: '西安市', district: '雁塔区', streetBase: '合成长安中路', postalCode: '710061' },
  { province: '山东省', city: '济南市', district: '历下区', streetBase: '合成经十路', postalCode: '250014' },
  { province: '福建省', city: '厦门市', district: '思明区', streetBase: '合成鹭江道', postalCode: '361001' },
  { province: '湖南省', city: '长沙市', district: '岳麓区', streetBase: '合成潇湘中路', postalCode: '410006' },
  { province: '辽宁省', city: '沈阳市', district: '和平区', streetBase: '合成青年大街', postalCode: '110004' },
  { province: '天津市', city: '天津市', district: '和平区', streetBase: '合成南京路', postalCode: '300020' },
  { province: '重庆市', city: '重庆市', district: '渝中区', streetBase: '合成解放碑路', postalCode: '400010' },
  { province: '河南省', city: '郑州市', district: '金水区', streetBase: '合成花园路', postalCode: '450008' },
  { province: '安徽省', city: '合肥市', district: '蜀山区', streetBase: '合成长江西路', postalCode: '230031' },
]

/**
 * Built-in English -> zh-CN medical display dictionary covering common MIMIC-IV,
 * PMC-Patients, and UCI cardiovascular, endocrine, and renal diagnoses, labs,
 * medications, and procedures.
 */
export const CLINICAL_TERM_ZH_DICTIONARY: Readonly<Record<string, string>> = {
  // Cardiovascular
  'acute st-elevation myocardial infarction': '急性ST段抬高型心肌梗死',
  'st-elevation myocardial infarction': 'ST段抬高型心肌梗死',
  'stemi': '急性ST段抬高型心肌梗死',
  'non-st-elevation myocardial infarction': '急性非ST段抬高型心肌梗死',
  'acute non-st-elevation myocardial infarction': '急性非ST段抬高型心肌梗死',
  'nstemi': '急性非ST段抬高型心肌梗死',
  'acute coronary syndrome': '急性冠脉综合征',
  'acs': '急性冠脉综合征',
  'coronary artery disease': '冠状动脉粥样硬化性心脏病',
  'cad': '冠状动脉粥样硬化性心脏病',
  'unstable angina': '不稳定型心绞痛',
  'stable angina': '稳定型心绞痛',
  'essential hypertension': '原发性高血压',
  'hypertension': '高血压',
  'atrial fibrillation': '心房颤动',
  'heart failure': '心力衰竭',
  'congestive heart failure': '充血性心力衰竭',
  'hyperlipidemia': '高脂血症',
  'dyslipidemia': '血脂异常',

  // Endocrine & Metabolic
  'type 2 diabetes mellitus': '2型糖尿病',
  'type 2 diabetes': '2型糖尿病',
  't2dm': '2型糖尿病',
  'type 1 diabetes mellitus': '1型糖尿病',
  'diabetic nephropathy': '糖尿病肾病',
  'diabetic kidney disease': '糖尿病肾病',
  'diabetic ketoacidosis': '糖尿病酮症酸中毒',
  'hypothyroidism': '甲状腺功能减退症',
  'hyperuricemia': '高尿酸血症',
  'obesity': '肥胖症',

  // Renal & Nephrology
  'chronic kidney disease': '慢性肾脏病',
  'ckd': '慢性肾脏病',
  'chronic kidney disease stage 2': '慢性肾脏病2期',
  'chronic kidney disease stage 3': '慢性肾脏病3期',
  'chronic kidney disease stage 3a': '慢性肾脏病3a期',
  'chronic kidney disease stage 3b': '慢性肾脏病3b期',
  'chronic kidney disease stage 4': '慢性肾脏病4期',
  'chronic kidney disease stage 5': '慢性肾脏病5期',
  'ckd stage 3': '慢性肾脏病3期',
  'ckd stage 4': '慢性肾脏病4期',
  'acute kidney injury': '急性肾损伤',
  'aki': '急性肾损伤',
  'iga nephropathy': 'IgA肾病',
  'nephrotic syndrome': '肾病综合征',
  'membranous nephropathy': '膜性肾病',
  'proteinuria': '蛋白尿',
  'hematuria': '血尿',
  'anemia of chronic disease': '慢性病性贫血',

  // Laboratories
  'hba1c': '糖化血红蛋白',
  'hemoglobin a1c': '糖化血红蛋白',
  'glycated hemoglobin': '糖化血红蛋白',
  'creatinine': '血肌酐',
  'serum creatinine': '血肌酐',
  'egfr': '估算肾小球滤过率',
  'estimated gfr': '估算肾小球滤过率',
  'estimated glomerular filtration rate': '估算肾小球滤过率',
  'troponin': '高敏肌钙蛋白',
  'troponin i': '高敏肌钙蛋白I',
  'troponin t': '高敏肌钙蛋白T',
  'high-sensitivity troponin i': '高敏肌钙蛋白I',
  'high-sensitivity troponin t': '高敏肌钙蛋白T',
  'hs-ctni': '高敏肌钙蛋白I',
  'hs-ctnt': '高敏肌钙蛋白T',
  'nt-probnp': 'N末端脑钠肽前体',
  'bnp': '脑钠肽',
  'ldl': '低密度脂蛋白胆固醇',
  'ldl-c': '低密度脂蛋白胆固醇',
  'ldl cholesterol': '低密度脂蛋白胆固醇',
  'hdl': '高密度脂蛋白胆固醇',
  'hdl-c': '高密度脂蛋白胆固醇',
  'total cholesterol': '总胆固醇',
  'triglycerides': '甘油三酯',
  'fasting glucose': '空腹血糖',
  'fasting blood glucose': '空腹血糖',
  'glucose': '血糖',
  'potassium': '血钾',
  'serum potassium': '血钾',
  'sodium': '血钠',
  'serum sodium': '血钠',
  'bun': '血尿素氮',
  'blood urea nitrogen': '血尿素氮',
  'uric acid': '血尿酸',
  'hemoglobin': '血红蛋白',
  'wbc': '白细胞计数',
  'white blood cell count': '白细胞计数',
  'platelets': '血小板计数',
  'd-dimer': 'D-二聚体',
  'uacr': '尿白蛋白/肌酐比值',
  'urine albumin-to-creatinine ratio': '尿白蛋白/肌酐比值',
  '24-hour urine protein': '24小时尿蛋白定量',
  '24h urine protein': '24小时尿蛋白定量',
  'serum albumin': '血清白蛋白',
  'albumin': '血清白蛋白',
  'crp': 'C反应蛋白',
  'c-reactive protein': 'C反应蛋白',
  'alt': '丙氨酸氨基转移酶',
  'ast': '天门冬氨酸氨基转移酶',
  'ck-mb': '肌酸激酶同工酶',

  // Medications
  'aspirin': '阿司匹林',
  'clopidogrel': '氯吡格雷',
  'ticagrelor': '替格瑞洛',
  'atorvastatin': '阿托伐他汀',
  'rosuvastatin': '瑞舒伐他汀',
  'metformin': '二甲双胍',
  'empagliflozin': '恩格列净',
  'dapagliflozin': '达格列净',
  'lisinopril': '赖诺普利',
  'valsartan': '缬沙坦',
  'losartan': '氯沙坦',
  'amlodipine': '氨氯地平',
  'metoprolol': '美托洛尔',
  'furosemide': '呋塞米',
  'insulin glargine': '甘精胰岛素',
  'prednisone': '泼尼松',

  // Procedures & Exams
  'coronary angiography': '冠状动脉造影',
  'percutaneous coronary intervention': '经皮冠状动脉介入治疗',
  'pci': '经皮冠状动脉介入治疗',
  'renal biopsy': '肾穿刺活检术',
  'kidney biopsy': '肾穿刺活检术',
  'echocardiography': '经胸超声心动图',
  'transthoracic echocardiography': '经胸超声心动图',
  '12-lead ecg': '常规十二导联心电图',
  'electrocardiogram': '常规十二导联心电图',
}

function hashSegmentToUint32(seed: string, salt: string): number {
  const hex = canonicalJsonHash({ seed, salt }).slice(0, 8)
  return Number.parseInt(hex, 16) >>> 0
}

function deriveBirthDateFromAge(seed: string, ageYears: number, referenceYear = 2026): string {
  const safeAge = Math.max(0, Math.min(120, Math.trunc(ageYears)))
  const birthYear = Math.max(1900, Math.min(referenceYear, referenceYear - safeAge))
  const month = (hashSegmentToUint32(seed, 'birth-month') % 12) + 1
  const day = (hashSegmentToUint32(seed, 'birth-day') % 28) + 1
  return `${String(birthYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function generateSyntheticResidentId(input: {
  readonly seed: string
  readonly birthDate: string
  readonly sex: VirtualPatientSex
}): string {
  const compactBirth = input.birthDate.replaceAll('-', '')
  if (!/^\d{8}$/.test(compactBirth)) {
    throw new Error(`Invalid ISO birthDate for synthetic resident ID: ${input.birthDate}`)
  }
  let sequence = hashSegmentToUint32(input.seed, 'resident-seq') % 1_000
  if (input.sex === 'male' && sequence % 2 === 0) {
    sequence = (sequence + 1) % 1_000
  } else if (input.sex === 'female' && sequence % 2 === 1) {
    sequence = (sequence + 1) % 1_000
  }
  const body = `990000${compactBirth}${String(sequence).padStart(3, '0')}`
  const id = withResidentIdChecksum(body)
  if (!hasValidResidentIdChecksum(id)) {
    throw new Error('Generated synthetic resident ID failed GB 11643-1999 checksum verification')
  }
  return id
}

export function isValidSyntheticResidentId(value: string, expectedBirthDate?: string, expectedSex?: VirtualPatientSex): boolean {
  if (!/^990000\d{11}[\dX]$/.test(value)) return false
  if (!hasValidResidentIdChecksum(value)) return false
  if (expectedBirthDate !== undefined && value.slice(6, 14) !== expectedBirthDate.replaceAll('-', '')) {
    return false
  }
  if (expectedSex !== undefined) {
    const seqDigit = Number(value.slice(16, 17))
    if (expectedSex === 'male' && seqDigit % 2 !== 1) return false
    if (expectedSex === 'female' && seqDigit % 2 !== 0) return false
  }
  return true
}

export function localizeClinicalLabel(label: string): string | undefined {
  const normalizedKey = label.trim().toLowerCase().replaceAll(/\s+/g, ' ')
  if (normalizedKey.length === 0) return undefined
  const direct = CLINICAL_TERM_ZH_DICTIONARY[normalizedKey]
  if (direct !== undefined) return direct
  // Strip trailing parenthetical qualifiers like "(disorder)" / "(finding)"
  const stripped = normalizedKey.replace(/\s*\([^)]*\)\s*$/g, '').trim()
  return CLINICAL_TERM_ZH_DICTIONARY[stripped]
}

export function buildLocalizedDisplayOverrides(labels: readonly string[]): Record<string, string> {
  const overrides: Record<string, string> = {}
  for (const label of labels) {
    const trimmed = label.trim()
    if (trimmed.length === 0) continue
    const translated = localizeClinicalLabel(trimmed)
    if (translated !== undefined) {
      overrides[trimmed] = translated
    }
  }
  return overrides
}

export interface LocalizeVirtualPatientIdentityInput {
  readonly seed: string
  readonly sex: VirtualPatientSex
  readonly ageYears: number
  readonly birthDate?: string | undefined
  readonly diagnoses?: readonly string[] | undefined
  readonly labs?: readonly string[] | undefined
  readonly referenceYear?: number | undefined
}

/**
 * Deterministic Chinese synthetic identity & clinical display localizer.
 * Uses reserved `990000` administrative prefix with valid GB 11643-1999 checksum,
 * synthetic non-dialable `100xxxxxxxx` mobile numbers, and `CM-VP-` hospital MRNs.
 */
export function localizeVirtualPatientIdentity(
  input: LocalizeVirtualPatientIdentityInput,
): {
  readonly birthDate: string
  readonly localization: VirtualPatientLocalization
} {
  const seed = input.seed.trim()
  const birthDate = input.birthDate ?? deriveBirthDateFromAge(seed, input.ageYears, input.referenceYear)

  const surname = CN_SURNAMES[hashSegmentToUint32(seed, 'surname') % CN_SURNAMES.length]!
  const givenPool = input.sex === 'male' ? CN_MALE_GIVEN_NAMES : CN_FEMALE_GIVEN_NAMES
  const givenName = givenPool[hashSegmentToUint32(seed, 'given-name') % givenPool.length]!
  const displayName = `${surname}${givenName}`

  const region = CN_REGION_TEMPLATES[hashSegmentToUint32(seed, 'region') % CN_REGION_TEMPLATES.length]!
  const houseNumber = (hashSegmentToUint32(seed, 'house-no') % 280) + 1
  const buildingNumber = (hashSegmentToUint32(seed, 'building-no') % 18) + 1
  const street = `${region.streetBase}${houseNumber}号院${buildingNumber}号楼`

  const residentId = generateSyntheticResidentId({
    seed,
    birthDate,
    sex: input.sex,
  })

  const phoneSuffix = String(hashSegmentToUint32(seed, 'phone') % 100_000_000).padStart(8, '0')
  const phone = `100${phoneSuffix}`

  const mrnHash = canonicalJsonHash({ seed, kind: 'virtual-patient-mrn' }).slice(0, 8).toUpperCase()
  const mrn = `CM-VP-${mrnHash}`
  const email = `${mrn.toLowerCase()}@example.test`

  const allLabels = [
    ...(input.diagnoses ?? []),
    ...(input.labs ?? []),
  ]
  const overrides = buildLocalizedDisplayOverrides(allLabels)

  const localization = virtualPatientLocalizationSchema.parse({
    seed,
    displayName,
    province: region.province,
    city: region.city,
    district: region.district,
    street,
    postalCode: region.postalCode,
    residentId,
    phone,
    mrn,
    email,
    insuranceDisplay: '合成医疗保障',
    ...(Object.keys(overrides).length > 0 ? { localizedDisplayOverrides: overrides } : {}),
  })

  return { birthDate, localization }
}
