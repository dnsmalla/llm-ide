// Tailscale address helpers (100.64.0.0/10, the CGNAT block Tailscale assigns). Pure: no I/O, no imports.

// No leading zeros: inet_aton reads '064' as octal, so '100.064.1.1' would otherwise pass as 100.52.1.1.
const IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

// IPv4 only: Tailscale always gives a node a 100.64.0.0/10 IPv4, and the phone's pairing QR dials IPv4.
/** True for an IPv4 in 100.64.0.0/10, also written IPv4-mapped (`::ffff:100.x.y.z`). False for anything else. */
export function isTailscaleAddress(ip) {
  if (typeof ip !== 'string') return false;
  const v4 = ip.toLowerCase().startsWith('::ffff:') ? ip.slice(7) : ip;
  const m = IPV4_RE.exec(v4);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/** The first non-internal IPv4 in `ifaces` (shape of os.networkInterfaces()) that is a Tailscale address, or null. */
export function tailscaleIPv4(ifaces) {
  for (const list of Object.values(ifaces ?? {})) {
    for (const a of list ?? []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4)) continue;
      if (isTailscaleAddress(a.address)) return a.address;
    }
  }
  return null;
}

/** The Host API bind host: loopback for plaintext; every interface for TLS; with `tailscaleOnly` (TLS) the Tailscale
 *  address alone, or null when there is none (the listener must not start). */
export function hostApiBindHost({ tls, tailscaleOnly, interfaces }) {
  if (!tls) return '127.0.0.1';
  if (!tailscaleOnly) return '0.0.0.0';
  return tailscaleIPv4(interfaces);
}
