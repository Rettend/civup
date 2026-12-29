import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import brand from '../../../config/brand.json'

const root = resolve(import.meta.dirname, '../../..')
const source = resolve(root, 'apps/activity/public', brand.logo.replace(/^\//, ''))
const local = resolve(root, '.local')
await mkdir(local, { recursive: true })
const output = await mkdtemp(resolve(local, 'desktop-icons-'))
async function generate(image: string, icons: string) {
  const task = Bun.spawn(['bun', 'x', '--no-install', 'tauri', 'icon', image, '--output', output], {
    cwd: resolve(root, 'apps/desktop'),
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if ((await task.exited) !== 0) throw new Error('Could not generate the desktop icons.')
  await mkdir(icons, { recursive: true })
  await Promise.all(['icon.ico', 'icon.png'].map(name => copyFile(resolve(output, name), resolve(icons, name))))
}

try {
  const icons = resolve(root, 'apps/desktop/src-tauri/icons')
  await generate(source, icons)
  // CivUp Dev's icon is the same one with red and blue swapped.
  const png = (await Bun.file(resolve(icons, 'icon.png')).bytes()).toBase64()
  const swapped = resolve(output, 'dev.svg')
  await writeFile(
    swapped,
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><filter id="swap"><feColorMatrix values="0 0 1 0 0 0 1 0 0 0 1 0 0 0 0 0 0 0 1 0"/></filter><image filter="url(#swap)" width="512" height="512" href="data:image/png;base64,${png}"/></svg>`,
  )
  await generate(swapped, resolve(icons, 'dev'))
} finally {
  await rm(output, { recursive: true, force: true })
}
