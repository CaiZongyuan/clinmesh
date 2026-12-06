import type { SessionContext } from '@clinmesh/contracts/his'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ClinicalBenchmarkStudio } from './benchmarks/index.ts'
import { SyntheticPatientLibrary } from './synthetic-patient-library.tsx'
import { VirtualPatientStudio } from './virtual-patients/index.ts'

export function ScenarioDataWorkspace({
  locale,
  session,
}: {
  locale: WorkspaceLocale
  session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [workspaceView, setWorkspaceView] = useState<'benchmarks' | 'classic' | 'virtual-patients'>('classic')

  return (
    <Tabs
      className="flex flex-1 flex-col gap-0"
      onValueChange={(value) => {
        if (value === 'classic' || value === 'virtual-patients' || value === 'benchmarks') {
          setWorkspaceView(value)
        }
      }}
      value={workspaceView}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2">
        <TabsList>
          <TabsTrigger value="classic">
            {zh ? '合成患者库与准备' : 'Synthetic Patient Library'}
          </TabsTrigger>
          <TabsTrigger value="virtual-patients">
            {zh ? '虚拟患者管理工作台' : 'Virtual Patient Studio'}
          </TabsTrigger>
          <TabsTrigger value="benchmarks">
            {zh ? '协作评测与回归' : 'Benchmarks & Skill Regression'}
          </TabsTrigger>
        </TabsList>
      </div>

      <TabsContent className="m-0 flex-1" value="classic">
        {workspaceView === 'classic' ? (
          <SyntheticPatientLibrary locale={locale} session={session} />
        ) : null}
      </TabsContent>

      <TabsContent className="m-0 flex-1" value="virtual-patients">
        {workspaceView === 'virtual-patients' ? (
          <VirtualPatientStudio
            locale={locale}
            onOpenClassicPreparation={() => setWorkspaceView('classic')}
            session={session}
          />
        ) : null}
      </TabsContent>

      <TabsContent className="m-0 flex-1" value="benchmarks">
        {workspaceView === 'benchmarks' ? (
          <ClinicalBenchmarkStudio locale={locale} session={session} />
        ) : null}
      </TabsContent>
    </Tabs>
  )
}
