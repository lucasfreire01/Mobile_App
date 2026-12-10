#!/usr/bin/env node
// Read-only diagnostic. A successful run never authorizes or applies a migration.
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';

export function validateTarget(target) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  requireCheck(target && typeof target.host === 'string'
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.api\.openvpn\.com$/.test(target.host)
    && ['network', 'connector', 'service', 'group', 'backendHost', 'backendConnector']
      .every((key) => typeof target[key] === 'string' && uuid.test(target[key])), 'invalid_target');
  return target;
}

function bindingId(binding) {
  const snapshot = Array.isArray(binding) && binding.length === 1 ? binding[0] : binding;
  const value = snapshot?.id ?? snapshot?.gatewayId;
  const id = Number(value);
  requireCheck(/^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(id)
    && (snapshot.id == null || snapshot.gatewayId == null || String(snapshot.id) === String(snapshot.gatewayId)),
  'backup_gateway_mismatch');
  return id;
}

function requireCheck(condition, code) {
  if (!condition) throw new Error(code);
}

export function readPrivate(file) {
  const stat = lstatSync(file);
  requireCheck(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid()
    && (stat.mode & 0o077) === 0 && stat.size <= 128 * 1024, 'private_backup_required');
  return readFileSync(file, 'utf8');
}

export function validateEnvironments(current, prepared, target) {
  validateTarget(target);
  const url = new URL(prepared.CLOUDCONNEXA_BASE_URL);
  requireCheck(url.protocol === 'https:' && url.hostname === target.host && !url.username
    && !url.password && !url.port && !url.search && !url.hash && url.pathname === '/', 'wrong_target_account');
  requireCheck(prepared.VPN_PROVIDER === 'cloudconnexa' && prepared.CLOUDCONNEXA_CLIENT_ID
    && prepared.CLOUDCONNEXA_CLIENT_SECRET && prepared.CLOUDCONNEXA_ACCESS_GROUP_ID === target.group,
  'prepared_credentials_incomplete');
  for (const key of new Set([...Object.keys(current), ...Object.keys(prepared)])) {
    if (key !== 'VPN_PROVIDER' && !key.startsWith('CLOUDCONNEXA_')) {
      requireCheck(current[key] === prepared[key], 'unrelated_env_change');
    }
  }
}

export function validateGateway(rows, binding) {
  requireCheck(rows.length === 1, 'gateway_name_not_unique');
  const gateway = rows[0];
  const old = Array.isArray(binding) && binding.length === 1 ? binding[0] : binding;
  requireCheck(bindingId(binding) === Number(gateway.id), 'backup_gateway_mismatch');
  function snapshot(value) {
    function field(snake, camel) {
      requireCheck(Object.hasOwn(value, snake) || Object.hasOwn(value, camel), 'backup_gateway_mismatch');
      if (Object.hasOwn(value, snake) && Object.hasOwn(value, camel)) {
        requireCheck(JSON.stringify(value[snake]) === JSON.stringify(value[camel]), 'backup_gateway_mismatch');
      }
      return Object.hasOwn(value, snake) ? value[snake] : value[camel];
    }
    let resources = field('vpn_resources', 'vpnResources');
    if (typeof resources === 'string') resources = JSON.parse(resources);
    requireCheck(resources === null || (typeof resources === 'object' && !Array.isArray(resources)), 'gateway_binding_missing');
    const legacy = [field('cc_network_id', 'ccNetworkId'), field('cc_connector_id', 'ccConnectorId'), field('cc_ip_service_id', 'ccIpServiceId')];
    requireCheck(legacy.every((item) => item === null || (typeof item === 'string' && item.length)), 'gateway_binding_missing');
    const resourceIds = resources === null ? null : ['networkId', 'connectorId', 'routeId'].map((key) => resources[key]);
    requireCheck(resourceIds === null || resourceIds.every((item) => typeof item === 'string' && item.length), 'gateway_binding_missing');
    requireCheck(resourceIds !== null || legacy.every((item) => typeof item === 'string' && item.length), 'gateway_binding_missing');
    return { name: value.name, provider: field('vpn_provider', 'vpnProvider'),
      ip: field('management_ip_address', 'managementIpAddress'), resourceIds, legacy };
  }
  const current = snapshot(gateway);
  requireCheck(JSON.stringify(current) === JSON.stringify(snapshot(old)), 'backup_gateway_mismatch');
  requireCheck(typeof current.name === 'string' && current.name.trim() && current.provider === 'cloudconnexa'
    && isIPv4(current.ip), 'gateway_identity_invalid');
  return { id: gateway.id, ip: current.ip, networkId: (current.resourceIds ?? current.legacy)[0] };
}

export async function inspectTarget(prepared, gateway, target, request = fetch) {
  validateTarget(target);
  validateEnvironments(prepared, prepared, target);
  const base = `https://${target.host}`;
  async function json(path, init = {}) {
    const response = await request(base + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
    requireCheck(response.ok, path.endsWith('/token') ? `oauth_http_${response.status}` : `resource_http_${response.status}`);
    return response.json();
  }
  const token = await json('/api/v1/oauth/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${prepared.CLOUDCONNEXA_CLIENT_ID}:${prepared.CLOUDCONNEXA_CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  requireCheck(typeof token.access_token === 'string' && token.access_token, 'oauth_token_missing');
  const headers = { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json' };
  const network = await json(`/api/v1/networks/${target.network}`, { headers });
  requireCheck(network.id === target.network && network.connectors?.some((item) => item.id === target.connector), 'target_network_mismatch');
  const host = await json(`/api/v1/hosts/${target.backendHost}`, { headers });
  requireCheck(host.id === target.backendHost && host.connectors?.some((item) => item.id === target.backendConnector), 'target_backend_mismatch');
  const service = await json(`/api/v1/networks/ip-services/${target.service}`, { headers });
  requireCheck(service.id === target.service, 'target_service_mismatch');
  requireCheck(service.networkId === target.network, 'target_service_network_mismatch');
  const routes = Array.isArray(service.routes) ? service.routes : [service.routes];
  requireCheck(routes.includes(`${gateway.ip}/32`), 'target_service_ip_mismatch');
  const group = await json(`/api/v1/access-groups/${target.group}`, { headers });
  requireCheck(group.id === target.group, 'target_group_mismatch');
  return { oauth: 'ok', targetResources: 'found', targetHost: target.host,
    gatewayId: gateway.id, managementIp: gateway.ip,
    bindingAlreadyTargetsNewNetwork: gateway.networkId === target.network,
    migrationApplied: false, applyAllowed: false,
    pending: ['verify_ssh_access_policy', 'verify_profile_identity', 'coordinate_backend_and_gateway_vpn', 'prepare_atomic_binding_update_and_rollback'] };
}

export async function main(backupDirectory, runtimeDirectory = '/opt/saganexus/current', options = {}) {
  requireCheck(!options.apply, 'migration_apply_unavailable');
  requireCheck(process.getuid() === 0, 'run_as_root');
  requireCheck(backupDirectory && resolve(backupDirectory).startsWith('/var/backups/saganexus/'), 'backup_directory_required');
  const files = Object.fromEntries(['old.env', 'new.env', 'old-binding.json', 'old-backend.conf', 'new-backend.conf', 'metadata.json']
    .map((name) => [name, readPrivate(join(backupDirectory, name))]));
  const target = validateTarget(JSON.parse(files['metadata.json'])?.target);
  const binding = JSON.parse(files['old-binding.json']);
  const gatewayId = bindingId(binding);
  const current = parseEnv(readFileSync(join(runtimeDirectory, '.env'), 'utf8'));
  const prepared = parseEnv(files['new.env']);
  validateEnvironments(current, prepared, target);
  requireCheck(current.DB_CONNECTION === 'pg', 'postgres_required');
  const require = createRequire(join(runtimeDirectory, 'package.json'));
  const { Client } = require('pg');
  const client = new Client({ host: current.DB_HOST, port: Number(current.DB_PORT), user: current.DB_USER,
    password: current.DB_PASSWORD, database: current.DB_DATABASE, connectionTimeoutMillis: 5000,
    statement_timeout: 5000, options: '-c default_transaction_read_only=on' });
  let gateway;
  try {
    await client.connect();
    const result = await client.query('SELECT id, name, management_ip_address, vpn_provider, vpn_resources, cc_network_id, cc_connector_id, cc_ip_service_id FROM gateways WHERE id = $1', [gatewayId]);
    gateway = validateGateway(result.rows, binding);
  } finally { await client.end(); }
  return inspectTarget(prepared, gateway, target);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    requireCheck(!args.includes('--apply'), 'migration_apply_unavailable');
    requireCheck(args.length <= 2 && !args.some((arg) => arg.startsWith('--')), 'unsupported_argument');
    console.log(JSON.stringify(await main(...args)));
  }
  catch (error) {
    // Never print raw transport/DB errors: they may contain credentials or response bodies.
    const code = /^(?:migration_apply_unavailable|unsupported_argument|invalid_target|private_backup_required|wrong_target_account|prepared_credentials_incomplete|unrelated_env_change|gateway_name_not_unique|backup_gateway_mismatch|gateway_identity_invalid|gateway_binding_missing|oauth_http_\d+|resource_http_\d+|oauth_token_missing|target_\w+_mismatch|run_as_root|backup_directory_required|postgres_required)$/.test(error?.message)
      ? error.message : 'preflight_failed_review_locally';
    console.log(JSON.stringify({ error: code, migrationApplied: false, applyAllowed: false }));
    process.exitCode = 1;
  }
}
