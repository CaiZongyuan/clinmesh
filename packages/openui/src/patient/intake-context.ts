import type { OpenUiPatientBodyRegionId } from '@clinmesh/contracts/openui'
import { createContext, useContext } from 'react'

export type PrevisitIntakeAction =
  | {
      readonly kind: 'body-regions'
      readonly regionIds: readonly OpenUiPatientBodyRegionId[]
      readonly labels: readonly string[]
      readonly radiationRegionIds?: readonly OpenUiPatientBodyRegionId[] | undefined
      readonly radiationLabels?: readonly string[] | undefined
      readonly unclear?: boolean | undefined
      readonly noRadiation?: boolean | undefined
    }
  | {
      readonly kind: 'choice'
      readonly optionIds: readonly string[]
      readonly labels: readonly string[]
    }
  | {
      readonly kind: 'timeline'
      readonly optionId: string
      readonly label: string
    }
  | {
      readonly kind: 'scale'
      readonly value: number
      readonly unit: string
    }
  | {
      readonly kind: 'confirm'
    }
  | {
      readonly kind: 'edit'
    }

export type PrevisitIntakeActionHandler = (action: PrevisitIntakeAction) => void

export const PrevisitIntakeActionContext = createContext<PrevisitIntakeActionHandler | undefined>(undefined)
export const PrevisitHidePromptContext = createContext<boolean>(false)

export function usePrevisitIntakeAction(): PrevisitIntakeActionHandler | undefined {
  return useContext(PrevisitIntakeActionContext)
}

export function usePrevisitHidePrompt(): boolean {
  return useContext(PrevisitHidePromptContext)
}

export interface PatientBodyRegionMeta {
  readonly id: OpenUiPatientBodyRegionId
  readonly label: string
  readonly shortLabel: string
  readonly cx: number
  readonly cy: number
  readonly rx: number
  readonly ry: number
  readonly view: 'front' | 'back' | 'abdomen'
}

export const PATIENT_BODY_REGIONS: readonly PatientBodyRegionMeta[] = [
  // 正面视图（患者视角：屏幕左侧为患者右侧，屏幕右侧为患者左侧）
  { id: 'head', label: '头部', shortLabel: '头部', cx: 120, cy: 32, rx: 17, ry: 18, view: 'front' },
  { id: 'neck-jaw', label: '颈部 / 下颌', shortLabel: '颈颌', cx: 120, cy: 60, rx: 14, ry: 9, view: 'front' },
  { id: 'chest-right', label: '右胸', shortLabel: '右胸', cx: 93, cy: 98, rx: 15, ry: 17, view: 'front' },
  { id: 'chest-center', label: '胸骨后 / 胸口正中', shortLabel: '胸骨后', cx: 120, cy: 98, rx: 16, ry: 19, view: 'front' },
  { id: 'chest-left', label: '左胸 / 心前区', shortLabel: '左胸', cx: 147, cy: 98, rx: 15, ry: 17, view: 'front' },
  { id: 'right-arm-shoulder', label: '右肩 / 右臂', shortLabel: '右肩臂', cx: 64, cy: 112, rx: 13, ry: 30, view: 'front' },
  { id: 'left-arm-shoulder', label: '左肩 / 左臂内侧', shortLabel: '左肩臂', cx: 176, cy: 112, rx: 13, ry: 30, view: 'front' },
  { id: 'epigastric', label: '上腹 / 剑突下', shortLabel: '上腹', cx: 120, cy: 134, rx: 22, ry: 13, view: 'front' },
  { id: 'abdomen', label: '中下腹', shortLabel: '腹部', cx: 120, cy: 165, rx: 26, ry: 16, view: 'front' },
  { id: 'pelvis-groin', label: '下腹 / 腹股沟', shortLabel: '骨盆', cx: 120, cy: 194, rx: 24, ry: 11, view: 'front' },
  { id: 'lower-limbs', label: '下肢 / 膝腿', shortLabel: '下肢', cx: 120, cy: 224, rx: 28, ry: 12, view: 'front' },

  // 背面视图
  { id: 'back-neck', label: '后颈 / 枕部', shortLabel: '后颈', cx: 120, cy: 58, rx: 15, ry: 11, view: 'back' },
  { id: 'back-left-scapula', label: '左肩背', shortLabel: '左肩背', cx: 90, cy: 98, rx: 16, ry: 18, view: 'back' },
  { id: 'back-interscapular', label: '肩胛间 / 上背', shortLabel: '肩胛间', cx: 120, cy: 100, rx: 18, ry: 20, view: 'back' },
  { id: 'back-right-scapula', label: '右肩背', shortLabel: '右肩背', cx: 150, cy: 98, rx: 16, ry: 18, view: 'back' },
  { id: 'back-lumbar', label: '腰背部 / 肾区', shortLabel: '腰背', cx: 120, cy: 146, rx: 28, ry: 18, view: 'back' },
  { id: 'back-sacral', label: '腰骶部', shortLabel: '腰骶', cx: 120, cy: 184, rx: 24, ry: 14, view: 'back' },

  // 腹部九分法（患者视角：左列=右侧腹部，中列=中线，右列=左侧腹部）
  { id: 'abd-ruq', label: '右上腹', shortLabel: '右上腹', cx: 70, cy: 76, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-epigastric', label: '中上腹 / 剑突下', shortLabel: '中上腹', cx: 120, cy: 76, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-luq', label: '左上腹', shortLabel: '左上腹', cx: 170, cy: 76, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-right-flank', label: '右侧腹', shortLabel: '右侧腹', cx: 70, cy: 124, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-umbilical', label: '脐周 / 中腹', shortLabel: '脐周', cx: 120, cy: 124, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-left-flank', label: '左侧腹', shortLabel: '左侧腹', cx: 170, cy: 124, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-rlq', label: '右下腹', shortLabel: '右下腹', cx: 70, cy: 172, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-suprapubic', label: '下腹 / 耻骨上', shortLabel: '耻骨上', cx: 120, cy: 172, rx: 24, ry: 22, view: 'abdomen' },
  { id: 'abd-llq', label: '左下腹', shortLabel: '左下腹', cx: 170, cy: 172, rx: 24, ry: 22, view: 'abdomen' },
] as const

export const UNCLEAR_BODY_REGION_ID: OpenUiPatientBodyRegionId = 'unclear-or-other'
export const UNCLEAR_BODY_REGION_LABEL = '说不清 / 其他位置'
