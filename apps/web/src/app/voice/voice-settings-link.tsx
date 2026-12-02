import { Button } from '@clinmesh/ui/components/button'
import { Link, useRouter } from '@tanstack/react-router'
import { SettingsIcon } from 'lucide-react'

export function VoiceSettingsLinkButton({
  iconClassName = 'size-3.5',
  label,
  testId,
}: {
  iconClassName?: string
  label: string
  testId: string
}): React.JSX.Element {
  const router = useRouter({ warn: false })
  const hasRouter = router !== null && router !== undefined

  return (
    <Button
      data-testid={testId}
      {...(hasRouter ? { render: <Link to="/settings/models" /> } : { type: 'button' as const })}
      size="xs"
      variant="outline"
    >
      <SettingsIcon aria-hidden="true" className={iconClassName} data-icon="inline-start" />
      {label}
    </Button>
  )
}
