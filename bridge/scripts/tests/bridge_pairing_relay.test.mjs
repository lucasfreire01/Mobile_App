import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  BridgePairingRelay,
  buildSshMacVerificationScript,
  prepareBridgeInstallation,
  redactEnrollmentSecret,
  trustedGatewayKeys,
  selectGatewayKeys,
} from '../bridge_pairing_relay.ts'

const device = { ip: '10.43.0.126', mac: '00:16:16:2b:c7:26' }
const enrollmentCode = 'T'.repeat(43)
const bridgeToken = 'B'.repeat(43)
const sessionId = '12345678-1234-1234-1234-123456789abc'

function fixture({ missing = false, failSubmit = false, failReceipt = false } = {}) {
  const calls = []
  const submitted = []
  const events = []
  let receipts = 0
  const relay = new BridgePairingRelay('https://backend.example/api/v1', {
    identity: { bridgeId: sessionId, token: 'P'.repeat(43) },
    onEvent: (event) => events.push(event),
    submit: async (target, code) => {
      submitted.push({ target, code })
      if (failSubmit) throw new Error('Host identity unknown')
    },
    fetch: async (url, options) => {
      calls.push({ url, options })
      assert.equal(options.redirect, 'error')
      if (url.endsWith('/gateway-bridge-sessions')) {
        assert.equal(options.headers.Authorization, `Bearer ${'P'.repeat(43)}`)
        assert.equal(JSON.parse(options.body).bridgeId, sessionId)
        return Response.json({ sessionId, expiresAt: Date.now() + 60_000, bridgeToken })
      }
      assert.equal(options.headers.Authorization, `Bearer ${bridgeToken}`)
      if (url.endsWith('/poll')) return Response.json({ status: 'approved', gatewayMac: missing ? '00:11:22:33:44:55' : device.mac, enrollmentCode })
      receipts++
      if (failReceipt && receipts === 1) throw new Error('Connection lost')
      return Response.json({ status: JSON.parse(options.body).outcome })
    },
  })
  return { relay, calls, submitted, events }
}

test('requires HTTPS and refuses credentials, query strings, and arbitrary API paths', () => {
  for (const url of ['http://backend.example', 'https://user:password@backend.example', 'https://backend.example/?token=x', 'https://backend.example/other']) {
    assert.throws(() => new BridgePairingRelay(url, { onConfirmation() {}, onEvent() {} }))
  }
})

test('discovery exposes only public session metadata and delivers to the selected device', async () => {
  const f = fixture()
  await f.relay.tick([device])
  assert.deepEqual(Object.keys(f.relay.publicSession()).sort(), ['expiresAt', 'sessionId'])
  assert.equal(JSON.stringify(f.relay.publicSession()).includes(bridgeToken), false)
  await f.relay.tick([device])
  assert.deepEqual(f.submitted, [{ target: device, code: enrollmentCode }])
  assert.deepEqual(f.events, ['submitted'])
  const results = f.calls.filter(call => call.url.endsWith('/result'))
  assert.equal(results.length, 1)
  assert.equal(results[0].options.body, JSON.stringify({ outcome: 'submitted' }))
  assert.ok(f.calls.at(-1).url.endsWith('/gateway-bridge-sessions'))
})

test('retries a lost receipt without submitting the code to the device again', async () => {
  const f = fixture({ failReceipt: true })
  await f.relay.tick([device])
  await f.relay.tick([device])
  await f.relay.tick([device])
  assert.equal(f.submitted.length, 1)
  assert.equal(f.calls.filter((call) => call.url.endsWith('/result')).length, 2)
})

test('missing device or failed SSH identity reports failure instead of claiming success', async () => {
  for (const config of [{ missing: true }, { failSubmit: true }]) {
    const f = fixture(config)
    await f.relay.tick([device])
    await f.relay.tick([device])
    assert.deepEqual(f.events, ['failed'])
    const receipt = f.calls.find((call) => call.url.endsWith('/result'))
    assert.equal(receipt.options.body, JSON.stringify({ outcome: 'failed' }))
    assert.ok(f.relay.publicSession(), 'Failure must renew before the tick returns')
    assert.equal(f.calls.filter((call) => call.url.endsWith('/gateway-bridge-sessions')).length, 2)
  }
})

test('matches trusted public keys across changed IPs, respects revocation and skips CA entries', () => {
  const scanned = '10.43.0.126 ssh-ed25519 AAAA\n10.43.0.126 ssh-rsa BBBB\n'
  assert.deepEqual(trustedGatewayKeys(scanned, '|1|hashed-host ssh-ed25519 AAAA'), ['ssh-ed25519 AAAA'])
  assert.deepEqual(trustedGatewayKeys(scanned, 'old ssh-ed25519 AAAA\n@revoked old ssh-ed25519 AAAA'), [])
  assert.deepEqual(trustedGatewayKeys(scanned, '@cert-authority old ssh-rsa BBBB'), [])
  assert.deepEqual(trustedGatewayKeys(scanned, 'old ssh-ed25519 OTHER'), [])
})

test('real CGI reports JSON acceptance and explicit errors without echoing the code', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'saganexus-cgi-test-'))
  try {
    await mkdir(join(directory, 'etc/saganexus'), { recursive: true })
    await writeFile(join(directory, 'etc/saganexus/bootstrap.conf'), "API_URL='https://backend.example'\nCA_BUNDLE='/unused'\n")
    const source = await readFile(new URL('../browan_package/enroll.cgi', import.meta.url), 'utf8')
    const script = source.replaceAll('/etc/saganexus/', `${directory}/etc/saganexus/`).replace('/usr/sbin/saganexus-enrollment-agent', '/bin/true')
    const path = join(directory, 'enroll.cgi')
    await writeFile(path, script)
    const env = { ...process.env, REQUEST_METHOD: 'POST', HTTPS: 'on', HTTP_HOST: 'localhost', HTTP_ACCEPT: 'application/json', CONTENT_LENGTH: '48', QUERY_STRING: '', HTTP_ORIGIN: '' }
    const accepted = spawnSync('sh', [path], { env, input: `code=${enrollmentCode}`, encoding: 'utf8' })
    assert.equal(accepted.status, 0)
    assert.match(accepted.stdout, /"accepted":true/)
    assert.equal(accepted.stdout.includes(enrollmentCode), false)
    const duplicate = spawnSync('sh', [path], { env, input: `code=${enrollmentCode}`, encoding: 'utf8' })
    assert.match(duplicate.stdout, /Status: 400/)
    assert.match(duplicate.stdout, /"accepted":false/)
    const insecure = spawnSync('sh', [path], { env: { ...env, HTTPS: '', SERVER_PORT: '80' }, input: `code=${enrollmentCode}`, encoding: 'utf8' })
    assert.match(insecure.stdout, /HTTPS is required/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})


test('installation persists its PC credential before network activation and removes the one-time grant', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'saganexus-activation-test-'))
  const path = join(directory, 'bridge.json')
  try {
    const grant = 'G'.repeat(43)
    await writeFile(path, JSON.stringify({ apiUrl: 'https://backend.example', bridgeId: sessionId, installationToken: grant }))
    const result = await prepareBridgeInstallation(path, async (url, options) => {
      const stored = JSON.parse(await readFile(path, 'utf8'))
      assert.match(stored.bridgeToken, /^[A-Za-z0-9_-]{43}$/)
      assert.equal(JSON.parse(options.body).bridgeToken, stored.bridgeToken)
      assert.equal(options.headers.Authorization, `Bearer ${grant}`)
      assert.equal(options.redirect, 'error')
      assert.equal(url.includes(grant), false)
      return Response.json({ bridgeId: sessionId, expiresAt: Date.now() + 60_000 }, { status: 201 })
    })
    const stored = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(result.identity.token, stored.bridgeToken)
    assert.equal(Object.hasOwn(stored, 'installationToken'), false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('lost activation response recovers with the same durable credential without using the grant twice', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'saganexus-activation-test-'))
  const path = join(directory, 'bridge.json')
  try {
    await writeFile(path, JSON.stringify({ apiUrl: 'https://backend.example', bridgeId: sessionId, installationToken: 'G'.repeat(43) }))
    let retainedToken
    await assert.rejects(() => prepareBridgeInstallation(path, async (_url, options) => {
      retainedToken = JSON.parse(options.body).bridgeToken
      throw new Error('Response lost after server activation')
    }))
    const result = await prepareBridgeInstallation(path, async (_url, options) => {
      assert.equal(options.headers.Authorization, `Bearer ${retainedToken}`)
      assert.equal(JSON.parse(options.body).bridgeToken, retainedToken)
      return Response.json({ bridgeId: sessionId, expiresAt: Date.now() + 60_000 }, { status: 201 })
    })
    assert.equal(result.identity.token, retainedToken)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a bridge without installation identity publishes no session and never contacts the backend', async () => {
  const events = []
  const relay = new BridgePairingRelay('https://backend.example', {
    onEvent: (event) => events.push(event),
    fetch: async () => { assert.fail('No request allowed without installation credentials') },
  })
  await relay.tick([device])
  assert.equal(relay.publicSession(), undefined)
  assert.deepEqual(events, ['unavailable'])
})

test('SSH MAC verification script matches any active physical Ethernet interface and rejects mismatches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'saganexus-mac-script-'))
  try {
    const netDir = join(directory, 'sys/class/net')
    await mkdir(join(netDir, 'lo'), { recursive: true })
    await mkdir(join(netDir, 'wlan0/device'), { recursive: true })
    await mkdir(join(netDir, 'wlan0/wireless'), { recursive: true })
    await writeFile(join(netDir, 'wlan0/carrier'), '1\n')
    await writeFile(join(netDir, 'wlan0/address'), `${device.mac}\n`)

    await mkdir(join(netDir, 'eth1/device'), { recursive: true })
    await writeFile(join(netDir, 'eth1/carrier'), '0\n')
    await writeFile(join(netDir, 'eth1/address'), `${device.mac}\n`)

    await mkdir(join(netDir, 'enp0s3/device'), { recursive: true })
    await writeFile(join(netDir, 'enp0s3/carrier'), '1\n')
    await writeFile(join(netDir, 'enp0s3/address'), '00:16:16:2B:C7:26\n')

    const script = buildSshMacVerificationScript().replaceAll('/sys/class/net/', `${netDir}/`)
    const ok = spawnSync('sh', ['-c', script], { input: `${device.mac}\n`, encoding: 'utf8' })
    assert.equal(ok.status, 0)
    assert.match(ok.stdout, /SSH_KEY_OK/)

    const mismatch = spawnSync('sh', ['-c', script], { input: '00:11:22:33:44:55\n', encoding: 'utf8' })
    assert.equal(mismatch.status, 41)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('pairing failure diagnostics keep HTTP details and never leak enrollment codes', async (t) => {
  const secret = 'SecretEnrollmentCodeValue1234567890ABCDEFGH'
  const redacted = redactEnrollmentSecret(`HTTP 400: code=${secret} invalid`, secret)
  assert.equal(redacted.includes(secret), false)
  assert.match(redacted, /HTTP 400/)

  const warnings = []
  t.mock.method(console, 'warn', (message) => warnings.push(String(message)))
  const relay = new BridgePairingRelay('https://backend.example/api/v1', {
    identity: { bridgeId: sessionId, token: 'P'.repeat(43) },
    onEvent() {},
    submit: async (_target, code) => {
      throw new Error(`O gateway 10.42.0.2 recusou o enrollment (HTTP 400): code=${code} Enrollment is already in progress.`)
    },
    fetch: async (url) => {
      if (url.endsWith('/gateway-bridge-sessions')) {
        return Response.json({ sessionId, expiresAt: Date.now() + 60_000, bridgeToken })
      }
      if (url.endsWith('/poll')) {
        return Response.json({ status: 'approved', gatewayMac: device.mac, enrollmentCode })
      }
      return Response.json({ status: 'failed' })
    },
  })
  await relay.tick([device])
  await relay.tick([device])
  assert.ok(warnings.some((line) => line.includes('Enrollment is already in progress.')))
  assert.equal(warnings.some((line) => line.includes(enrollmentCode)), false)
})

test('both CGI variants install real encoded SSH keys without duplicate or injected lines', async () => {
  for (const variant of ['enroll.cgi', 'enroll.cgi.compat']) {
    const directory = await mkdtemp(join(tmpdir(), 'saganexus-real-key-'))
    try {
      const conf = join(directory, 'etc/saganexus')
      const ssh = join(directory, 'root/.ssh')
      await mkdir(conf, { recursive: true })
      await mkdir(ssh, { recursive: true })
      await writeFile(join(conf, 'bootstrap.conf'), "API_URL='https://backend.example'\nCA_BUNDLE='/unused'\n")
      const path = join(directory, 'cgi')
      const source = await readFile(new URL('../browan_package/' + variant, import.meta.url), 'utf8')
      await writeFile(path, source.replaceAll('/etc/saganexus/', conf + '/').replaceAll('/root/.ssh', ssh).replace('/usr/sbin/saganexus-enrollment-agent', '/bin/true'))
      const authorized = join(ssh, 'authorized_keys')
      await writeFile(authorized, '# existing entry')
      const submit = async (key) => {
        await rm(join(conf, 'enrollment.conf'), { force: true })
        const body = new URLSearchParams({ code: enrollmentCode, sshPublicKeyBase64: Buffer.from(key).toString('base64') }).toString()
        const result = spawnSync('sh', [path], { input: body, encoding: 'utf8', env: { ...process.env, REQUEST_METHOD: 'POST', HTTPS: 'on', HTTP_HOST: 'localhost', HTTP_ACCEPT: 'application/json', CONTENT_LENGTH: String(body.length), QUERY_STRING: '', HTTP_ORIGIN: '' } })
        assert.equal(result.status, 0, result.stderr)
        return result.stdout
      }
      for (const kind of ['ed25519', 'rsa']) {
        const keyPath = join(directory, kind)
        const generated = spawnSync('ssh-keygen', ['-q', '-t', kind, '-N', '', '-f', keyPath], { encoding: 'utf8' })
        assert.equal(generated.status, 0, generated.stderr)
        const key = (await readFile(keyPath + '.pub', 'utf8')).trim()
        assert.match(await submit(key), /"accepted":true/)
        assert.match(await submit(key), /"accepted":true/)
        const before = await readFile(authorized, 'utf8')
        assert.equal(before.split('\n').filter(line => line === key).length, 1)
        assert.match(await submit(key + '\n' + key), /"accepted":false/)
        assert.equal(await readFile(authorized, 'utf8'), before)
      }
    } finally { await rm(directory, { recursive: true, force: true }) }
  }
})

test('first use accepts scanned keys only for unknown addresses', () => {
  assert.deepEqual(selectGatewayKeys(device.ip, device.ip + ' ssh-ed25519 AAAA', ''), { keys: ['ssh-ed25519 AAAA'], firstUse: true })
})
test('changed known address rejects even a key trusted at another address', () => {
  assert.throws(() => selectGatewayKeys(device.ip, device.ip + ' ssh-ed25519 BBBB', device.ip + ' ssh-ed25519 AAAA\nold ssh-ed25519 BBBB'), /alterada/)
})
test('revoked key cannot fall back to first-use trust', () => {
  assert.throws(() => selectGatewayKeys(device.ip, device.ip + ' ssh-ed25519 AAAA', '@revoked old ssh-ed25519 AAAA'), /revogada/)
})
test('hashed known address pins the original key', () => {
  const salt = Buffer.alloc(20, 7)
  const host = '|1|' + salt.toString('base64') + '|' + createHmac('sha1', salt).update(device.ip).digest('base64')
  const known = host + ' ssh-ed25519 AAAA'
  assert.throws(() => selectGatewayKeys(device.ip, device.ip + ' ssh-ed25519 BBBB', known), /alterada/)
  assert.deepEqual(selectGatewayKeys(device.ip, device.ip + ' ssh-ed25519 AAAA', known), { keys: ['ssh-ed25519 AAAA'], firstUse: false })
})
test('known key can follow a gateway to a new address without trusting other scanned keys', () => {
  assert.deepEqual(selectGatewayKeys(device.ip, device.ip + ' ssh-ed25519 AAAA\n' + device.ip + ' ssh-rsa BBBB', 'old ssh-ed25519 AAAA'), { keys: ['ssh-ed25519 AAAA'], firstUse: false })
})
test('empty key scan fails closed', () => {
  assert.throws(() => selectGatewayKeys(device.ip, '# no keys', ''), /obter a chave/)
})
test('SSH enrollment checks host selection before POST and persists trust after verification', async () => {
  const source = await readFile(new URL('../bridge_pairing_relay.ts', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('export async function submitTrustedGateway'), source.indexOf('function backendApi'))
  assert.ok(body.indexOf('selectGatewayKeys(') < body.indexOf('await enrollWithGateway('))
  assert.ok(body.indexOf("if (!output.includes('SSH_KEY_OK'))") < body.indexOf('await appendFile('))
  assert.match(body, /IdentitiesOnly=yes/)
  assert.match(body, /StrictHostKeyChecking=yes/)
})

test('429 on receipt respects Retry-After and retries only receipt', async () => {
  let now = Date.now()
  let calls = 0, submissions = 0, receipts = 0
  const relay = new BridgePairingRelay('https://backend.example/api/v1', {
    now: () => now,
    identity: { bridgeId: sessionId, token: 'P'.repeat(43) },
    onEvent() {},
    submit: async () => { submissions++ },
    fetch: async (url) => {
      calls++
      if (url.endsWith('/gateway-bridge-sessions')) return Response.json({ sessionId, expiresAt: now + 900000, bridgeToken })
      if (url.endsWith('/poll')) return Response.json({ status: 'approved', gatewayMac: device.mac, enrollmentCode })
      receipts++
      if (receipts === 1) return new Response('', { status: 429, headers: { 'Retry-After': '60' } })
      return Response.json({ status: 'submitted' })
    },
  })
  await relay.tick([device])
  await relay.tick([device])
  assert.equal(calls, 3)
  now += 59999
  await relay.tick([device])
  assert.equal(calls, 3)
  now++
  await relay.tick([device])
  assert.equal(receipts, 2)
  assert.equal(submissions, 1)
  assert.equal(calls, 5)
})

test('429 with missing Retry-After uses progressive backoff', async () => {
  let now = Date.now(), calls = 0
  const relay = new BridgePairingRelay('https://backend.example/api/v1', {
    now: () => now,
    identity: { bridgeId: sessionId, token: 'P'.repeat(43) },
    onEvent() {},
    fetch: async () => { calls++; return new Response('', { status: 429 }) },
  })
  await relay.tick([device])
  now += 29999
  await relay.tick([device])
  assert.equal(calls, 1)
  now++
  await relay.tick([device])
  assert.equal(calls, 2)
  now += 59999
  await relay.tick([device])
  assert.equal(calls, 2)
  now++
  await relay.tick([device])
  assert.equal(calls, 3)
})
