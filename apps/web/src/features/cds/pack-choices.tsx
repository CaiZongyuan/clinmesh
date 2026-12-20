import type { DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import { RadioGroup, RadioGroupItem } from '@clinmesh/ui/components/radio-group'

export default function PackChoices({ entries, onChange, value }: {
  entries: DiseasePackRuntimeEntry[]
  onChange: (value: string | null) => void
  value: string
}) {
  return <RadioGroup className="flex flex-col gap-1.5" name="disease-pack-add" onValueChange={onChange} value={value}>
    {entries.map(entry => <label className="flex items-center gap-1.5" key={entry.packId}>
      <RadioGroupItem aria-label={entry.titleZh} value={entry.packId} />{entry.titleZh}
    </label>)}
  </RadioGroup>
}
