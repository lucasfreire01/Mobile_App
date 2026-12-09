import { execFile } from 'node:child_process'
import https from 'node:https'
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { isIPv4 } from 'node:net'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'

type Device = { ip: string; mac: string }
type PublicSession = { sessionId: string; expiresAt: number }
type Session = PublicSession & { bridgeToken: string }
type Receipt = 'submitted' | 'failed'
type Options = {
  fetch?: typeof fetch
  now?: () => number
  submit?: typeof submitTrustedGateway
  identity?: { bridgeId: string; token: string }
  onConfirmation?: (code: string, expiresAt: number) => void
  onEvent: (event: 'submitted' | 'failed' | 'unavailable') => void
}

export function redactEnrollmentSecret(text: string, secret?: string): string {
  const withoutSecret = secret ? text.split(secret).join('[redacted]') : text
  return withoutSecret
    .replace(/[A-Za-z0-9_-]{43,}/g, '[redacted]')
    .replace(/[\r\n\s]+/g, ' ')
    .trim()
    .slice(0, 240)
}

export function buildSshMacVerificationScript(): string {
  return [
    'set -eu',
    'IFS= read -r expected_mac',
    'expected_mac=$(printf "%s" "$expected_mac" | tr "A-Z" "a-z")',
    'matched=0',
    'for candidate in /sys/class/net/*; do',
    '  name=${candidate##*/}',
    '  [ "$name" != lo ] || continue',
    '  [ -e "$candidate/device" ] || continue',
    '  [ ! -d "$candidate/wireless" ] || continue',
    '  [ "$(cat "$candidate/carrier" 2>/dev/null || echo 0)" = 1 ] || continue',
    '  actual_mac=$(cat "$candidate/address" 2>/dev/null | tr "A-Z" "a-z" || true)',
    '  if [ "$actual_mac" = "$expected_mac" ]; then matched=1; break; fi',
    'done',
    '[ "$matched" -eq 1 ] || exit 41',
    'printf "SSH_KEY_OK\\n"',
  ].join('\n')
}

function command(file: string, args: string[], input?: string, secret?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: 10_000, maxBuffer: 65_536, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const reason = redactEnrollmentSecret(stderr || error.message || '', secret)
          const status = typeof error.code === 'number' || typeof error.code === 'string'
            ? ` (${error.code})`
            : ''
          reject(
            new Error(
              `Falha em ${file}${status} ao validar ou acessar o gateway por SSH${reason ? `: ${reason}` : '.'}`
            )
          )
        } else resolve(stdout)
      }
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

function enrollWithGateway(ip: string, code: string, publicKeyBase64: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = `code=${encodeURIComponent(code)}&sshPublicKeyBase64=${encodeURIComponent(publicKeyBase64)}`
    const request = https.request({
      hostname: ip,
      path: '/cgi-bin/saganexus_enroll.cgi',
      method: 'POST',
      rejectUnauthorized: false,
      timeout: 5000,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (response) => {
      let output = ''
      response.on('data', (chunk) => { output += chunk })
      response.on('end', () => {
        if (response.statusCode !== 200 || !output.includes('"accepted":true')) {
          const detail = redactEnrollmentSecret(output, code)
          reject(new Error(`O gateway ${ip} recusou o enrollment/chave SSH (HTTP ${response.statusCode ?? 'unknown'})${detail ? `: ${detail}` : '.'}`))
        } else resolve()
      })
    })
    request.on('timeout', () => request.destroy(new Error(`Tempo esgotado ao preparar o SSH do gateway ${ip}.`)))
    request.on('error', (error) => {
      const detail = redactEnrollmentSecret(error.message || '', code)
      reject(new Error(`Falha HTTPS ao enviar enrollment/chave SSH para ${ip}${detail ? `: ${detail}` : '.'}`))
    })
    request.end(body)
  })
}

/** Match public keys already trusted by the PC, including entries with hashed hostnames. */
export function trustedGatewayKeys(scanned: string, known: string) {
  const trusted = new Set<string>()
  const revoked = new Set<string>()
  for (const line of known.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (!parts[0] || parts[0].startsWith('#')) continue
    if (parts[0] === '@revoked' && parts.length >= 4) revoked.add(`${parts[2]} ${parts[3]}`)
    else if (!parts[0].startsWith('@') && parts.length >= 3) trusted.add(`${parts[1]} ${parts[2]}`)
  }
  return [
    ...new Set(
      scanned.split('\n').flatMap((line) => {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 3 || parts[0].startsWith('#')) return []
        const key = `${parts[1]} ${parts[2]}`
        return trusted.has(key) && !revoked.has(key) ? [key] : []
      })
    ),
  ]
}

function scannedGatewayKeys(scanned: string) {
  return [
    ...new Set(
      scanned.split('\n').flatMap((line) => {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 3 || parts[0].startsWith('#') || parts[0].startsWith('@')) return []
        return [`${parts[1]} ${parts[2]}`]
      })
    ),
  ]
}

/** Reject changed known hosts and revoked keys; allow first-use only for unknown hosts. */
export function selectGatewayKeys(ip: string, scanned: string, known: string) {
  const candidates = scannedGatewayKeys(scanned)
  const revoked = new Set<string>()
  let knownIp = false
  const pinned = new Set<string>()
  for (const line of known.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts[0] === '@revoked' && parts.length >= 4) revoked.add(parts[2] + ' ' + parts[3])
    if (parts.length < 3 || /^[#@]/.test(parts[0])) continue
    const matches = parts[0].split(',').some((host) => {
      if (host === ip || host === '[' + ip + ']:22') return true
      const fields = host.split('|')
      return fields.length === 4 && fields[1] === '1' &&
        createHmac('sha1', Buffer.from(fields[2], 'base64')).update(ip).digest('base64') === fields[3]
    })
    if (matches) {
      knownIp = true
      pinned.add(parts[1] + ' ' + parts[2])
    }
  }
  const safe = candidates.filter((key) => !revoked.has(key))
  const keys = knownIp ? safe.filter((key) => pinned.has(key)) : trustedGatewayKeys(scanned, known)
  if (keys.length) return { keys, firstUse: false }
  if (knownIp || candidates.some((key) => revoked.has(key)))
    throw new Error('Chave SSH do gateway alterada ou revogada.')
  if (!safe.length) throw new Error('Não foi possível obter a chave SSH deste gateway.')
  return { keys: safe, firstUse: true }
}

/** Never put the enrollment code in arguments, files, URLs, or diagnostics. */
export async function submitTrustedGateway(device: Device, enrollmentCode: string) {
  if (
    !isIPv4(device.ip) ||
    !/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(device.mac) ||
    !/^[A-Za-z0-9_-]{43}$/.test(enrollmentCode)
  )
    throw new Error('Entrega de pareamento inválida.')
  const directory = await mkdtemp(join(tmpdir(), 'saganexus-pairing-'))
  try {
    const privateKey = join(directory, 'id_ed25519')
    await command('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', privateKey])
    const publicKey = (await readFile(`${privateKey}.pub`, 'utf8')).trim()
    const publicKeyBase64 = Buffer.from(publicKey, 'utf8').toString('base64')
    const knownHostsPath = join(homedir(), '.ssh', 'known_hosts')
    const known = await readFile(knownHostsPath, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const scanned = await command('ssh-keyscan', ['-T', '3', '-t', 'ed25519,rsa', device.ip])
    const { keys, firstUse } = selectGatewayKeys(device.ip, scanned, known)
    await enrollWithGateway(device.ip, enrollmentCode, publicKeyBase64)
    const hosts = join(directory, 'known_hosts')
    await writeFile(hosts, keys.map((key) => `${device.ip} ${key}\n`).join(''), { mode: 0o600 })
    const script = buildSshMacVerificationScript()
    const output = await command(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-i',
        privateKey,
        '-o',
        'ConnectTimeout=5',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${hosts}`,
        '-o',
        `GlobalKnownHostsFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
        `root@${device.ip}`,
        script,
      ],
      `${device.mac.toLowerCase()}\n`,
      enrollmentCode
    )
    if (!output.includes('SSH_KEY_OK'))
      throw new Error('O gateway não confirmou o acesso SSH após o pareamento.')
    if (firstUse) {
      await mkdir(join(homedir(), '.ssh'), { recursive: true, mode: 0o700 })
      await appendFile(knownHostsPath, '\n' + keys.map((key) => device.ip + ' ' + key).join('\n') + '\n', { mode: 0o600 })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function backendApi(apiUrl: string) {
  const url = new URL(apiUrl)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', '/api/v1', '/api/v1/'].includes(url.pathname)
  ) {
    throw new Error('A ponte exige uma URL HTTPS válida do backend SagaNexus.')
  }
  return `${url.origin}/api/v1`
}

type Installation = {
  apiUrl: string
  bridgeId: string
  bridgeToken?: string
  installationToken?: string
}

async function saveInstallation(path: string, value: Installation) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Credential is durable before activation. Retrying cannot strand a successfully activated PC. */
export async function prepareBridgeInstallation(path: string, request: typeof fetch = fetch) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192)
    throw new Error('Configuração da ponte inválida.')
  await chmod(path, 0o600)
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw new Error('Configuração da ponte inválida.')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Configuração da ponte inválida.')
  const input = parsed as Installation
  if (
    typeof input.apiUrl !== 'string' ||
    typeof input.bridgeId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.bridgeId)
  )
    throw new Error('Configuração da ponte inválida.')
  const apiUrl = backendApi(input.apiUrl)
  if (
    input.bridgeToken !== undefined &&
    (typeof input.bridgeToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.bridgeToken))
  )
    throw new Error('Credencial da ponte inválida.')
  if (
    input.installationToken !== undefined &&
    (typeof input.installationToken !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(input.installationToken))
  )
    throw new Error('Autorização de instalação inválida.')
  const isNew = !input.bridgeToken
  if (isNew && !input.installationToken) throw new Error('Instalação da ponte não autorizada.')
  const bridgeToken = input.bridgeToken ?? randomBytes(32).toString('base64url')
  const config: Installation = {
    apiUrl,
    bridgeId: input.bridgeId,
    bridgeToken,
    ...(input.installationToken ? { installationToken: input.installationToken } : {}),
  }
  if (isNew) await saveInstallation(path, config)
  const activate = (token: string) =>
    request(`${apiUrl}/gateway-bridges/${config.bridgeId}/activate`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ bridgeToken }),
    })
  let response = await activate(isNew ? config.installationToken! : bridgeToken)
  if (response.status === 403 && !isNew && config.installationToken)
    response = await activate(config.installationToken)
  if (!response.ok) throw new Error('Não foi possível autenticar a ponte (HTTP ' + response.status + ').')
  let body: Record<string, unknown>
  try {
    body = (await response.json()) as Record<string, unknown>
  } catch {
    throw new Error('Resposta de ativação inválida.')
  }
  if (
    !body ||
    body.bridgeId !== config.bridgeId ||
    typeof body.expiresAt !== 'number' ||
    !Number.isFinite(body.expiresAt) ||
    body.expiresAt <= Date.now()
  )
    throw new Error('Resposta de ativação inválida.')
  // Remove the one-time grant after activation is confirmed; never print either credential.
  await saveInstallation(path, { apiUrl, bridgeId: config.bridgeId, bridgeToken })
  return { apiUrl, identity: { bridgeId: config.bridgeId, token: bridgeToken } }
}

export async function bootstrapBridgeInstallation(
  path: string,
  input: { apiUrl: string; bridgeId: string; installationToken: string },
  request: typeof fetch = fetch,
) {
  await saveInstallation(path, input)
  return prepareBridgeInstallation(path, request)
}

export class BridgePairingRelay {
  private base: string
  private options: Options
  private session?: Session
  private receipt?: Receipt
  private busy = false
  private unavailable = false
  private retryAt = 0
  private throttleDelay = 30_000

  private now() { return this.options.now?.() ?? Date.now() }

  constructor(apiUrl: string, options: Options) {
    this.base = `${backendApi(apiUrl)}/gateway-bridge-sessions`
    this.options = options
  }

  publicSession(): PublicSession | undefined {
    if (!this.session || this.now() >= this.session.expiresAt) return undefined
    return { sessionId: this.session.sessionId, expiresAt: this.session.expiresAt }
  }

  private async request(path: string, body?: unknown, token?: string) {
    const response = await (this.options.fetch ?? fetch)(`${this.base}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      if (response.status === 429) {
        const header = response.headers.get('Retry-After')
        const now = this.now()
        let delay = this.throttleDelay
        if (header && /^\d+$/.test(header.trim())) {
          const seconds = Number(header)
          if (Number.isFinite(seconds)) delay = Math.max(delay, seconds * 1000)
        } else if (header) {
          const date = Date.parse(header)
          if (Number.isFinite(date)) delay = Math.max(delay, date - now)
        }
        this.retryAt = now + delay
        this.throttleDelay = Math.min(300_000, this.throttleDelay * 2)
      }
      if (response.status === 404 && path.endsWith('/poll') && !this.receipt) this.session = undefined
      throw new Error('Backend de pareamento HTTP ' + response.status)
    }
    this.retryAt = 0
    this.throttleDelay = 30_000
    return (await response.json()) as Record<string, unknown>
  }

  async tick(devices: Device[]) {
    if (this.busy || this.now() < this.retryAt) return
    this.busy = true
    try {
      if (!this.publicSession()) {
        this.session = undefined
        this.receipt = undefined
        if (!devices.length) return
        const identity = this.options.identity
        if (!identity) throw new Error('Ponte sem credencial de instalação.')
        const created = await this.request(
          '',
          { bridgeId: identity.bridgeId, gatewayMacs: devices.map((device) => device.mac) },
          identity.token
        )
        if (
          typeof created.sessionId !== 'string' ||
          !/^[a-f0-9-]{36}$/i.test(created.sessionId) ||
          typeof created.expiresAt !== 'number' ||
          !Number.isFinite(created.expiresAt) ||
          created.expiresAt <= this.now() ||
          typeof created.bridgeToken !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(created.bridgeToken)
        )
          throw new Error('Sessão inválida.')
        this.session = {
          sessionId: created.sessionId,
          expiresAt: created.expiresAt,
          bridgeToken: created.bridgeToken,
        }
        return
      }
      const session = this.session!
      if (!this.receipt) {
        const delivery = await this.request(
          `/${session.sessionId}/poll`,
          undefined,
          session.bridgeToken
        )
        if (delivery.status === 'submitted' || delivery.status === 'failed') {
          this.session = undefined
          this.busy = false
          await this.tick(devices)
          return
        }
        if (delivery.status !== 'approved') return
        const device = devices.find(
          (item) => item.mac.toLowerCase() === String(delivery.gatewayMac).toLowerCase()
        )
        try {
          if (
            !device ||
            typeof delivery.enrollmentCode !== 'string' ||
            !/^[A-Za-z0-9_-]{43}$/.test(delivery.enrollmentCode)
          ) {
            throw new Error('Gateway selecionado indisponível.')
          }
          await (this.options.submit ?? submitTrustedGateway)(device, delivery.enrollmentCode)
          this.receipt = 'submitted'
        } catch (error) {
          this.receipt = 'failed'
          const secret =
            typeof delivery.enrollmentCode === 'string' ? delivery.enrollmentCode : undefined
          const detail = redactEnrollmentSecret(
            error instanceof Error ? error.message : 'erro desconhecido',
            secret
          )
          console.warn(`Pareamento falhou: ${detail}`)
        }
        this.options.onEvent(this.receipt)
      }
      // Retain the receipt across HTTP failures so retries never repeat the device mutation.
      const receipt = this.receipt
      await this.request(
        `/${session.sessionId}/result`,
        { outcome: receipt },
        session.bridgeToken
      )
      this.receipt = undefined
      if (receipt === 'failed' || receipt === 'submitted') {
        this.session = undefined
        // Renew within this tick: discovery must not wait for the next 4s poll.
        this.busy = false
        await this.tick(devices)
      }
      this.unavailable = false
    } catch (error) {
      if (!this.unavailable) {
        const detail = redactEnrollmentSecret(
          error instanceof Error ? error.message : 'erro desconhecido'
        )
        console.warn(`Pareamento indisponível: ${detail}`)
        this.options.onEvent('unavailable')
      }
      this.unavailable = true
    } finally {
      this.busy = false
    }
  }
}
