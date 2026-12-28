import '@clinmesh/ui/styles.css'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@clinmesh/ui/components/dropdown-menu'
import { Input } from '@clinmesh/ui/components/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'

function UiPrimitivesContractFixture() {
  return (
    <div id="root-surface" className="clinmesh-web-root" data-clinmesh-app="web" data-font-size="standard">
      <div id="buttons-row">
        <Button data-testid="btn-xs" size="xs" type="button">XS</Button>
        <Button data-testid="btn-sm" size="sm" type="button">SM</Button>
        <Button data-testid="btn-default" size="default" type="button">Default</Button>
        <Button data-testid="btn-lg" size="lg" type="button">LG</Button>
      </div>
      <Input aria-label="Chief complaint" data-testid="contract-input" defaultValue="胸痛" />
      <Card data-testid="contract-card">
        <CardHeader>
          <CardTitle>临床卡片</CardTitle>
        </CardHeader>
        <CardContent>
          <Table data-testid="contract-table">
            <TableHeader>
              <TableRow>
                <TableHead>检验项目</TableHead>
                <TableHead>结果</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow>
                <TableCell>高敏肌钙蛋白 I</TableCell>
                <TableCell>0.42 ng/mL</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <DropdownMenu open>
        <DropdownMenuTrigger render={<Button data-testid="contract-menu-trigger" size="sm" type="button">菜单</Button>} />
        <DropdownMenuContent data-testid="contract-menu-content">
          <DropdownMenuItem>设置</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

const mount = document.querySelector('#app')
if (mount === null) throw new Error('Missing #app mount point')
const root = createRoot(mount)
flushSync(() => {
  root.render(<UiPrimitivesContractFixture />)
})

const parsePx = (value: string) => Math.round(Number.parseFloat(value) * 100) / 100
const btnXs = document.querySelector<HTMLElement>('[data-testid="btn-xs"]')!
const btnSm = document.querySelector<HTMLElement>('[data-testid="btn-sm"]')!
const btnDefault = document.querySelector<HTMLElement>('[data-testid="btn-default"]')!
const btnLg = document.querySelector<HTMLElement>('[data-testid="btn-lg"]')!
const input = document.querySelector<HTMLElement>('[data-testid="contract-input"]')!
const card = document.querySelector<HTMLElement>('[data-testid="contract-card"]')!
const table = document.querySelector<HTMLElement>('[data-testid="contract-table"]')!
const menuContent = document.querySelector<HTMLElement>('[data-testid="contract-menu-content"]')!
const cardStyle = getComputedStyle(card)
const tableStyle = getComputedStyle(table)
const menuStyle = getComputedStyle(menuContent)

const metrics = {
  buttonHeightsPx: {
    xs: Math.round(btnXs.getBoundingClientRect().height),
    sm: Math.round(btnSm.getBoundingClientRect().height),
    default: Math.round(btnDefault.getBoundingClientRect().height),
    lg: Math.round(btnLg.getBoundingClientRect().height),
  },
  smallControlRadiusPx: parsePx(getComputedStyle(btnSm).borderTopLeftRadius),
  inputRadiusPx: parsePx(getComputedStyle(input).borderTopLeftRadius),
  cardRadiusPx: parsePx(cardStyle.borderTopLeftRadius),
  cardBoxShadow: cardStyle.boxShadow,
  menuBorderWidthPx: parsePx(menuStyle.borderTopWidth),
  menuBorderColor: menuStyle.borderTopColor,
  menuBoxShadow: menuStyle.boxShadow,
  table: {
    fontSizePx: parsePx(tableStyle.fontSize),
    fontVariantNumeric: tableStyle.fontVariantNumeric,
  },
}

document.title = btoa(JSON.stringify(metrics))
