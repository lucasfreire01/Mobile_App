import vine from '@vinejs/vine'

const mac = () => vine.string().regex(/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i)
export const bridgeSessionIdValidator = vine.compile(vine.object({ id: vine.string().uuid() }))
export const createBridgeSessionValidator = vine.compile(
  vine.object({
    bridgeId: vine.string().uuid(),
    gatewayMacs: vine.array(mac()).minLength(1).maxLength(64),
  })
)
export const registerBridgeValidator = vine.compile(
  vine.object({
    bridgeId: vine.string().uuid(),
    publicKey: vine.string().trim().minLength(80).maxLength(256),
  })
)
export const approveBridgeSessionValidator = vine.compile(
  vine.object({
    gatewayId: vine.number().positive().withoutDecimals(),
    gatewayMac: mac(),
    enrollmentCode: vine.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
)
export const bridgeTokenValidator = vine.compile(vine.object({ token: vine.string().regex(/^[A-Za-z0-9_-]{43}$/) }))
export const activateBridgeValidator = vine.compile(
  vine.object({ bridgeToken: vine.string().regex(/^[A-Za-z0-9_-]{43}$/) })
)
export const signedBridgeActivationValidator = vine.compile(
  vine.object({
    bridgeToken: vine.string().regex(/^[A-Za-z0-9_-]{43}$/),
    proof: vine.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
)
export const bridgeReceiptValidator = vine.compile(vine.object({ outcome: vine.enum(['submitted', 'failed']) }))
export const downloadBridgeValidator = vine.compile(vine.object({
  platform: vine.enum(['linux-x64', 'windows-x64']),
  bridgeId: vine.string().uuid().optional(),
  installationToken: vine.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
}))

export function hasBridgeRegistrationFields(body: Record<string, unknown>) {
  return 'bridgeId' in body || 'publicKey' in body
}

export function hasSignedBridgeActivation(body: Record<string, unknown>) {
  return 'proof' in body
}

export function bridgeAuthorizationToken(header: string | undefined) {
  return header?.replace(/^Bearer /, '')
}
