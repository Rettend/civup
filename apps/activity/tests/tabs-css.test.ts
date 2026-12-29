import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

const css = readFileSync(resolve('src/client/components/ui/controls.css'), 'utf8')
const rule = (selector: string) => css.split(`\n${selector} {`)[1]!.split('}')[0]!

test('tabs are as wide as their labels and wrap when there is no room', () => {
  expect(rule('.civup-segments')).toContain('flex-wrap: wrap')
  expect(rule('.civup-segment')).toContain('flex: 1 1 auto')
  expect(rule('.civup-segment')).not.toContain('min-width')
})
