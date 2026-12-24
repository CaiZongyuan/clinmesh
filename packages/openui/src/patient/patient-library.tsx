import {
  CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
  createClinMeshOpenUiContainerSchemas,
  createClinMeshOpenUiLeafSchemas,
  createClinMeshOpenUiPatientLeafSchemas,
  type OpenUiCalloutTone,
  type OpenUiGap,
  type OpenUiLibraryVersion,
  type OpenUiTone,
} from '@clinmesh/contracts/openui'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Progress } from '@clinmesh/ui/components/progress'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  action,
  createLibrary,
  defineComponent,
  reactive,
  tagSchemaId,
  type Library,
} from '@openuidev/react-lang'
import { AlertTriangleIcon, CheckCircle2Icon, CircleAlertIcon, InfoIcon } from 'lucide-react'
import { z } from 'zod'
import { PatientBodyAtlas } from './body-atlas.tsx'
import {
  PatientChoiceCards,
  PatientConfirmCard,
  PatientConflictResolveCard,
  PatientDocumentUploadCard,
  PatientMedicationCheckCard,
  PatientNumberInputCard,
  PatientScaleSlider,
  PatientTimelinePills,
} from './intake-widgets.tsx'
import { usePrevisitHidePrompt, usePrevisitIntakeAction } from './intake-context.ts'

// Ensure strict CSP compatibility when patient-h5 lazy-loads OpenUI without 'unsafe-eval'.
z.config({ jitless: true })

const GAP_CLASSES: Readonly<Record<OpenUiGap, string>> = {
  xs: 'gap-1.5',
  sm: 'gap-2',
  md: 'gap-3',
  lg: 'gap-4',
}

const TEXT_TONE_CLASSES: Readonly<Record<OpenUiTone, string>> = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  info: 'text-info',
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
}

const BADGE_TONE_MAP: Readonly<Record<OpenUiTone, { variant: 'default' | 'secondary' | 'destructive' | 'outline'; className?: string }>> = {
  default: { variant: 'secondary' },
  muted: { variant: 'outline', className: 'text-muted-foreground' },
  info: { variant: 'outline', className: 'border-info/40 bg-info/10 text-info' },
  success: { variant: 'outline', className: 'border-success/40 bg-success/10 text-success' },
  warning: { variant: 'outline', className: 'border-warning/40 bg-warning/10 text-warning' },
  destructive: { variant: 'destructive' },
}

const CALLOUT_TONE_CLASSES: Readonly<Record<OpenUiCalloutTone, string>> = {
  info: 'border-info/30 bg-info/10 text-foreground',
  success: 'border-success/30 bg-success/10 text-foreground',
  warning: 'border-warning/40 bg-warning/10 text-foreground',
  destructive: 'border-destructive/40 bg-destructive/10 text-destructive',
}

function CalloutToneIcon({ tone }: { tone: OpenUiCalloutTone }): React.JSX.Element {
  switch (tone) {
    case 'success':
      return <CheckCircle2Icon aria-hidden="true" className="size-4 text-success" />
    case 'warning':
      return <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
    case 'destructive':
      return <CircleAlertIcon aria-hidden="true" className="size-4 text-destructive" />
    default:
      return <InfoIcon aria-hidden="true" className="size-4 text-info" />
  }
}

function buildPatientOpenUiLibrary(version: OpenUiLibraryVersion): Library {
  const reactiveHelper = <T extends z.ZodType>(schema: T): T => reactive(schema) as unknown as T
  const leafSchemas = createClinMeshOpenUiLeafSchemas({
    markReactive: reactiveHelper,
    actionSchema: action(),
    version,
  })
  const patientLeafSchemas = createClinMeshOpenUiPatientLeafSchemas()
  const childNodeSchema = z.any()
  tagSchemaId(childNodeSchema, 'Component')
  const containerSchemas = createClinMeshOpenUiContainerSchemas({
    childRef: childNodeSchema,
    markReactive: reactiveHelper,
  })

  const ColComp = defineComponent({
    name: 'Col',
    props: containerSchemas.Col,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Col,
    component: ({ props, renderNode }) => (
      <div className={`flex min-w-0 flex-col ${GAP_CLASSES[props.gap ?? 'md']}`} data-cm-openui-node="Col">
        {renderNode(props.children)}
      </div>
    ),
  })

  const RowComp = defineComponent({
    name: 'Row',
    props: containerSchemas.Row,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Row,
    component: ({ props, renderNode }) => (
      <div
        className={`flex min-w-0 items-center ${props.wrap === false ? 'flex-nowrap' : 'flex-wrap'} ${GAP_CLASSES[props.gap ?? 'sm']}`}
        data-cm-openui-node="Row"
      >
        {renderNode(props.children)}
      </div>
    ),
  })

  const GridComp = defineComponent({
    name: 'Grid',
    props: containerSchemas.Grid,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Grid,
    component: ({ props, renderNode }) => {
      const cols = Math.min(2, Math.max(1, props.columns ?? 2))
      return (
        <div
          className={`grid min-w-0 ${cols === 1 ? 'grid-cols-1' : 'grid-cols-2'} ${GAP_CLASSES[props.gap ?? 'sm']}`}
          data-cm-openui-node="Grid"
        >
          {renderNode(props.children)}
        </div>
      )
    },
  })

  const CardComp = defineComponent({
    name: 'Card',
    props: containerSchemas.Card,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Card,
    component: ({ props, renderNode }) => (
      <Card className="min-w-0 border-border bg-card" data-cm-openui-node="Card" size="sm">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">{props.title}</CardTitle>
          {props.subtitle ? <CardDescription className="text-xs">{props.subtitle}</CardDescription> : null}
        </CardHeader>
        <CardContent className="space-y-2.5">{renderNode(props.children)}</CardContent>
      </Card>
    ),
  })

  const TitleComp = defineComponent({
    name: 'Title',
    props: leafSchemas.Title,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Title,
    component: ({ props }) => (
      <h3 className={props.size === 'lg' ? 'text-base font-semibold text-foreground' : 'text-sm font-semibold text-foreground'}>
        {props.text}
      </h3>
    ),
  })

  const TextComp = defineComponent({
    name: 'Text',
    props: leafSchemas.Text,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Text,
    component: ({ props }) => (
      <p className={`text-sm leading-relaxed whitespace-pre-wrap ${TEXT_TONE_CLASSES[props.tone ?? 'default']}`}>
        {props.text}
      </p>
    ),
  })

  const CaptionComp = defineComponent({
    name: 'Caption',
    props: leafSchemas.Caption,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Caption,
    component: ({ props }) => <p className="text-xs text-muted-foreground">{props.text}</p>,
  })

  const BadgeComp = defineComponent({
    name: 'Badge',
    props: leafSchemas.Badge,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Badge,
    component: ({ props }) => {
      const cfg = BADGE_TONE_MAP[props.tone ?? 'default']
      return <Badge className={cfg.className} variant={cfg.variant}>{props.label}</Badge>
    },
  })

  const DividerComp = defineComponent({
    name: 'Divider',
    props: leafSchemas.Divider,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Divider,
    component: ({ props }) => (
      props.label ? (
        <div className="flex items-center gap-2 py-0.5">
          <Separator className="flex-1" />
          <span className="text-xs text-muted-foreground">{props.label}</span>
          <Separator className="flex-1" />
        </div>
      ) : <Separator />
    ),
  })

  const CalloutComp = defineComponent({
    name: 'Callout',
    props: leafSchemas.Callout,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Callout,
    component: ({ props }) => {
      const tone = props.tone ?? 'info'
      return (
        <Alert className={CALLOUT_TONE_CLASSES[tone]} data-cm-openui-node="Callout">
          <CalloutToneIcon tone={tone} />
          <AlertTitle className="text-xs font-semibold">{props.title}</AlertTitle>
          <AlertDescription className="text-xs leading-relaxed">{props.body}</AlertDescription>
        </Alert>
      )
    },
  })

  const ProgressComp = defineComponent({
    name: 'Progress',
    props: leafSchemas.Progress,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Progress,
    component: ({ props }) => {
      const max = typeof props.max === 'number' && props.max > 0 ? props.max : 100
      const pct = Math.min(100, Math.max(0, Math.round((props.value / max) * 100)))
      return (
        <div className="space-y-1" data-cm-openui-node="Progress">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">{props.label}</span>
            <span className="text-muted-foreground tabular-nums">{props.displayValue ?? `${pct}%`}</span>
          </div>
          <Progress value={pct} />
          {props.helperText ? <div className="text-[11px] text-muted-foreground">{props.helperText}</div> : null}
        </div>
      )
    },
  })

  const KeyValueComp = defineComponent({
    name: 'KeyValue',
    props: leafSchemas.KeyValue,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.KeyValue,
    component: ({ props }) => {
      const items = props.items.slice(0, OPENUI_BUDGETS.maxKeyValueItems)
      return (
        <dl className="grid grid-cols-1 gap-1.5 rounded-lg border border-border bg-muted/20 p-2.5 text-xs" data-cm-openui-node="KeyValue">
          {items.map((item, idx) => (
            <div className="flex items-baseline justify-between gap-2" key={`${item.label}-${idx}`}>
              <dt className="text-muted-foreground">{item.label}</dt>
              <dd className="font-medium text-foreground">
                {item.value === null || item.value === undefined ? '暂无记录' : `${String(item.value)}${item.unit ? ` ${item.unit}` : ''}`}
              </dd>
            </div>
          ))}
        </dl>
      )
    },
  })

  const ListComp = defineComponent({
    name: 'List',
    props: leafSchemas.List,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.List,
    component: ({ props }) => {
      const items = props.items.slice(0, OPENUI_BUDGETS.maxListItems)
      if (items.length === 0) {
        return <p className="text-xs text-muted-foreground">{props.emptyText ?? '暂无条目'}</p>
      }
      return (
        <ul className="space-y-1.5 text-xs" data-cm-openui-node="List">
          {items.map((item, idx) => (
            <li className="rounded-lg border border-border bg-card px-2.5 py-2" key={`${item.title}-${idx}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">{item.title}</span>
                {item.badge ? <Badge variant="secondary">{item.badge}</Badge> : null}
              </div>
              {item.subtitle ? <p className="mt-0.5 text-muted-foreground">{item.subtitle}</p> : null}
            </li>
          ))}
        </ul>
      )
    },
  })

  const BodyAtlasComp = defineComponent({
    name: 'BodyAtlas',
    props: patientLeafSchemas.BodyAtlas,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.BodyAtlas,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      const hidden = usePrevisitHidePrompt()
      return (
        <div>
          {!hidden && props.prompt ? <p className="mb-2 text-sm text-foreground">{props.prompt}</p> : null}
          <PatientBodyAtlas
            defaultView={props.defaultView}
            onSend={onAction && (text => onAction({ kind: 'message', text }))}
          />
        </div>
      )
    },
  })

  const ChoiceCardsComp = defineComponent({
    name: 'ChoiceCards',
    props: patientLeafSchemas.ChoiceCards,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ChoiceCards,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientChoiceCards
          title={props.title}
          options={props.options}
          multi={props.multi}
          submitLabel={props.submitLabel}
          disabled={!onAction}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const TimelinePillsComp = defineComponent({
    name: 'TimelinePills',
    props: patientLeafSchemas.TimelinePills,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.TimelinePills,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientTimelinePills
          title={props.title}
          options={props.options}
          allowExactDate={props.allowExactDate}
          disabled={!onAction}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const ScaleSliderComp = defineComponent({
    name: 'ScaleSlider',
    props: patientLeafSchemas.ScaleSlider,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ScaleSlider,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientScaleSlider
          title={props.title}
          min={props.min}
          max={props.max}
          options={props.options}
          disabled={!onAction}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const NumberInputCardComp = defineComponent({
    name: 'NumberInputCard',
    props: patientLeafSchemas.NumberInputCard,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.NumberInputCard,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientNumberInputCard
          title={props.title}
          unit={props.unit}
          options={props.options}
          disabled={!onAction}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const MedicationCheckCardComp = defineComponent({
    name: 'MedicationCheckCard',
    props: patientLeafSchemas.MedicationCheckCard,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.MedicationCheckCard,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientMedicationCheckCard
          title={props.title}
          prompt={props.prompt}
          records={props.records}
          disabled={!onAction}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const DocumentUploadCardComp = defineComponent({
    name: 'DocumentUploadCard',
    props: patientLeafSchemas.DocumentUploadCard,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.DocumentUploadCard,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientDocumentUploadCard
          title={props.title}
          prompt={props.prompt}
          disabled={!onAction}
          onUpload={onAction && (() => onAction({ kind: 'upload' }))}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const ConflictResolveCardComp = defineComponent({
    name: 'ConflictResolveCard',
    props: patientLeafSchemas.ConflictResolveCard,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ConflictResolveCard,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientConflictResolveCard
          title={props.title}
          previousValue={props.previousValue}
          currentQuote={props.currentQuote}
          options={props.options}
          disabled={!onAction}
          onMessage={onAction && (text => onAction({ kind: 'message', text }))}
        />
      )
    },
  })

  const ConfirmCardComp = defineComponent({
    name: 'ConfirmCard',
    props: patientLeafSchemas.ConfirmCard,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ConfirmCard,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <PatientConfirmCard
          title={props.title}
          summary={props.summary}
          confirmLabel={props.confirmLabel}
          editLabel={props.editLabel}
          disabled={!onAction}
          onConfirm={onAction && (() => onAction({ kind: 'confirm' }))}
          onEdit={onAction && (() => onAction({ kind: 'edit' }))}
        />
      )
    },
  })

  return createLibrary({
    id: `${version}-patient`,
    root: 'Col',
    components: [
      ColComp,
      RowComp,
      GridComp,
      CardComp,
      TitleComp,
      TextComp,
      CaptionComp,
      BadgeComp,
      DividerComp,
      CalloutComp,
      ProgressComp,
      KeyValueComp,
      ListComp,
      BodyAtlasComp,
      ChoiceCardsComp,
      TimelinePillsComp,
      ScaleSliderComp,
      NumberInputCardComp,
      MedicationCheckCardComp,
      DocumentUploadCardComp,
      ConflictResolveCardComp,
      ConfirmCardComp,
    ],
  })
}

const patientLibraryCache = new Map<OpenUiLibraryVersion, Library>()

export function getPatientOpenUiLibrary(
  version: OpenUiLibraryVersion = OPENUI_LIBRARY_VERSION,
): Library {
  let cached = patientLibraryCache.get(version)
  if (cached === undefined) {
    cached = buildPatientOpenUiLibrary(version)
    patientLibraryCache.set(version, cached)
  }
  return cached
}
