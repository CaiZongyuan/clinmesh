import type { OpenUiPatientBodyRegionId } from '@clinmesh/contracts/openui'
import { createContext, useContext } from 'react'

export type PrevisitIntakeAction =
  | {
      readonly kind: 'body-regions'
      readonly regionIds: readonly OpenUiPatientBodyRegionId[]
      readonly labels: readonly string[]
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

export function usePrevisitIntakeAction(): PrevisitIntakeActionHandler | undefined {
  return useContext(PrevisitIntakeActionContext)
}

export interface PatientBodyRegionMeta {
  readonly id: OpenUiPatientBodyRegionId
  readonly label: string
  readonly shortLabel: string
  readonly cx: number
  readonly cy: number
  readonly rx: number
  readonly ry: number
  readonly view: 'front' | 'back'
}

export const PATIENT_BODY_REGIONS: readonly PatientBodyRegionMeta[] = [
  { id: 'head', label: '头部', shortLabel: '头部', cx: 120, cy: 36, rx: 18, ry: 20, view: 'front' },
  { id: 'neck-jaw', label: '颈部 / 下颌', shortLabel: '颈颌', cx: 120, cy: 64, rx: 14, ry: 10, view: 'front' },
  { id: 'chest-center', label: '胸骨后 / 胸口正中', shortLabel: '胸骨后', cx: 120, cy: 104, rx: 17, ry: 20, view: 'front' },
  { id: 'chest-left', label: '左胸 / 心前区', shortLabel: '左胸', cx: 146, cy: 104, rx: 16, ry: 18, view: 'front' },
  { id: 'chest-right', label: '右胸', shortLabel: '右胸', cx: 94, cy: 104, rx: 16, ry: 18, view: 'front' },
  { id: 'left-arm-shoulder', label: '左肩 / 左臂内侧', shortLabel: '左肩臂', cx: 176, cy: 118, rx: 14, ry: 34, view: 'front' },
  { id: 'epigastric', label: '上腹 / 剑突下', shortLabel: '上腹', cx: 120, cy: 142, rx: 22, ry: 15, view: 'front' },
  { id: 'abdomen', label: '中下腹', shortLabel: '腹部', cx: 120, cy: 176, rx: 26, ry: 20, view: 'front' },
  { id: 'back-interscapular', label: '肩胛间 / 背部放射', shortLabel: '背部', cx: 120, cy: 108, rx: 28, ry: 22, view: 'back' },
] as const
