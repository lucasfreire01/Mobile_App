import { Ignitor } from '@adonisjs/core/ignitor'
import { configure, processCLIArgs, run } from '@japa/runner'

const ignitor = new Ignitor(new URL('../', import.meta.url), {
  importer: (file) => import(file),
})

await ignitor.testRunner().run(async (app) => {
  const { plugins, runnerHooks, configureSuite } = await import('../tests/bootstrap.js')
  processCLIArgs(process.argv.slice(2))
  configure({
    ...app.rcFile.tests,
    plugins,
    setup: runnerHooks.setup,
    teardown: [...runnerHooks.teardown, () => app.terminate()],
    configureSuite,
  })
  await run()
})
