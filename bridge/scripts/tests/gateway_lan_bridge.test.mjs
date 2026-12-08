import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

test('rediscovers the same gateway after cable loss and reuses released ports safely', async (t) => {
  const oldArgv = process.argv;
  const oldDhcpIp = process.env.SAGANEXUS_DHCP_IP;
  const oldEthernetInterface = process.env.SAGANEXUS_ETHERNET_INTERFACE;
  process.argv = ['node', 'fixture', '192.0.2.1', '198.51.100.1'];
  process.env.SAGANEXUS_ETHERNET_INTERFACE = 'Conexão de Área Local 2';
  t.after(() => {
    process.argv = oldArgv;
    if (oldDhcpIp === undefined) delete process.env.SAGANEXUS_DHCP_IP;
    else process.env.SAGANEXUS_DHCP_IP = oldDhcpIp;
    if (oldEthernetInterface === undefined) delete process.env.SAGANEXUS_ETHERNET_INTERFACE;
    else process.env.SAGANEXUS_ETHERNET_INTERFACE = oldEthernetInterface;
    t.mock.restoreAll(); syncBuiltinESMExports();
  });
  let currentInterfaces = {
    WiFi: [{ address: '198.51.100.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    'Conexão de Área Local 2': [{ address: '203.0.113.1', netmask: '255.255.255.128', family: 'IPv4', internal: false }],
  };
  t.mock.method(os, 'networkInterfaces', () => currentInterfaces);
  syncBuiltinESMExports();
  let online = new Set(['203.0.113.10', '203.0.113.20']);
  const aliases = new Map();
  let handler;
  let blockedProbe;
  let releaseProbe;
  let probeObserved;
  let blockAddress;
  const ports = new Set();
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(http, 'createServer', (callback) => {
    handler = callback;
    return { listen() {} };
  });
  t.mock.method(https, 'get', (options, callback) => {
    const request = new EventEmitter();
    queueMicrotask(async () => {
      if (options.hostname === blockAddress) { probeObserved(); await blockedProbe; }
      if (!online.has(options.hostname)) { request.emit('error', new Error('cable disconnected')); return; }
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', JSON.stringify({ model: 'Fixture', mac: aliases.get(options.hostname) ?? `00:16:16:00:00:${Number(options.hostname.split('.').at(-1)).toString(16).padStart(2, '0')}` }));
      response.emit('end');
    });
    return request;
  });
  t.mock.method(net, 'createServer', () => {
    const server = new EventEmitter();
    let assigned;
    server.listen = (port, _host, callback) => {
      queueMicrotask(() => {
        if (ports.has(port)) { server.emit('error', new Error('EADDRINUSE')); return; }
        ports.add(port);
        assigned = port;
        callback();
      });
    };
    server.close = () => ports.delete(assigned);
    return server;
  });
  const { scan, fastScan } = await import('../gateway_lan_bridge.ts');
  function discovery() {
    let result;
    handler({ method: 'GET', url: '/saganexus-discovery', socket: { remoteAddress: '192.0.2.2' } }, {
      setHeader() {}, end(body) { result = JSON.parse(body); },
    });
    assert.equal(result.pc.username, process.env.USERNAME || process.env.USER || os.hostname());
    return result.gateways;
  }
  assert.equal(discovery().length, 2, 'parallel discovery must allocate distinct ports');
  assert.equal(ports.size, 2);
  aliases.set('203.0.113.30', '00:16:16:00:00:0A');
  online.add('203.0.113.30');
  process.env.SAGANEXUS_DHCP_IP = '203.0.113.30';
  await scan();
  assert.equal(discovery().length, 2, 'same MAC at two IPs must appear once, while distinct MAC remains');
  assert.ok(discovery().some(g => g.ip === '203.0.113.30'), 'prefer DHCP address');
  online.delete('203.0.113.30');
  await scan();
  assert.ok(discovery().some(g => g.ip === '203.0.113.10'), 'fallback to reachable alias');
  aliases.clear();
  delete process.env.SAGANEXUS_DHCP_IP;


  currentInterfaces = {
    WiFi: [{ address: '198.51.100.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    'Conexão de Área Local 2': [{ address: '192.0.2.129', netmask: '255.255.255.128', family: 'IPv4', internal: false }],
  };
  online = new Set(['192.0.2.130']);
  await scan();
  assert.deepEqual(discovery().map(({ ip }) => ip), ['192.0.2.130'], 'scan must rebuild networks after DHCP/interface changes');

  currentInterfaces = {
    WiFi: [{ address: '198.51.100.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    'Conexão de Área Local 2': [{ address: '203.0.113.1', netmask: '255.255.255.128', family: 'IPv4', internal: false }],
  };
  online = new Set(['203.0.113.20']);
  await scan();
  assert.equal(discovery().length, 1);
  assert.equal(ports.size, 1, 'disconnect must release the old tunnel');

  online.add('203.0.113.30');
  await scan();
  assert.equal(discovery().length, 2, 'a new device must reuse the free port without colliding with an existing tunnel');
  assert.equal(ports.size, 2);

  online = new Set();
  await scan();
  assert.deepEqual(discovery(), []);
  assert.equal(ports.size, 0);

  for (let reconnect = 0; reconnect < 3; reconnect++) {
    online.add('203.0.113.10');
    await scan();
    assert.equal(discovery().length, 1, 'the same IP must be listed again after reconnect');
    online.clear();
    await scan();
    assert.equal(ports.size, 0);
  }

  // Initial DHCP probe fails; unrelated network scan is still pending.
  process.env.SAGANEXUS_DHCP_IP = '203.0.113.10';
  blockAddress = '203.0.113.2';
  blockedProbe = new Promise(resolve => { releaseProbe = resolve; });
  const observed = new Promise(resolve => { probeObserved = resolve; });
  const general = scan();
  await observed;
  await fastScan();
  assert.equal(discovery().length, 0);
  online.add('203.0.113.10');
  await fastScan();
  assert.deepEqual(discovery().map(({ ip }) => ip), ['203.0.113.10'], 'late DHCP identity must appear before unrelated scan finishes');
  assert.equal(ports.size, 1);
  blockAddress = undefined;
  releaseProbe();
  await general;
  assert.equal(discovery().length, 1, 'stale general scan must not erase recovered gateway');
  online.clear();
  await fastScan();
  await fastScan();
  assert.equal(discovery().length, 1, 'transient errors must not immediately remove gateway');
  await fastScan();
  assert.equal(discovery().length, 0);
  assert.equal(ports.size, 0);

  const { isSameSubnet, resolveWiFiInterface } = await import('../gateway_lan_bridge.ts');
  assert.equal(isSameSubnet('10.4.4.55', '10.4.5.144', '255.255.252.0'), true, '/22 subnet must match across /24 boundary');
  assert.equal(isSameSubnet('10.4.8.1', '10.4.5.144', '255.255.252.0'), false, 'host outside /22 subnet must be rejected');
  assert.equal(isSameSubnet('10.4.4.55', '10.4.5.144', '255.255.254.0'), true, '/23 subnet must match');
  assert.equal(isSameSubnet('10.4.3.55', '10.4.5.144', '255.255.254.0'), false, 'host outside /23 subnet must be rejected');
  assert.equal(isSameSubnet('192.0.2.10', '192.0.2.1', '255.255.255.0'), true);
  assert.equal(isSameSubnet('192.0.2.10', '192.0.2.1', '0.0.0.0'), false);

  let wifiChecks = 0;
  const resolvedWifi = await resolveWiFiInterface({
    waitMs: 500,
    intervalMs: 15,
    read: () => {
      wifiChecks += 1;
      if (wifiChecks < 3) return [];
      return [{ name: 'Wi-Fi', address: '10.4.5.144', netmask: '255.255.252.0' }];
    },
  });
  assert.equal(wifiChecks, 3);
  assert.equal(resolvedWifi.address, '10.4.5.144');
  assert.equal(resolvedWifi.netmask, '255.255.252.0');

  await assert.rejects(
    () => resolveWiFiInterface({ waitMs: 30, intervalMs: 10, read: () => [] }),
    /Expected one Wi-Fi IPv4 interface/
  );
});
