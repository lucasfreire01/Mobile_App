import { Exception } from '@adonisjs/core/exceptions'
import vine from '@vinejs/vine'

export const createGatewayValidator = vine.create({
  name: vine.string().trim().minLength(1).maxLength(100),
  gatewayEui: vine
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{16}$/)
    .optional(),
  managementIpAddress: vine.string().ipAddress().optional(),
  location: vine.string().trim().minLength(1).maxLength(255).optional(),
  sshHostKeyFingerprint: vine
    .string()
    .trim()
    .regex(/^SHA256:[A-Za-z0-9+/]+={0,2}$/)
    .optional(),
})

export const attachGatewayValidator = vine.create({
  name: vine.string().trim().minLength(1).maxLength(100),
  providerId: vine.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  reference: vine.string().trim().minLength(1).maxLength(255),
  managementIpAddress: vine.string().ipAddress().optional(),
  sshHostKeyFingerprint: vine
    .string()
    .trim()
    .regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/),
})

export const updateGatewayValidator = vine.create({
  name: vine.string().trim().minLength(1).maxLength(100),
  gatewayEui: vine
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{16}$/)
    .optional(),
  managementIpAddress: vine.string().ipAddress().optional(),
  location: vine.string().trim().minLength(1).maxLength(255).optional(),
})

export const rotateGatewaySshHostKeyValidator = vine.create({
  sshHostKeyFingerprint: vine
    .string()
    .trim()
    .regex(/^SHA256:[A-Za-z0-9+/]+={0,2}$/),
  reason: vine.string().trim().minLength(3).maxLength(500),
})

export const gatewayEnrollmentCodeValidator = vine.create({
  code: vine.string().regex(/^[A-Za-z0-9_-]{43}$/),
})

export const completeGatewayEnrollmentValidator = vine.create({
  code: vine.string().regex(/^[A-Za-z0-9_-]{43}$/),
  sshHostKeyFingerprint: vine.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
})

function parsePaginationParameter(value: unknown, fallback: number, maximum: number) {
  const parsed = Number(value)

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback
  }

  return Math.min(parsed, maximum)
}

export function parseGatewayId(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
}

export function normalizeGatewayPagination(page: unknown, limit: unknown) {
  return {
    page: parsePaginationParameter(page, 1, 10_000),
    limit: parsePaginationParameter(limit, 20, 100),
  }
}

export function normalizeGatewayListQuery(page: unknown, limit: unknown, search: unknown, status: unknown) {
  return {
    ...normalizeGatewayPagination(page, limit),
    q: typeof search === 'string' ? search.trim().slice(0, 200) : '',
    status: status === 'online' || status === 'offline' ? status : 'all',
  }
}

export function rejectGatewayHostKeyUpdate(value: unknown) {
  if (value !== undefined) {
    throw new Exception('Use the SSH host key rotation endpoint for this change.', {
      status: 403,
      code: 'E_GATEWAY_SSH_HOST_KEY_ROTATION_REQUIRED',
    })
  }
}

export function isGatewayDiscoveryIdentity(value: unknown): value is { mac: string; model: string; serial?: unknown } {
  return !!value && typeof value === 'object' &&
    'mac' in value && typeof value.mac === 'string' &&
    'model' in value && typeof value.model === 'string'
}
