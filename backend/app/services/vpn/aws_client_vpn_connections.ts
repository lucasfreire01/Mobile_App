import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
export type Endpoint = { id: string; region: string }
export type ReadConnections = (endpoint: Endpoint, signal?: AbortSignal) => Promise<unknown>

export async function readConnections({ id, region }: Endpoint, signal?: AbortSignal, timeout = 10_000): Promise<unknown> {
  const { stdout } = await run(
    'aws',
    [
      'ec2',
      'describe-client-vpn-connections',
      '--client-vpn-endpoint-id',
      id,
      '--region',
      region,
      '--output',
      'json',
      '--no-cli-pager',
      '--no-cli-auto-prompt',
      '--query',
      '{Connections:Connections[].{ClientVpnEndpointId:ClientVpnEndpointId,CommonName:CommonName,ClientIp:ClientIp,Status:Status.Code},NextToken:NextToken}',
    ],
    { signal, timeout, maxBuffer: 2 * 1024 * 1024 }
  )
  return JSON.parse(stdout)
}
