import { resolve } from 'node:path'
import process from 'node:process'
import { checkPlayerCopyFiles } from './player-copy/check.ts'

try {
  const root = resolve(import.meta.dirname, '..')
  const { files, diagnostics } = checkPlayerCopyFiles(root)
  const desktop = ['client', 'components/stats', 'gallery'].map(
    dir => `apps/activity/src/client/${dir}/**/*.{ts,tsx,css}`,
  )
  for (const pattern of [...desktop, 'packages/i18n/messages/*.json']) {
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: root })) {
      // These controls also render in the Discord Activity.
      if (/(?:^|[\\/])(?:MatchActions|GameRecordingSetup|PaceCard)\.tsx$/.test(file)) continue
      const text = await Bun.file(resolve(root, file)).text()
      const offset = text.search(
        /[\u00b7\u2022]|\\(?:u00b7|xB7|u2022|0*b7\b|2022\b)|&(?:middot|bull|#183|#8226|#xb7);/i,
      )
      if (offset < 0) continue
      const line = text.slice(0, offset).split('\n').length
      diagnostics.push({ file, line, column: 1, message: 'Use spacing or a phrase instead of a center dot.' })
    }
  }
  for (const diagnostic of diagnostics)
    console.error(`${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.message}`)
  if (diagnostics.length) process.exitCode = 1
  else console.warn(`Player-copy check passed (${files} source files).`)
} catch (error) {
  console.error('Player-copy check could not finish.', error)
  process.exitCode = 1
}
