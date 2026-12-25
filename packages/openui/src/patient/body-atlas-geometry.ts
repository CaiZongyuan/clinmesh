export const BODY_ATLAS_VIEWS = ['front', 'back', 'abdomen'] as const
export type BodyAtlasView = (typeof BODY_ATLAS_VIEWS)[number]

export interface BodyAtlasRegionMeta {
  readonly id: string
  readonly shortLabel: string
  readonly label: string
  readonly subLabel?: string
  readonly view: BodyAtlasView
}

export interface BodyAtlasRegionGeometry extends BodyAtlasRegionMeta {
  readonly side: 'left' | 'right'
  readonly anchorX: number
  readonly anchorY: number
  readonly elbowX: number
  readonly edgeX: number
  readonly labelY: number
  readonly topClass: string
  readonly path: string
}

export interface AbdomenAtlasRegionGeometry extends BodyAtlasRegionMeta {
  readonly subLabel: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly textX: number
  readonly textY: number
}

// Sculpted 7.5-head symmetric clinical anatomy silhouette (viewBox 0 0 216 364, center x=108)
export const FIGURE_PATH = [
  'M108 9',
  'C119 9 126 16 126 27 C126 35 123 42 119 46 C117 48 115 50 115 53',
  'C115 58 116 62 121 65 C132 68 145 71 153 77 C160 82 164 91 167 104',
  'C170 118 173 132 177 148 C181 163 185 176 189 187',
  'C191 193 190 198 187 200 C184 201 181 198 179 193',
  'C177 189 175 186 174 190 C172 192 170 190 170 185',
  'C168 174 164 160 160 144 C157 132 153 118 149 107',
  'C147 104 146 105 145 109 C143 122 141 137 139 150',
  'C138 159 140 169 143 180 C146 192 146 205 144 220',
  'C142 238 139 254 137 268 C139 282 138 298 135 316',
  'C133 328 131 338 131 345 C132 349 136 352 137 355',
  'C137 358 131 359 124 358 C119 357 117 354 117 349',
  'C117 340 116 326 115 312 C113 296 113 280 114 268',
  'C113 252 112 234 111 215 C110 207 106 207 105 215',
  'C104 234 103 252 102 268 C103 280 103 296 101 312',
  'C100 326 99 340 99 349 C99 354 97 357 92 358',
  'C85 359 79 358 79 355 C80 352 84 349 85 345',
  'C85 338 83 328 81 316 C78 298 77 282 79 268',
  'C77 254 74 238 72 220 C70 205 70 192 73 180',
  'C76 169 78 159 77 150 C75 137 73 122 71 109',
  'C70 105 69 104 67 107 C63 118 59 132 56 144',
  'C52 160 48 174 46 185 C46 190 44 192 42 190',
  'C41 186 39 189 37 193 C35 198 32 201 29 200',
  'C26 198 25 193 27 187 C31 176 35 163 39 148',
  'C43 132 46 118 49 104 C52 91 56 82 63 77',
  'C71 71 84 68 95 65 C100 62 101 58 101 53',
  'C101 50 99 48 97 46 C93 42 90 35 90 27 C90 16 97 9 108 9 Z',
].join(' ')

export const ABDOMEN_TORSO_FILL_PATH = [
  'M30 8 C38 44 46 78 52 114 C56 138 56 154 51 174',
  'C44 198 38 220 39 246 C40 262 44 274 50 286',
  'L116 286 C136 266 184 266 204 286 L270 286',
  'C276 274 280 262 281 246 C282 220 276 198 269 174',
  'C264 154 264 138 268 114 C274 78 282 44 290 8 Z',
].join(' ')

export const ABDOMEN_TORSO_STROKE_PATH = [
  'M30 10 C38 44 46 78 52 114 C56 138 56 154 51 174 C44 198 38 220 39 246 C40 262 44 274 50 284',
  'M290 10 C282 44 274 78 268 114 C264 138 264 154 269 174 C276 198 282 220 281 246 C280 262 276 274 270 284',
  'M116 284 C136 265 184 265 204 284',
].join(' ')

export const ABDOMEN_CAVITY_PATH = [
  'M56 88 Q102 52 160 62 Q218 52 264 88',
  'C260 112 257 134 257 150 C257 170 266 198 267 224',
  'C267 236 260 245 247 250 Q206 264 160 262 Q114 264 73 250',
  'C60 245 53 236 53 224 C54 198 63 170 63 150 C63 134 60 112 56 88 Z',
].join(' ')

export const FRONT_ATLAS_REGIONS: readonly BodyAtlasRegionGeometry[] = [
  { id: 'head', shortLabel: '头面部', label: '头面部', view: 'front', side: 'left', anchorX: 108, anchorY: 30, elbowX: 56, edgeX: 0, labelY: 32, topClass: 'top-[8.79%]', path: 'M86 6 H130 V50 H86 Z' },
  { id: 'neck', shortLabel: '颈部 / 咽喉', label: '颈部 / 咽喉', view: 'front', side: 'right', anchorX: 108, anchorY: 60, elbowX: 158, edgeX: 216, labelY: 56, topClass: 'top-[15.38%]', path: 'M94 50 H122 L126 73 Q108 77 90 73 Z' },
  { id: 'chest_right', shortLabel: '右侧胸部', label: '右侧胸部', view: 'front', side: 'left', anchorX: 86, anchorY: 100, elbowX: 52, edgeX: 0, labelY: 92, topClass: 'top-[25.27%]', path: 'M69 73 Q84 71 98 76 L98 123 Q82 125 69 117 Z' },
  { id: 'chest_center', shortLabel: '胸骨后', label: '胸骨后 / 心前区', view: 'front', side: 'right', anchorX: 108, anchorY: 101, elbowX: 162, edgeX: 216, labelY: 102, topClass: 'top-[28.02%]', path: 'M98 74 Q108 72 118 74 L120 122 Q108 126 96 122 Z' },
  { id: 'chest_left', shortLabel: '左侧心前区', label: '左侧心前区', view: 'front', side: 'right', anchorX: 129, anchorY: 103, elbowX: 166, edgeX: 216, labelY: 148, topClass: 'top-[40.66%]', path: 'M118 76 Q132 71 147 73 L147 117 Q134 125 118 123 Z' },
  { id: 'upper_abd', shortLabel: '上腹部', label: '上腹部（胃/肝胆）', view: 'front', side: 'left', anchorX: 108, anchorY: 145, elbowX: 54, edgeX: 0, labelY: 144, topClass: 'top-[39.56%]', path: 'M68 124 Q108 117 148 124 L145 163 Q108 167 71 163 Z' },
  { id: 'right_arm', shortLabel: '右臂 / 右手', label: '右肩 / 右臂 / 右手', view: 'front', side: 'left', anchorX: 39, anchorY: 174, elbowX: 22, edgeX: 0, labelY: 196, topClass: 'top-[53.85%]', path: 'M18 72 H69 L69 112 L54 206 H18 Z' },
  { id: 'left_arm', shortLabel: '左臂 / 左手', label: '左肩 / 左臂 / 左手', view: 'front', side: 'right', anchorX: 177, anchorY: 174, elbowX: 194, edgeX: 216, labelY: 196, topClass: 'top-[53.85%]', path: 'M147 72 H198 V206 H162 L147 112 Z' },
  { id: 'lower_abd', shortLabel: '下腹部', label: '下腹部 / 盆腔', view: 'front', side: 'right', anchorX: 108, anchorY: 186, elbowX: 164, edgeX: 216, labelY: 244, topClass: 'top-[67.03%]', path: 'M68 164 Q108 168 148 164 L152 208 Q108 218 64 208 Z' },
  { id: 'legs', shortLabel: '双下肢 / 踝', label: '双下肢 / 脚踝', view: 'front', side: 'left', anchorX: 90, anchorY: 278, elbowX: 52, edgeX: 0, labelY: 278, topClass: 'top-[76.37%]', path: 'M66 210 H150 V362 H66 Z' },
] as const

export const BACK_ATLAS_REGIONS: readonly BodyAtlasRegionGeometry[] = [
  { id: 'occiput', shortLabel: '后脑 / 后颈', label: '后脑 / 后颈', view: 'back', side: 'left', anchorX: 108, anchorY: 38, elbowX: 56, edgeX: 0, labelY: 42, topClass: 'top-[11.54%]', path: 'M86 6 H130 V72 H86 Z' },
  { id: 'left_shoulder_back', shortLabel: '左肩背部', label: '左肩背部', view: 'back', side: 'left', anchorX: 85, anchorY: 102, elbowX: 50, edgeX: 0, labelY: 106, topClass: 'top-[29.12%]', path: 'M56 72 Q82 69 98 76 L98 134 Q78 136 62 128 Z' },
  { id: 'mid_back', shortLabel: '后背正中', label: '肩胛间 / 后背正中', view: 'back', side: 'right', anchorX: 108, anchorY: 106, elbowX: 164, edgeX: 216, labelY: 106, topClass: 'top-[29.12%]', path: 'M98 74 H118 L120 144 Q108 148 96 144 Z' },
  { id: 'right_shoulder_back', shortLabel: '右肩背部', label: '右肩背部', view: 'back', side: 'right', anchorX: 131, anchorY: 102, elbowX: 166, edgeX: 216, labelY: 158, topClass: 'top-[43.41%]', path: 'M118 76 Q134 69 160 72 L154 128 Q138 136 118 134 Z' },
  { id: 'lumbar', shortLabel: '双侧腰背', label: '双侧腰背部', view: 'back', side: 'left', anchorX: 108, anchorY: 170, elbowX: 54, edgeX: 0, labelY: 174, topClass: 'top-[47.80%]', path: 'M66 142 Q108 138 150 142 L150 202 Q108 210 66 202 Z' },
  { id: 'posterior_legs', shortLabel: '臀 / 腿后侧', label: '臀部 / 下肢后侧', view: 'back', side: 'right', anchorX: 126, anchorY: 248, elbowX: 164, edgeX: 216, labelY: 248, topClass: 'top-[68.13%]', path: 'M66 204 H150 V362 H66 Z' },
] as const

export const ABDOMEN_ATLAS_REGIONS: readonly AbdomenAtlasRegionGeometry[] = [
  { id: 'ruq', shortLabel: '右上腹', label: '右上腹', subLabel: '肝胆区', view: 'abdomen', x: 42, y: 46, width: 82, height: 82, textX: 92, textY: 101 },
  { id: 'epigastric', shortLabel: '上腹正中', label: '上腹正中', subLabel: '心窝 / 胃', view: 'abdomen', x: 124, y: 46, width: 72, height: 82, textX: 160, textY: 97 },
  { id: 'luq', shortLabel: '左上腹', label: '左上腹', subLabel: '胃脾区', view: 'abdomen', x: 196, y: 46, width: 82, height: 82, textX: 228, textY: 101 },
  { id: 'right_flank', shortLabel: '右侧腹', label: '右侧腹', subLabel: '右腰腹', view: 'abdomen', x: 42, y: 128, width: 82, height: 64, textX: 93, textY: 160 },
  { id: 'umbilical', shortLabel: '肚脐周围', label: '肚脐周围', subLabel: '脐周', view: 'abdomen', x: 124, y: 128, width: 72, height: 64, textX: 160, textY: 160 },
  { id: 'left_flank', shortLabel: '左侧腹', label: '左侧腹', subLabel: '左腰腹', view: 'abdomen', x: 196, y: 128, width: 82, height: 64, textX: 227, textY: 160 },
  { id: 'rlq', shortLabel: '右下腹', label: '右下腹', subLabel: '阑尾区', view: 'abdomen', x: 42, y: 192, width: 82, height: 78, textX: 93, textY: 222 },
  { id: 'suprapubic', shortLabel: '下腹正中', label: '下腹正中', subLabel: '小腹', view: 'abdomen', x: 124, y: 192, width: 72, height: 78, textX: 160, textY: 224 },
  { id: 'llq', shortLabel: '左下腹', label: '左下腹', subLabel: '左下结肠', view: 'abdomen', x: 196, y: 192, width: 82, height: 78, textX: 227, textY: 222 },
] as const

const BODY_ATLAS_LABEL_MAP = new Map<string, string>([
  ...FRONT_ATLAS_REGIONS.map(part => [part.id, part.label] as const),
  ...BACK_ATLAS_REGIONS.map(part => [part.id, part.label] as const),
  ...ABDOMEN_ATLAS_REGIONS.map(part => [part.id, part.label] as const),
])

export function resolveBodyAtlasPartLabels(ids: readonly string[]): string[] {
  return ids.map(id => BODY_ATLAS_LABEL_MAP.get(id) ?? id)
}
