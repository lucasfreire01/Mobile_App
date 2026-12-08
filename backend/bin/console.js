import { Ignitor } from '@adonisjs/core/ignitor'

const ignitor = new Ignitor(new URL('../', import.meta.url), { importer: (file) => import(file) })
await ignitor.ace().handle(process.argv.slice(2))
