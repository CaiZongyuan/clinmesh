import {
  PREVISIT_ABDOMEN_9_BODY_PARTS,
  PREVISIT_BACK_BODY_PARTS,
  PREVISIT_FRONT_BODY_PARTS,
  type PrevisitBodyPartMeta,
} from '@clinmesh/contracts/previsit-visual-catalog'

export interface BodyAtlasRegionGeometry extends PrevisitBodyPartMeta {
  readonly side: 'left' | 'right'
  readonly anchorX: number
  readonly anchorY: number
  readonly elbowX: number
  readonly edgeX: number
  readonly labelY: number
  readonly path: string
}

export interface AbdomenAtlasRegionGeometry extends PrevisitBodyPartMeta {
  readonly subLabel: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly textX: number
  readonly textY: number
}

const FRONT_COORDS: Readonly<Record<string, Omit<BodyAtlasRegionGeometry, keyof PrevisitBodyPartMeta>>> = {
  head: { side: 'left', anchorX: 108, anchorY: 30, elbowX: 56, edgeX: 0, labelY: 32, path: 'M86 6 H130 V50 H86 Z' },
  neck: { side: 'right', anchorX: 108, anchorY: 60, elbowX: 158, edgeX: 216, labelY: 56, path: 'M94 50 H122 L126 73 Q108 77 90 73 Z' },
  chest_right: { side: 'left', anchorX: 86, anchorY: 100, elbowX: 52, edgeX: 0, labelY: 92, path: 'M69 73 Q84 71 98 76 L98 123 Q82 125 69 117 Z' },
  chest_center: { side: 'right', anchorX: 108, anchorY: 101, elbowX: 162, edgeX: 216, labelY: 102, path: 'M98 74 Q108 72 118 74 L120 122 Q108 126 96 122 Z' },
  chest_left: { side: 'right', anchorX: 129, anchorY: 103, elbowX: 166, edgeX: 216, labelY: 148, path: 'M118 76 Q132 71 147 73 L147 117 Q134 125 118 123 Z' },
  upper_abd: { side: 'left', anchorX: 108, anchorY: 145, elbowX: 54, edgeX: 0, labelY: 144, path: 'M68 124 Q108 117 148 124 L145 163 Q108 167 71 163 Z' },
  right_arm: { side: 'left', anchorX: 39, anchorY: 174, elbowX: 22, edgeX: 0, labelY: 196, path: 'M18 72 H69 L69 112 L54 206 H18 Z' },
  left_arm: { side: 'right', anchorX: 177, anchorY: 174, elbowX: 194, edgeX: 216, labelY: 196, path: 'M147 72 H198 V206 H162 L147 112 Z' },
  lower_abd: { side: 'right', anchorX: 108, anchorY: 186, elbowX: 164, edgeX: 216, labelY: 244, path: 'M68 164 Q108 168 148 164 L152 208 Q108 218 64 208 Z' },
  legs: { side: 'left', anchorX: 90, anchorY: 278, elbowX: 52, edgeX: 0, labelY: 278, path: 'M66 210 H150 V362 H66 Z' },
}

const BACK_COORDS: Readonly<Record<string, Omit<BodyAtlasRegionGeometry, keyof PrevisitBodyPartMeta>>> = {
  occiput: { side: 'left', anchorX: 108, anchorY: 38, elbowX: 56, edgeX: 0, labelY: 42, path: 'M86 6 H130 V72 H86 Z' },
  left_shoulder_back: { side: 'left', anchorX: 85, anchorY: 102, elbowX: 50, edgeX: 0, labelY: 106, path: 'M56 72 Q82 69 98 76 L98 134 Q78 136 62 128 Z' },
  mid_back: { side: 'right', anchorX: 108, anchorY: 106, elbowX: 164, edgeX: 216, labelY: 106, path: 'M98 74 H118 L120 144 Q108 148 96 144 Z' },
  right_shoulder_back: { side: 'right', anchorX: 131, anchorY: 102, elbowX: 166, edgeX: 216, labelY: 158, path: 'M118 76 Q134 69 160 72 L154 128 Q138 136 118 134 Z' },
  lumbar: { side: 'left', anchorX: 108, anchorY: 170, elbowX: 54, edgeX: 0, labelY: 174, path: 'M66 142 Q108 138 150 142 L150 202 Q108 210 66 202 Z' },
  posterior_legs: { side: 'right', anchorX: 126, anchorY: 248, elbowX: 164, edgeX: 216, labelY: 248, path: 'M66 204 H150 V362 H66 Z' },
}

const ABDOMEN_COORDS: Readonly<Record<string, Omit<AbdomenAtlasRegionGeometry, keyof PrevisitBodyPartMeta | 'subLabel'>>> = {
  ruq: { x: 42, y: 46, width: 82, height: 82, textX: 92, textY: 101 },
  epigastric: { x: 124, y: 46, width: 72, height: 82, textX: 160, textY: 97 },
  luq: { x: 196, y: 46, width: 82, height: 82, textX: 228, textY: 101 },
  right_flank: { x: 42, y: 128, width: 82, height: 64, textX: 93, textY: 160 },
  umbilical: { x: 124, y: 128, width: 72, height: 64, textX: 160, textY: 160 },
  left_flank: { x: 196, y: 128, width: 82, height: 64, textX: 227, textY: 160 },
  rlq: { x: 42, y: 192, width: 82, height: 78, textX: 93, textY: 222 },
  suprapubic: { x: 124, y: 192, width: 72, height: 78, textX: 160, textY: 224 },
  llq: { x: 196, y: 192, width: 82, height: 78, textX: 227, textY: 222 },
}

export const FRONT_ATLAS_REGIONS: readonly BodyAtlasRegionGeometry[] = PREVISIT_FRONT_BODY_PARTS.map(part => ({
  ...part,
  ...FRONT_COORDS[part.id]!,
}))

export const BACK_ATLAS_REGIONS: readonly BodyAtlasRegionGeometry[] = PREVISIT_BACK_BODY_PARTS.map(part => ({
  ...part,
  ...BACK_COORDS[part.id]!,
}))

export const ABDOMEN_ATLAS_REGIONS: readonly AbdomenAtlasRegionGeometry[] = PREVISIT_ABDOMEN_9_BODY_PARTS.map(part => ({
  ...part,
  subLabel: part.subLabel ?? '',
  ...ABDOMEN_COORDS[part.id]!,
}))
