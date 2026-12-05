const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { parseIP, isProhibitedIP } = require('../ip-validator');
const { pinnedFetch, createPinnedLookup, validatePinnedAddresses } = require('../request-engine');
const { validateTarget } = require('../target-validator');
const { createTestManager } = require('../test-manager');

function startLocalServer(appOrHandler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(appOrHandler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

// ============================================================================
// F2: IP Address Classification Tests (Table-Driven)
// ============================================================================

const ipCases = [
  // Public IPv4
  { ip: '8.8.8.8', expectedProhibited: false, label: 'public IPv4 (Google DNS)' },
  { ip: '1.1.1.1', expectedProhibited: false, label: 'public IPv4 (Cloudflare DNS)' },
  { ip: '93.184.216.34', expectedProhibited: false, label: 'public IPv4 (example.com)' },

  // Private / Special IPv4
  { ip: '0.0.0.0', expectedProhibited: true, label: 'unspecified IPv4' },
  { ip: '10.0.0.1', expectedProhibited: true, label: 'RFC 1918 10/8' },
  { ip: '100.64.0.1', expectedProhibited: true, label: 'CGNAT 100.64/10' },
  { ip: '127.0.0.1', expectedProhibited: true, label: 'loopback IPv4' },
  { ip: '169.254.169.254', expectedProhibited: true, label: 'link-local / cloud metadata IPv4' },
  { ip: '172.16.0.1', expectedProhibited: true, label: 'RFC 1918 172.16/12 start' },
  { ip: '172.31.255.254', expectedProhibited: true, label: 'RFC 1918 172.16/12 end' },
  { ip: '192.0.0.1', expectedProhibited: true, label: 'IETF protocol assignment 192.0.0/24' },
  { ip: '192.0.2.1', expectedProhibited: true, label: 'TEST-NET-1' },
  { ip: '192.88.99.1', expectedProhibited: true, label: '6to4 relay anycast' },
  { ip: '192.168.1.1', expectedProhibited: true, label: 'RFC 1918 192.168/16' },
  { ip: '198.18.0.1', expectedProhibited: true, label: 'benchmarking 198.18/15' },
  { ip: '198.51.100.1', expectedProhibited: true, label: 'TEST-NET-2' },
  { ip: '203.0.113.1', expectedProhibited: true, label: 'TEST-NET-3' },
  { ip: '224.0.0.1', expectedProhibited: true, label: 'multicast IPv4' },
  { ip: '255.255.255.255', expectedProhibited: true, label: 'broadcast IPv4' },

  // Public IPv6
  { ip: '2606:4700:4700::1111', expectedProhibited: false, label: 'public IPv6 (Cloudflare)' },
  { ip: '2001:4860:4860::8888', expectedProhibited: false, label: 'public IPv6 (Google)' },
  { ip: '[2606:4700:4700::1111]', expectedProhibited: false, label: 'bracketed public IPv6' },

  // Private / Special IPv6
  { ip: '::', expectedProhibited: true, label: 'unspecified IPv6' },
  { ip: '::1', expectedProhibited: true, label: 'loopback IPv6' },
  { ip: '[::1]', expectedProhibited: true, label: 'bracketed loopback IPv6' },
  { ip: '0:0:0:0:0:0:0:1', expectedProhibited: true, label: 'expanded loopback IPv6' },
  { ip: '0000:0000:0000:0000:0000:0000:0000:0001', expectedProhibited: true, label: 'zero-padded loopback IPv6' },
  { ip: 'fc00::1', expectedProhibited: true, label: 'ULA fc00::/7' },
  { ip: 'fd12:3456:789a::1', expectedProhibited: true, label: 'ULA fd00::/8' },
  { ip: 'fe80::1', expectedProhibited: true, label: 'link-local fe80::' },
  { ip: 'fe81::1', expectedProhibited: true, label: 'link-local fe80::/10 (fe81)' },
  { ip: 'febf::1', expectedProhibited: true, label: 'link-local fe80::/10 (febf)' },
  { ip: 'fe80::1%lo0', expectedProhibited: true, label: 'zone-scoped link-local IPv6' },
  { ip: 'ff02::1', expectedProhibited: true, label: 'multicast IPv6' },
  { ip: '64:ff9b::1', expectedProhibited: true, label: 'NAT64 well-known' },
  { ip: '100::1', expectedProhibited: true, label: 'discard-only IPv6' },
  { ip: '2001::1', expectedProhibited: true, label: 'Teredo IPv6' },
  { ip: '2001:db8::1', expectedProhibited: true, label: 'documentation IPv6' },
  { ip: '2002::1', expectedProhibited: true, label: '6to4 IPv6' },

  // IPv4-mapped IPv6
  { ip: '::ffff:127.0.0.1', expectedProhibited: true, label: 'IPv4-mapped loopback' },
  { ip: '::ffff:10.0.0.1', expectedProhibited: true, label: 'IPv4-mapped 10/8' },
  { ip: '::ffff:169.254.169.254', expectedProhibited: true, label: 'IPv4-mapped metadata' },
  { ip: '::ffff:172.16.0.1', expectedProhibited: true, label: 'IPv4-mapped 172.16/12' },
  { ip: '::ffff:192.168.1.1', expectedProhibited: true, label: 'IPv4-mapped 192.168/16' },
  { ip: '::ffff:7f00:1', expectedProhibited: true, label: 'hex IPv4-mapped loopback' },
  { ip: '::ffff:a9fe:a9fe', expectedProhibited: true, label: 'hex IPv4-mapped metadata' },
  { ip: '0:0:0:0:0:ffff:127.0.0.1', expectedProhibited: true, label: 'expanded IPv4-mapped loopback' },
  { ip: '::ffff:8.8.8.8', expectedProhibited: false, label: 'IPv4-mapped public IPv4' },

  // Invalid inputs (fail closed)
  { ip: '', expectedProhibited: true, label: 'empty string' },
  { ip: null, expectedProhibited: true, label: 'null' },
  { ip: undefined, expectedProhibited: true, label: 'undefined' },
  { ip: 'not-an-ip', expectedProhibited: true, label: 'non-IP string' },
  { ip: '999.999.999.999', expectedProhibited: true, label: 'out-of-range IPv4' },
  { ip: '127.0.0.1:80', expectedProhibited: true, label: 'IP with port' },
];

test('F2: isProhibitedIP classifies IPv4, IPv6, IPv4-mapped, and invalid inputs accurately', async (t) => {
  for (const tc of ipCases) {
    await t.test(tc.label, () => {
      assert.equal(isProhibitedIP(tc.ip), tc.expectedProhibited);
    });
  }
});

test('F2: parseIP normalizes bracketed IPv6 literals and rejects invalid/zone-scoped inputs', () => {
  assert.deepEqual(parseIP('[2606:4700:4700::1111]'), { ip: '2606:4700:4700::1111', family: 6 });
  assert.deepEqual(parseIP(' 8.8.8.8 '), { ip: '8.8.8.8', family: 4 });
  assert.equal(parseIP('fe80::1%eth0'), null);
  assert.equal(parseIP('invalid'), null);
});

// ============================================================================
// F1: DNS Validation and Connection Destination Safety Tests
// ============================================================================

test('F1: validateTarget rejects hostnames resolving to prohibited addresses (including mixed DNS results)', async () => {
  await assert.rejects(
    () => validateTarget('https://internal.example/', async () => [{ address: '127.0.0.1', family: 4 }]),
    /blocked/i
  );
  await assert.rejects(
    () => validateTarget('https://mixed.example/', async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '::ffff:169.254.169.254', family: 6 },
    ]),
    /blocked/i
  );
  await assert.rejects(
    () => validateTarget('https://localhost./', async () => [{ address: '93.184.216.34', family: 4 }]),
    /Local and private targets are not allowed/
  );
});

test('F1: validateTarget fails safely on DNS resolution errors or empty results', async () => {
  await assert.rejects(
    () => validateTarget('https://missing.example/', async () => { throw new Error('ENOTFOUND'); }),
    /Could not resolve/
  );
  await assert.rejects(
    () => validateTarget('https://empty.example/', async () => []),
    /Could not resolve/
  );
});

test('F1: validateTarget accepts public IPv6 literals and public hostnames with pinned addresses', async () => {
  const ip6 = await validateTarget('https://[2606:4700:4700::1111]/test');
  assert.equal(ip6.url, 'https://[2606:4700:4700::1111]/test');
  assert.deepEqual(ip6.resolvedAddresses, [{ address: '2606:4700:4700::1111', family: 6 }]);

  const hostRes = await validateTarget('https://example.com/path', async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  assert.equal(hostRes.url, 'https://example.com/path');
  assert.deepEqual(hostRes.resolvedAddresses, [{ address: '93.184.216.34', family: 4 }]);
});

test('F1: transport rejects unapproved, mismatched, or prohibited pinned destinations', async () => {
  assert.throws(
    () => validatePinnedAddresses('example.com', null),
    /pre-validated resolved addresses/
  );
  assert.throws(
    () => validatePinnedAddresses('example.com', [{ address: '127.0.0.1', family: 4 }]),
    /prohibited/
  );

  const lookup = createPinnedLookup('example.com', [{ address: '93.184.216.34', family: 4 }]);
  await new Promise((resolve) => {
    lookup('evil.example.com', {}, (err) => {
      assert.match(err.message, /Unexpected hostname/);
      resolve();
    });
  });

  await assert.rejects(
    () => pinnedFetch('http://example.com/', {}, [{ address: '127.0.0.1', family: 4 }]),
    /prohibited/
  );
});

test('F1: pinnedFetch blocks prohibited targets and uses pinned lookup without following redirects', async () => {
  await assert.rejects(
    () => pinnedFetch('http://127.0.0.1/redirect'),
    /prohibited/
  );

  let capturedOpts = null;
  let resolvedByLookup = null;
  let destroyed = false;

  const mockTransport = {
    request(url, opts, onResponse) {
      capturedOpts = opts;
      opts.lookup(url.hostname, { all: false }, (err, addr, family) => {
        assert.ifError(err);
        resolvedByLookup = { addr, family };
      });
      const handlers = {};
      return {
        on(event, fn) { handlers[event] = fn; },
        end() {
          queueMicrotask(() => {
            onResponse({
              statusCode: 302,
              headers: {
                location: 'http://127.0.0.1:9999/secret',
                'x-ratelimit-remaining': '4',
              },
              destroy() { destroyed = true; },
            });
          });
        },
        destroy() {},
      };
    },
  };

  const res = await pinnedFetch(
    'https://example.com/start',
    { method: 'GET', headers: { 'User-Agent': 'Test' } },
    [{ address: '93.184.216.34', family: 4 }],
    mockTransport
  );

  assert.equal(capturedOpts.agent, false);
  assert.deepEqual(resolvedByLookup, { addr: '93.184.216.34', family: 4 });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('x-ratelimit-remaining'), '4');
  await res.body.cancel();
  assert.equal(destroyed, true);
});

// ============================================================================
// F3: Test Execution Concurrency & Retention Limits Tests
// ============================================================================

test('F3: enforces concurrent test cap, prevents race bypass, and releases slots on completion', async () => {
  const pendingResolvers = [];
  let dnsCalls = 0;
  const manager = createTestManager({
    maxConcurrentTests: 2,
    dnsLookup: async () => {
      dnsCalls += 1;
      // Yield to event loop to expose race conditions if slot reservation were not synchronous
      await new Promise(r => setTimeout(r, 15));
      return [{ address: '93.184.216.34', family: 4 }];
    },
    runTestImpl: async (t) => {
      await new Promise(resolve => pendingResolvers.push(resolve));
      t.status = 'completed';
      t.finishedAt = new Date().toISOString();
    },
  });

  const payload = { url: 'https://example.com', requestCount: 1, intervalSeconds: 5 };

  // Fire 4 concurrent requests simultaneously
  const responses = await Promise.all([
    manager.startTest(payload),
    manager.startTest(payload),
    manager.startTest(payload),
    manager.startTest(payload),
  ]);

  const statuses = responses.map(r => r.status).sort();
  assert.deepEqual(statuses, [202, 202, 429, 429]);
  // Capacity check happens before DNS lookup, so rejected requests don't trigger DNS lookups
  assert.equal(dnsCalls, 2);

  // Wait for both runTestImpl invocations to register their resolvers
  await new Promise(r => setTimeout(r, 20));
  assert.equal(pendingResolvers.length, 2);
  assert.equal(manager.getActiveSlots(), 2);

  // Complete one test -> slot should be released
  pendingResolvers[0]();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getActiveSlots(), 1);

  const nextRes = await manager.startTest(payload);
  assert.equal(nextRes.status, 202);

  // Complete remaining tests
  await new Promise(r => setTimeout(r, 20));
  for (const r of pendingResolvers) r();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getActiveSlots(), 0);
});

test('F3: releases capacity when a test is stopped or fails', async () => {
  let failNext = true;
  let stopResolve = null;
  const manager = createTestManager({
    maxConcurrentTests: 1,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      if (failNext) {
        failNext = false;
        throw new Error('simulated failure');
      }
      await new Promise(resolve => {
        stopResolve = resolve;
        t.waitResolve = resolve;
      });
      t.status = t.stopRequested ? 'stopped' : 'completed';
    },
  });

  const payload = { url: 'https://example.com', requestCount: 1, intervalSeconds: 5 };

  // 1. Failing test releases slot
  const r1 = await manager.startTest(payload);
  assert.equal(r1.status, 202);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getTest(r1.body.id).status, 'error');
  assert.equal(manager.getActiveSlots(), 0);

  // 2. Stopped test releases slot
  const r2 = await manager.startTest(payload);
  assert.equal(r2.status, 202);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getActiveSlots(), 1);

  assert.equal(manager.stopTest(r2.body.id), true);
  if (stopResolve) stopResolve();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getActiveSlots(), 0);

  // Can start another test now
  const r3 = await manager.startTest(payload);
  assert.equal(r3.status, 202);
  await new Promise(r => setTimeout(r, 20));
  if (stopResolve) stopResolve();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getActiveSlots(), 0);
});

test('F3: prunes completed test records by retention TTL and maxStoredTests cap', async () => {
  let fakeNow = 1_000_000;
  const createdIds = [];
  const manager = createTestManager({
    maxConcurrentTests: 3,
    maxStoredTests: 2,
    retentionMs: 1000,
    nowFn: () => fakeNow,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.status = 'completed';
      t.finishedAt = new Date(fakeNow).toISOString();
    },
  });

  const payload = { url: 'https://example.com', requestCount: 1, intervalSeconds: 5 };

  for (let i = 0; i < 3; i++) {
    fakeNow += 10;
    const res = await manager.startTest(payload);
    assert.equal(res.status, 202);
    createdIds.push(res.body.id);
    await new Promise(r => setTimeout(r, 15));
  }

  // maxStoredTests = 2, so oldest completed test (createdIds[0]) should be evicted
  assert.equal(manager.getStoredCount(), 2);
  assert.equal(manager.getTest(createdIds[0]), null);

  // Advance past retentionMs and create one more -> remaining old records should be pruned
  fakeNow += 5000;
  const res4 = await manager.startTest(payload);
  assert.equal(res4.status, 202);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(manager.getStoredCount(), 1);
});
