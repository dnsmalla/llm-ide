// Tailscale address helpers and the Host API bind choice (pure: no sockets, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTailscaleAddress, tailscaleIPv4, hostApiBindHost } from '../core/tailscale.mjs';

const v4 = (address, extra = {}) => ({ address, family: 'IPv4', internal: false, ...extra });

test('isTailscaleAddress: 100.64.0.0/10 only, IPv4-mapped included', () => {
  assert.equal(isTailscaleAddress('100.64.0.1'), true);
  assert.equal(isTailscaleAddress('100.101.102.103'), true);
  assert.equal(isTailscaleAddress('100.127.255.255'), true);
  assert.equal(isTailscaleAddress('::ffff:100.101.102.103'), true);
  assert.equal(isTailscaleAddress('::FFFF:100.64.0.1'), true);
  assert.equal(isTailscaleAddress('100.63.255.255'), false);
  assert.equal(isTailscaleAddress('100.128.0.0'), false);
  assert.equal(isTailscaleAddress('127.0.0.1'), false);
  assert.equal(isTailscaleAddress('::ffff:127.0.0.1'), false);
  assert.equal(isTailscaleAddress('192.168.1.20'), false);
  assert.equal(isTailscaleAddress('100.300.1.1'), false);
  assert.equal(isTailscaleAddress('100.64.1'), false);
  assert.equal(isTailscaleAddress('100.64.0.1.5'), false);
  assert.equal(isTailscaleAddress('fd7a:115c:a1e0::1'), false);
  assert.equal(isTailscaleAddress(''), false);
  assert.equal(isTailscaleAddress(null), false);
  assert.equal(isTailscaleAddress(undefined), false);
  assert.equal(isTailscaleAddress(6410), false);
  // Leading zeros: inet_aton reads '064' as octal (100.052.1.1 would be 100.52.1.1, outside the block).
  for (const bad of ['100.064.1.1', '100.64.01.1', '010.64.0.1', ' 100.64.0.1', '100.64.0.1 ', '100.64.0.1%eth0']) {
    assert.equal(isTailscaleAddress(bad), false, JSON.stringify(bad));
  }
  assert.equal(isTailscaleAddress('100.64.0.0'), true, 'a lone zero octet is fine');
  assert.equal(isTailscaleAddress('::ffff:100.64.0.1'), true);
});

test('tailscaleIPv4 picks the Tailscale address, skipping internal and IPv6 entries', () => {
  const ifaces = {
    lo0: [v4('127.0.0.1', { internal: true })],
    en0: [{ address: 'fe80::1', family: 'IPv6', internal: false }, v4('192.168.1.20')],
    docker0: [v4('172.17.0.1')],
    tailscale0: [{ address: 'fd7a:115c::1', family: 'IPv6', internal: false }, v4('100.101.102.103')],
  };
  assert.equal(tailscaleIPv4(ifaces), '100.101.102.103');
  assert.equal(tailscaleIPv4({ tailscale0: [v4('100.101.102.103', { internal: true })] }), null, 'internal is skipped');
  assert.equal(tailscaleIPv4({ en0: [{ address: '100.101.102.103', family: 'IPv6', internal: false }] }), null, 'IPv6 family skipped');
  assert.equal(tailscaleIPv4({ en0: [{ address: '100.101.102.103', family: 4, internal: false }] }), '100.101.102.103', 'numeric family 4');
  assert.equal(tailscaleIPv4({ en0: [v4('192.168.1.20')] }), null);
  assert.equal(tailscaleIPv4({}), null);
  assert.equal(tailscaleIPv4(undefined), null);
});

test('hostApiBindHost: loopback, all interfaces, Tailscale only, or none', () => {
  const ifaces = { en0: [v4('192.168.1.20')], tailscale0: [v4('100.101.102.103')] };
  const noTs = { en0: [v4('192.168.1.20')] };
  assert.equal(hostApiBindHost({ tls: false, tailscaleOnly: false, interfaces: ifaces }), '127.0.0.1');
  assert.equal(hostApiBindHost({ tls: false, tailscaleOnly: true, interfaces: ifaces }), '127.0.0.1');
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: false, interfaces: noTs }), '0.0.0.0');
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: true, interfaces: ifaces }), '100.101.102.103');
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: true, interfaces: noTs }), null);
});
