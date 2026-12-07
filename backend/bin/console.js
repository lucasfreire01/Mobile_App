import { Ignitor } from '@adonisjs/core/ignitor'

const ignitor = new Ignitor(new URL('../', import.meta.url))
await ignitor.ace().handle(process.argv.slice(2))
