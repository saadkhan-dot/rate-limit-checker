const net = require('node:net');

/**
 * Blocklist of all non-public IPv4 and IPv6 ranges using Node's native net.BlockList.
 * Covers RFC 1918, loopback, link-local, CGNAT, multicast, reserved, documentation,
 * benchmarking, ULA, NAT64, 6to4, and Teredo ranges.
 */
const PROHIBITED_BLOCKLIST = new net.BlockList();

// IPv4 non-public / special-use ranges
PROHIBITED_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');         // "This" network / unspecified
PROHIBITED_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');        // RFC 1918 private
PROHIBITED_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');     // RFC 6598 CGNAT
PROHIBITED_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');       // Loopback
PROHIBITED_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');    // Link-local / cloud metadata
PROHIBITED_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');     // RFC 1918 private
PROHIBITED_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');      // IETF protocol assignments
PROHIBITED_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');      // TEST-NET-1
PROHIBITED_BLOCKLIST.addSubnet('192.88.99.0', 24, 'ipv4');    // Deprecated 6to4 relay anycast
PROHIBITED_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');    // RFC 1918 private
PROHIBITED_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4');     // Benchmarking
PROHIBITED_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');   // TEST-NET-2
PROHIBITED_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');    // TEST-NET-3
PROHIBITED_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');       // Multicast
PROHIBITED_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');       // Reserved / broadcast

// IPv6 non-public / special-use ranges
PROHIBITED_BLOCKLIST.addSubnet('::', 128, 'ipv6');            // Unspecified
PROHIBITED_BLOCKLIST.addSubnet('::1', 128, 'ipv6');           // Loopback
PROHIBITED_BLOCKLIST.addSubnet('::', 96, 'ipv6');             // IPv4-compatible IPv6 (deprecated)
PROHIBITED_BLOCKLIST.addSubnet('64:ff9b::', 96, 'ipv6');      // NAT64 well-known
PROHIBITED_BLOCKLIST.addSubnet('64:ff9b:1::', 48, 'ipv6');    // NAT64 local-use
PROHIBITED_BLOCKLIST.addSubnet('100::', 64, 'ipv6');          // Discard-only
PROHIBITED_BLOCKLIST.addSubnet('2001::', 32, 'ipv6');         // Teredo
PROHIBITED_BLOCKLIST.addSubnet('2001:2::', 48, 'ipv6');       // Benchmarking
PROHIBITED_BLOCKLIST.addSubnet('2001:10::', 28, 'ipv6');      // ORCHID (deprecated)
PROHIBITED_BLOCKLIST.addSubnet('2001:20::', 28, 'ipv6');      // ORCHIDv2
PROHIBITED_BLOCKLIST.addSubnet('2001:db8::', 32, 'ipv6');     // Documentation
PROHIBITED_BLOCKLIST.addSubnet('2002::', 16, 'ipv6');         // 6to4
PROHIBITED_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');          // Unique local (ULA)
PROHIBITED_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');         // Link-local unicast
PROHIBITED_BLOCKLIST.addSubnet('fec0::', 10, 'ipv6');         // Deprecated site-local
PROHIBITED_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');          // Multicast

/**
 * Strips optional IPv6 URL brackets and validates the IP address.
 * Returns { ip, family } or null if invalid or zone-scoped.
 */
function parseIP(raw) {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1);
  }

  // Reject zone-scoped IPv6 addresses (e.g. fe80::1%lo0) as non-public.
  if (candidate.includes('%')) return null;

  const family = net.isIP(candidate);
  if (family !== 4 && family !== 6) return null;

  return { ip: candidate, family };
}

/**
 * Returns true if the IP is invalid, non-public, or in a prohibited range.
 * Fails closed on invalid input.
 */
function isProhibitedIP(raw) {
  const parsed = parseIP(raw);
  if (!parsed) return true;
  return PROHIBITED_BLOCKLIST.check(parsed.ip, parsed.family === 4 ? 'ipv4' : 'ipv6');
}

module.exports = {
  parseIP,
  isProhibitedIP,
};
