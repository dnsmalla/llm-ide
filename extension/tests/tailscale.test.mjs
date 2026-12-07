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

test('tailscaleIPv4 on Linux: only a tailscale* interface, skipping internal and IPv6 entries', () => {
  const ifaces = {
    lo0: [v4('127.0.0.1', { internal: true })],
    en0: [{ address: 'fe80::1', family: 'IPv6', internal: false }, v4('192.168.1.20')],
    docker0: [v4('172.17.0.1')],
    tailscale0: [{ address: 'fd7a:115c::1', family: 'IPv6', internal: false }, v4('100.101.102.103')],
  };
  assert.equal(tailscaleIPv4(ifaces, 'linux'), '100.101.102.103');
  assert.equal(tailscaleIPv4({ tailscale0: [v4('100.101.102.103', { internal: true })] }, 'linux'), null, 'internal is skipped');
  assert.equal(tailscaleIPv4({ tailscale0: [{ address: '100.101.102.103', family: 'IPv6', internal: false }] }, 'linux'), null, 'IPv6 family skipped');
  assert.equal(tailscaleIPv4({ tailscale0: [{ address: '100.101.102.103', family: 4, internal: false }] }, 'linux'), '100.101.102.103', 'numeric family 4');
  assert.equal(tailscaleIPv4({ en0: [v4('192.168.1.20')] }, 'linux'), null);
  assert.equal(tailscaleIPv4({}, 'linux'), null);
  assert.equal(tailscaleIPv4(undefined, 'linux'), null);
});

// The CGNAT range is not proof of Tailscale: a 100.64/10 address on an ordinary NIC must never be the bind address.
test('tailscaleIPv4 fails closed: an in-range address on a non-Tailscale interface is refused', () => {
  const cgnat = { eth0: [v4('100.100.1.2')], en0: [v4('100.100.1.3')], wlan0: [v4('100.64.9.9')] };
  assert.equal(tailscaleIPv4(cgnat, 'linux'), null);
  assert.equal(tailscaleIPv4(cgnat, 'darwin'), null);
  assert.equal(tailscaleIPv4(cgnat, 'win32'), null);
  assert.equal(tailscaleIPv4(cgnat, 'freebsd'), null, 'a platform with no known Tailscale interface name');
  assert.equal(tailscaleIPv4({ tailscale0: [v4('100.100.1.2')], utun3: [v4('100.100.1.3')] }, 'linux'), '100.100.1.2', 'the Linux name matches; the address still has to be in range');
  assert.equal(tailscaleIPv4({ tailscale0: [v4('192.168.1.20')] }, 'linux'), null, 'a Tailscale name without a CGNAT address is refused');
});

test('tailscaleIPv4 on macOS: a utun* interface with a CGNAT address only', () => {
  assert.equal(tailscaleIPv4({ utun3: [v4('100.101.102.103')] }, 'darwin'), '100.101.102.103');
  assert.equal(tailscaleIPv4({ utun3: [v4('10.8.0.2')] }, 'darwin'), null, 'an out-of-range VPN utun is not Tailscale');
  assert.equal(tailscaleIPv4({ tailscale0: [v4('100.101.102.103')] }, 'darwin'), null, 'the Linux name means nothing on macOS');
  assert.equal(tailscaleIPv4({ en0: [v4('100.101.102.103')] }, 'darwin'), null);
  assert.equal(tailscaleIPv4({ utun0: [v4('10.0.0.1')], utun4: [v4('100.99.1.1', { internal: true })] }, 'darwin'), null);
});

test('tailscaleIPv4 on Windows: the Tailscale adapter only', () => {
  assert.equal(tailscaleIPv4({ Tailscale: [v4('100.101.102.103')] }, 'win32'), '100.101.102.103');
  assert.equal(tailscaleIPv4({ 'Ethernet 2': [v4('100.101.102.103')] }, 'win32'), null);
});

test('hostApiBindHost: loopback, all interfaces, Tailscale only, or none', () => {
  const ifaces = { en0: [v4('192.168.1.20')], tailscale0: [v4('100.101.102.103')] };
  const noTs = { en0: [v4('192.168.1.20')] };
  assert.equal(hostApiBindHost({ tls: false, tailscaleOnly: false, interfaces: ifaces, platform: 'linux' }), '127.0.0.1');
  assert.equal(hostApiBindHost({ tls: false, tailscaleOnly: true, interfaces: ifaces, platform: 'linux' }), '127.0.0.1');
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: false, interfaces: noTs, platform: 'linux' }), '0.0.0.0');
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: true, interfaces: ifaces, platform: 'linux' }), '100.101.102.103');
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: true, interfaces: noTs, platform: 'linux' }), null);
  // No listener on a non-Tailscale CGNAT address: null, so the caller's existing 503 / warning path applies.
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: true, interfaces: { eth0: [v4('100.100.1.2')] }, platform: 'linux' }), null);
  assert.equal(hostApiBindHost({ tls: true, tailscaleOnly: true, interfaces: { utun5: [v4('100.101.102.103')] }, platform: 'darwin' }), '100.101.102.103');
});
