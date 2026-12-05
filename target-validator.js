const dns = require('node:dns').promises;
const { parseIP, isProhibitedIP } = require('./ip-validator');

/**
 * Validates and normalizes a target URL, returning { url, resolvedAddresses }.
 * Rejects non-HTTP(S) protocols, embedded credentials, local hostnames,
 * prohibited literal IPs, and hostnames resolving to any prohibited IP.
 */
async function validateTarget(raw, dnsLookup = dns.lookup) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Enter a valid URL.');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Enter a valid URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are allowed.');
  }
  if (url.username || url.password) {
    throw new Error('URLs containing credentials are not allowed.');
  }

  const rawHost = url.hostname.toLowerCase();
  const normalizedHost = rawHost.replace(/\.+$/, '');
  if (!normalizedHost || normalizedHost === 'localhost' || normalizedHost.endsWith('.localhost') || normalizedHost.endsWith('.local')) {
    throw new Error('Local and private targets are not allowed.');
  }

  const literalIp = parseIP(rawHost);
  if (literalIp) {
    if (isProhibitedIP(literalIp.ip)) {
      throw new Error('Local and private IP targets are not allowed.');
    }
    return {
      url: url.toString(),
      resolvedAddresses: [{ address: literalIp.ip, family: literalIp.family }],
    };
  }

  let addresses;
  try {
    addresses = await dnsLookup(rawHost, { all: true });
  } catch {
    throw new Error('Could not resolve the target hostname.');
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error('Could not resolve the target hostname.');
  }

  const validatedAddresses = [];
  for (const entry of addresses) {
    const parsed = parseIP(entry && entry.address);
    if (!parsed || isProhibitedIP(parsed.ip)) {
      throw new Error('Hostname resolves to a local or private address, which is blocked.');
    }
    validatedAddresses.push({ address: parsed.ip, family: parsed.family });
  }

  return {
    url: url.toString(),
    resolvedAddresses: validatedAddresses,
  };
}

module.exports = { validateTarget };
