import { parseArgs } from 'node:util'
import { getActivityFeatures, setActivityFeatures } from '../src/services/activity/features.ts'
import { createMaintenanceBindings, createMaintenanceClient } from './maintenance-cloudflare.ts'

const usage = 'Usage: bun apps/bot/scripts/activity-features.ts <status|on|off> --target <name> <--local|--remote>'
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    target: { type: 'string' },
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(usage)
} else {
  const [command] = positionals
  if (
    positionals.length !== 1 ||
    (command !== 'status' && command !== 'on' && command !== 'off') ||
    !values.target ||
    Boolean(values.local) === Boolean(values.remote)
  ) {
    throw new Error(usage)
  }
  const location = values.local ? 'local' : 'remote'
  const { client, selection } = createMaintenanceClient({ target: values.target }, location)
  const { kv } = createMaintenanceBindings(client)
  if (command !== 'status') await setActivityFeatures(kv, command === 'on')
  const enabled = command === 'status' ? await getActivityFeatures(kv) : command === 'on'
  console.log(`New Discord Activity features: ${enabled ? 'on' : 'off'} (${selection.target}, ${location})`)
}
