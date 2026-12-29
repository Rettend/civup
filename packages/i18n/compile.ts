import { compile } from '@inlang/paraglide-js'

await compile({
  project: `${import.meta.dirname}/project.inlang`,
  outdir: `${import.meta.dirname}/src/generated`,
  strategy: ['baseLocale'],
  outputStructure: 'locale-modules',
  emitGitIgnore: false,
  emitPrettierIgnore: false,
  emitReadme: false,
  emitTsDeclarations: true,
})
