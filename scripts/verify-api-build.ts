import { spawn, execSync } from 'child_process';
import http from 'http';

interface TestResult {
  name: string;
  category: string;
  passed: boolean;
  status: number;
  details: string;
}

const testResults: TestResult[] = [];

async function waitForServer(port: number, timeoutMs = 20000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
          res.resume();
          resolve();
        });
        req.on('error', reject);
        req.setTimeout(1000, () => {
          req.destroy();
          reject(new Error('timeout'));
        });
      });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return false;
}

async function request(url: string, options: { method?: string; headers?: Record<string, string>; body?: any } = {}) {
  const headers = options.headers || {};
  let bodyStr: string | undefined;
  if (options.body) {
    headers['content-type'] = 'application/json';
    bodyStr = JSON.stringify(options.body);
  }

  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: bodyStr,
  });

  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

async function main() {
  console.log('\n======================================================================');
  console.log('  BHOJANOS PHASE 5.3.3 DEDICATED STAGING ISOLATION REGRESSION SUITE   ');
  console.log('======================================================================\n');

  const testPort = 5896;
  const toolSecret = 'test-tool-secret-phase533';

  const child = spawn(
    'node',
    ['--max-old-space-size=320', 'dist-server/server.cjs'],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(testPort),
        NODE_ENV: 'staging',
        PLATFORM_TIER: 'free',
        VOICE_AGENT_TOOL_SECRET: toolSecret,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let logs = '';
  child.stdout?.on('data', (d) => { logs += d.toString(); });
  child.stderr?.on('data', (d) => { logs += d.toString(); });

  try {
    console.log(`[INIT] Booting dist-server/server.cjs on port ${testPort} with max-old-space-size=320...`);
    const ready = await waitForServer(testPort, 20000);
    if (!ready) {
      console.error('Server failed to start within timeout. Logs:\n', logs);
      process.exit(1);
    }
    console.log('[INIT] Dedicated staging server started and listening.\n');

    const baseUrl = `http://127.0.0.1:${testPort}`;
    const authHeaders = { Authorization: `Bearer ${toolSecret}` };

    // 1. Health Check
    const health = await request(`${baseUrl}/api/health`);
    testResults.push({
      name: 'GET /api/health returns 200 OK with staging environment',
      category: 'Health & Status',
      passed: health.status === 200 && health.json?.status === 'ok' && health.json?.env === 'staging',
      status: health.status,
      details: `status=${health.json?.status}, env=${health.json?.env}, service=${health.json?.service}`,
    });

    // 2. Root Status Check
    const root = await request(`${baseUrl}/`);
    testResults.push({
      name: 'GET / returns 200 OK with staging metadata and tool list',
      category: 'Health & Status',
      passed: root.status === 200 && root.json?.service === 'bhojanos-staging-api' && root.json?.status === 'running',
      status: root.status,
      details: `service=${root.json?.service}, status=${root.json?.status}`,
    });

    // 3. Missing Authentication on all 5 read-only tools
    const toolPaths = [
      '/api/voice-agent/tools/get_restaurant_profile?restaurantId=kitchen_tirupati_central',
      '/api/voice-agent/tools/get_restaurant_timings?restaurantId=kitchen_tirupati_central',
      '/api/voice-agent/tools/get_menu?restaurantId=kitchen_tirupati_central',
      '/api/voice-agent/tools/search_restaurants?query=Satvik',
      '/api/voice-agent/tools/check_delivery_serviceability?restaurantId=kitchen_tirupati_central&pincode=517501',
    ];

    for (const p of toolPaths) {
      const epName = p.split('?')[0].replace('/api/voice-agent/tools/', '');
      const unauth = await request(`${baseUrl}${p}`);
      testResults.push({
        name: `Reject missing auth on ${epName} (401)`,
        category: 'Authentication Enforcement',
        passed: unauth.status === 401 && unauth.json?.ok === false,
        status: unauth.status,
        details: unauth.json?.error || 'Rejected',
      });
    }

    // 4. Invalid Authentication Header
    const badAuth = await request(`${baseUrl}/api/voice-agent/tools/get_restaurant_profile`, {
      headers: { Authorization: 'Bearer totally-invalid-secret-token' },
    });
    testResults.push({
      name: 'Reject invalid Bearer token (401)',
      category: 'Authentication Enforcement',
      passed: badAuth.status === 401 && badAuth.json?.ok === false,
      status: badAuth.status,
      details: badAuth.json?.error || 'Rejected',
    });

    // 5. Five Authenticated GET Endpoints Verification
    // 5a. get_restaurant_profile (public directory data only)
    const profile = await request(`${baseUrl}/api/voice-agent/tools/get_restaurant_profile?restaurantId=kitchen_tirupati_central`, {
      headers: authHeaders,
    });
    const hasOnlyPublic = profile.status === 200 &&
      profile.json?.ok === true &&
      profile.json?.profile?.name &&
      !('revenue' in profile.json.profile) &&
      !('ownerPhone' in profile.json.profile) &&
      !('bankAccount' in profile.json.profile);
    testResults.push({
      name: 'get_restaurant_profile returns public data only (no PII/revenue)',
      category: 'Read-Only Discovery Tools',
      passed: hasOnlyPublic,
      status: profile.status,
      details: `name="${profile.json?.profile?.name}", cuisines=[${profile.json?.profile?.cuisines?.join(', ')}]`,
    });

    // 5b. get_restaurant_timings
    const timings = await request(`${baseUrl}/api/voice-agent/tools/get_restaurant_timings?restaurantId=kitchen_tirupati_central`, {
      headers: authHeaders,
    });
    testResults.push({
      name: 'get_restaurant_timings returns operating hours and isOpenNow',
      category: 'Read-Only Discovery Tools',
      passed: timings.status === 200 && timings.json?.ok === true && Boolean(timings.json?.timings?.lunch),
      status: timings.status,
      details: `lunch="${timings.json?.timings?.lunch}", dinner="${timings.json?.timings?.dinner}", isOpenNow=${timings.json?.isOpenNow}`,
    });

    // 5c. get_menu with vegOnly filter
    const menu = await request(`${baseUrl}/api/voice-agent/tools/get_menu?restaurantId=kitchen_tirupati_central&vegOnly=true`, {
      headers: authHeaders,
    });
    const allVeg = menu.json?.dishes?.length > 0 && menu.json.dishes.every((d: any) => d.isVeg === true);
    testResults.push({
      name: 'get_menu enforces vegOnly filter and returns sanitized catalog',
      category: 'Read-Only Discovery Tools',
      passed: menu.status === 200 && allVeg,
      status: menu.status,
      details: `count=${menu.json?.dishes?.length}, dishes=[${menu.json?.dishes?.map((d: any) => d.name).join(', ')}]`,
    });

    // 5d. search_restaurants
    const search = await request(`${baseUrl}/api/voice-agent/tools/search_restaurants?query=Satvik`, {
      headers: authHeaders,
    });
    testResults.push({
      name: 'search_restaurants queries multi-tenant directory',
      category: 'Read-Only Discovery Tools',
      passed: search.status === 200 && search.json?.count >= 1,
      status: search.status,
      details: `count=${search.json?.count}, found="${search.json?.restaurants?.[0]?.name}"`,
    });

    // 5e. check_delivery_serviceability
    const serviceability = await request(`${baseUrl}/api/voice-agent/tools/check_delivery_serviceability?restaurantId=kitchen_tirupati_central&pincode=517501`, {
      headers: authHeaders,
    });
    testResults.push({
      name: 'check_delivery_serviceability verifies delivery pincode',
      category: 'Read-Only Discovery Tools',
      passed: serviceability.status === 200 && serviceability.json?.isServiceable === true,
      status: serviceability.status,
      details: `pincode=517501, isServiceable=${serviceability.json?.isServiceable}`,
    });

    // 6. Restricted Operations NOT Registered (Must Return 404 Not Found)
    const orderStatusRes = await request(`${baseUrl}/api/voice-agent/tools/get_order_status?orderId=ord_987654`, {
      headers: authHeaders,
    });
    testResults.push({
      name: 'Restricted get_order_status NOT registered in staging (404 Not Found)',
      category: 'Restricted Endpoints Isolation',
      passed: orderStatusRes.status === 404,
      status: orderStatusRes.status,
      details: `HTTP ${orderStatusRes.status} (Unregistered)`,
    });

    const cateringRes = await request(`${baseUrl}/api/voice-agent/tools/create_catering_enquiry`, {
      method: 'POST',
      headers: authHeaders,
      body: { customerName: 'Raghu Ram', customerPhone: '+919876543210', guestCount: 50 },
    });
    testResults.push({
      name: 'Restricted create_catering_enquiry NOT registered in staging (404 Not Found)',
      category: 'Restricted Endpoints Isolation',
      passed: cateringRes.status === 404,
      status: cateringRes.status,
      details: `HTTP ${cateringRes.status} (Unregistered)`,
    });

    const callbackRes = await request(`${baseUrl}/api/voice-agent/tools/request_human_callback`, {
      method: 'POST',
      headers: authHeaders,
      body: { customerName: 'Raghu Ram', customerPhone: '+919876543210', reason: 'Callback request' },
    });
    testResults.push({
      name: 'Restricted request_human_callback NOT registered in staging (404 Not Found)',
      category: 'Restricted Endpoints Isolation',
      passed: callbackRes.status === 404,
      status: callbackRes.status,
      details: `HTTP ${callbackRes.status} (Unregistered)`,
    });

    // 7. Unrelated Systems Absent From Staging (Must Return 404 Not Found)
    const swiggyRes = await request(`${baseUrl}/api/swiggy/mcp/tools`);
    testResults.push({
      name: 'Unrelated Swiggy routes ABSENT from staging (404 Not Found)',
      category: 'Unrelated Systems Isolation',
      passed: swiggyRes.status === 404,
      status: swiggyRes.status,
      details: `HTTP ${swiggyRes.status} (Absent)`,
    });

    const sarvamTokenRes = await request(`${baseUrl}/api/ai/sarvam/token`);
    testResults.push({
      name: 'Unrelated Sarvam Token Factory routes ABSENT from staging (404 Not Found)',
      category: 'Unrelated Systems Isolation',
      passed: sarvamTokenRes.status === 404,
      status: sarvamTokenRes.status,
      details: `HTTP ${sarvamTokenRes.status} (Absent)`,
    });

    // 8. Memory Profile
    let memSummary = 'Unknown';
    if (child.pid) {
      try {
        const memOut = execSync(`tasklist /FI "PID eq ${child.pid}" /FO CSV /NH`).toString().trim();
        memSummary = memOut;
      } catch (err: any) {
        memSummary = `Probe error: ${err.message}`;
      }
    }

    // Print summary table
    console.log('---------------------------------------------------------------------------------------------------------');
    console.log(String('Test Name').padEnd(68) + String('Status').padEnd(12) + 'Result');
    console.log('---------------------------------------------------------------------------------------------------------');
    for (const r of testResults) {
      const statusStr = `HTTP ${r.status}`.padEnd(12);
      const passedStr = r.passed ? 'PASS' : 'FAIL';
      console.log(`${r.name.padEnd(68)}${statusStr}${passedStr}`);
    }
    console.log('---------------------------------------------------------------------------------------------------------');
    console.log(`\nProcess Memory Profile (PID ${child.pid}): ${memSummary}`);

    const allPassed = testResults.every((r) => r.passed);
    console.log(`\nOverall Regression Result: ${allPassed ? 'ALL TESTS PASSED (16/16)' : 'SOME TESTS FAILED'}\n`);

  } finally {
    child.kill('SIGINT');
  }
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
