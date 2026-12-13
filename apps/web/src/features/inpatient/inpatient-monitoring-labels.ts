import type {
  InpatientActivityLevel,
  InpatientCareEntryKind,
  InpatientDietStatus,
  InpatientFluidCategory,
  InpatientFluidDirection,
  InpatientGlucoseFlag,
  InpatientGlucoseSlot,
  InpatientMewsRiskLevel,
  InpatientNursingLevel,
  InpatientPunctureSiteStatus,
  InpatientShiftCode,
  InpatientSkinStatus,
  VitalConsciousness,
  VitalOxygenSupport,
} from '@clinmesh/contracts/inpatient-monitoring'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export function shiftLabel(code: InpatientShiftCode | undefined, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (code) {
    case 'day': return zh ? '白班' : 'Day'
    case 'evening': return zh ? '小夜' : 'Evening'
    case 'night': return zh ? '大夜' : 'Night'
    default: return zh ? '常规' : 'Routine'
  }
}

export function consciousnessLabel(value: VitalConsciousness | undefined, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (value ?? 'alert') {
    case 'alert': return zh ? '清醒 (A)' : 'Alert (A)'
    case 'voice': return zh ? '呼唤睁眼 (V)' : 'Voice (V)'
    case 'pain': return zh ? '刺痛有反应 (P)' : 'Pain (P)'
    case 'unresponsive': return zh ? '无反应 (U)' : 'Unresponsive (U)'
  }
}

export function oxygenSupportLabel(value: VitalOxygenSupport | undefined, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (value ?? 'room-air') {
    case 'room-air': return zh ? '未吸氧' : 'Room air'
    case 'nasal-cannula': return zh ? '鼻导管吸氧' : 'Nasal cannula'
    case 'mask': return zh ? '面罩吸氧' : 'Face mask'
    case 'high-flow': return zh ? '高流量氧疗' : 'High-flow O2'
  }
}

export function mewsRiskLabel(level: InpatientMewsRiskLevel, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (level) {
    case 'low': return zh ? '低风险' : 'Low'
    case 'watch': return zh ? '需观察' : 'Watch'
    case 'medium': return zh ? '中度预警' : 'Moderate'
    case 'high': return zh ? '高度预警' : 'High alert'
  }
}

export function mewsBadgeClass(level: InpatientMewsRiskLevel): string {
  switch (level) {
    case 'low': return 'border-success/40 bg-success/10 text-success'
    case 'watch': return 'border-info/40 bg-info/10 text-info'
    case 'medium': return 'border-warning/50 bg-warning/15 text-warning'
    case 'high': return 'border-destructive/50 bg-destructive/15 text-destructive'
  }
}

export function fluidDirectionLabel(direction: InpatientFluidDirection, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  return direction === 'intake' ? (zh ? '入量' : 'Intake') : (zh ? '出量' : 'Output')
}

export function fluidCategoryLabel(category: InpatientFluidCategory, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  const map: Record<InpatientFluidCategory, { en: string; zh: string }> = {
    'blood-product': { en: 'Blood product', zh: '血制品' },
    drainage: { en: 'Drainage', zh: '引流液' },
    emesis: { en: 'Emesis', zh: '呕吐物' },
    'iv-infusion': { en: 'IV infusion', zh: '静脉输液' },
    oral: { en: 'Oral / diet', zh: '经口饮水/饮食' },
    'other-intake': { en: 'Other intake', zh: '其他入量' },
    'other-output': { en: 'Other output', zh: '其他出量' },
    stool: { en: 'Stool', zh: '大便' },
    'tube-feeding': { en: 'Tube feeding', zh: '鼻饲/管饲' },
    urine: { en: 'Urine', zh: '尿量' },
  }
  return zh ? map[category].zh : map[category].en
}

export function glucoseSlotLabel(slot: InpatientGlucoseSlot, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  const map: Record<InpatientGlucoseSlot, { en: string; zh: string }> = {
    bedtime: { en: 'Bedtime', zh: '睡前' },
    fasting: { en: 'Fasting', zh: '空腹' },
    'post-breakfast': { en: 'Post-breakfast', zh: '早餐后 2h' },
    'post-dinner': { en: 'Post-dinner', zh: '晚餐后 2h' },
    'post-lunch': { en: 'Post-lunch', zh: '午餐后 2h' },
    'pre-dinner': { en: 'Pre-dinner', zh: '晚餐前' },
    'pre-lunch': { en: 'Pre-lunch', zh: '午餐前' },
    random: { en: 'Random', zh: '随机' },
  }
  return zh ? map[slot].zh : map[slot].en
}

export function glucoseFlagLabel(flag: InpatientGlucoseFlag, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (flag) {
    case 'critical-low': return zh ? '危急低血糖' : 'Critical low'
    case 'low': return zh ? '偏低' : 'Low'
    case 'normal': return zh ? '目标内' : 'In target'
    case 'high': return zh ? '偏高' : 'High'
    case 'critical-high': return zh ? '危急高血糖' : 'Critical high'
  }
}

export function glucoseFlagClass(flag: InpatientGlucoseFlag): string {
  switch (flag) {
    case 'critical-low':
    case 'critical-high':
      return 'border-destructive/50 bg-destructive/15 text-destructive'
    case 'low':
    case 'high':
      return 'border-warning/50 bg-warning/15 text-warning'
    case 'normal':
      return 'border-success/40 bg-success/10 text-success'
  }
}

export function nursingLevelLabel(level: InpatientNursingLevel, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (level) {
    case 'special': return zh ? '特级护理' : 'Special care'
    case 'level-1': return zh ? '一级护理' : 'Level I nursing'
    case 'level-2': return zh ? '二级护理' : 'Level II nursing'
    case 'level-3': return zh ? '三级护理' : 'Level III nursing'
  }
}

export function dietStatusLabel(status: InpatientDietStatus, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (status) {
    case 'normal': return zh ? '普食' : 'Regular diet'
    case 'low-salt-low-fat': return zh ? '低盐低脂饮食' : 'Low-salt low-fat'
    case 'diabetic': return zh ? '糖尿病饮食' : 'Diabetic diet'
    case 'liquid': return zh ? '流质饮食' : 'Liquid diet'
    case 'semi-liquid': return zh ? '半流质饮食' : 'Semi-liquid diet'
    case 'npo': return zh ? '禁食禁饮 (NPO)' : 'NPO'
  }
}

export function activityLevelLabel(level: InpatientActivityLevel, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (level) {
    case 'strict-bed-rest': return zh ? '绝对卧床' : 'Strict bed rest'
    case 'bed-rest-with-bathroom': return zh ? '卧床 / 床边如厕' : 'Bed rest w/ BRP'
    case 'assisted-ambulation': return zh ? '搀扶下床活动' : 'Assisted ambulation'
    case 'independent': return zh ? '自主活动' : 'Independent'
  }
}

export function skinStatusLabel(status: InpatientSkinStatus, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (status) {
    case 'intact': return zh ? '皮肤完整' : 'Skin intact'
    case 'pressure-risk': return zh ? '压疮高危需翻身' : 'Pressure injury risk'
    case 'impaired': return zh ? '皮肤破损/压红' : 'Impaired skin'
  }
}

export function careEntryKindLabel(kind: InpatientCareEntryKind, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  switch (kind) {
    case 'shift-handover': return zh ? '护理交班 (SBAR)' : 'Shift handover (SBAR)'
    case 'daily-care': return zh ? '日常护理照料' : 'Daily care'
    case 'doctor-round': return zh ? '医生查房巡视' : 'Physician round'
    case 'escalation': return zh ? '异常提请医生' : 'Clinical escalation'
  }
}

export function punctureSiteAlertState(site: InpatientPunctureSiteStatus): 'normal' | 'warning' | 'critical' {
  if (
    site.bleedingOrHematoma === 'hematoma'
    || site.distalPulse === 'absent'
    || site.limbTemperatureColor === 'swollen-cyanotic'
  ) {
    return 'critical'
  }
  if (
    !site.dressingIntact
    || site.bleedingOrHematoma === 'oozing'
    || site.distalPulse === 'weakened'
    || site.limbTemperatureColor === 'cool-pale'
  ) {
    return 'warning'
  }
  return 'normal'
}

export function punctureBleedingLabel(
  value: InpatientPunctureSiteStatus['bleedingOrHematoma'],
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  switch (value) {
    case 'none': return zh ? '无渗血/血肿' : 'No bleeding/hematoma'
    case 'oozing': return zh ? '少量渗血' : 'Minor oozing'
    case 'hematoma': return zh ? '局部血肿' : 'Hematoma'
  }
}

export function puncturePulseLabel(
  value: InpatientPunctureSiteStatus['distalPulse'],
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  switch (value) {
    case 'normal': return zh ? '搏动有力' : 'Strong pulse'
    case 'weakened': return zh ? '搏动减弱' : 'Weakened pulse'
    case 'absent': return zh ? '搏动未触及' : 'Absent pulse'
  }
}

export function punctureLimbLabel(
  value: InpatientPunctureSiteStatus['limbTemperatureColor'],
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  switch (value) {
    case 'warm-normal': return zh ? '皮温皮色正常' : 'Warm & normal color'
    case 'cool-pale': return zh ? '皮温偏凉/苍白' : 'Cool / pale'
    case 'swollen-cyanotic': return zh ? '肿胀/发绀' : 'Swollen / cyanotic'
  }
}

export function formatShortShanghaiDay(businessDay: string): string {
  return businessDay.slice(5)
}
