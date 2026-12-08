import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { FieldValue } from 'firebase-admin/firestore';
import { registerBhojanosLeadRoutes } from '../bhojanosLeadRoutes.js';
import { shouldBypassTenantValidation } from '../../shared/tenantBypassPolicy.js';

function createMockDb() {
  const store = new Map<string, Record<string, unknown>>();
  return {
    store,
    db: {
      collection: (name: string) => ({
        doc: (id: string) => {
          const key = `${name}/${id}`;
          return {
            get: async () => ({
              exists: store.has(key),
              id,
              data: () => store.get(key),
            }),
            create: async (data: Record<string, unknown>) => {
              if (store.has(key)) {
                const err: any = new Error('6 ALREADY_EXISTS: Document already exists');
                err.code = 6;
                throw err;
              }
              store.set(key, data);
            },
            set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
              if (opts?.merge && store.has(key)) {
                const existing = store.get(key) || {};
                const next = { ...existing };
                for (const [k, v] of Object.entries(data)) {
                  if (v && typeof v === 'object' && (v as any).operand !== undefined) {
                    next[k] = Number(existing[k] || 0) + Number((v as any).operand);
                  } else {
                    next[k] = v;
                  }
                }
                store.set(key, next);
              } else {
                const next: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(data)) {
                  if (v && typeof v === 'object' && (v as any).operand !== undefined) {
                    next[k] = Number((v as any).operand);
                  } else {
                    next[k] = v;
                  }
                }
                store.set(key, next);
              }
            },
            update: async (data: Record<string, unknown>) => {
              if (!store.has(key)) {
                throw new Error('NOT_FOUND');
              }
              const existing = store.get(key) || {};
              store.set(key, { ...existing, ...data });
            },
          };
        },
      }),
    } as any,
  };
}

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    customerName: 'Suresh Reddy',
    businessName: 'Spice Garden Kitchen',
    businessType: 'cloud_kitchen',
    city: 'Hyderabad',
    outletCount: 2,
    currentPos: 'Petpooja',
    primaryPainPoint: 'High aggregator commissions',
    interestedFeatures: ['Direct Ordering', 'Voice AI', 'POS'],
    mobileNumber: '9876543210',
    contactPreference: 'whatsapp',
    contactConsent: 'GRANTED',
    preferredContactTime: 'Tomorrow 11:00 AM',
    leadTemperature: 'hot',
    leadSummary: 'Interested in direct ordering + voice assistant for 2 outlets.',
    callSummary: 'Spoke with owner Suresh; wants demo tomorrow morning.',
    interactionId: 'samvaad_int_001',
    source: 'sarvam_samvaad',
    channel: 'voice',
    ...overrides,
  };
}

async function startTestServer(
  leadApiKey = 'test-bhojanos-lead-key-123',
  options?: { allowSuperadmin?: boolean },
) {
  const { store, db } = createMockDb();
  const app = express();
  app.use(express.json());
  const requireSuperadmin = (req: any, res: any, next: any) => {
    if (options?.allowSuperadmin && req.header('authorization') === 'Bearer super-token') {
      req.user = { uid: 'super_uid_1', email: 'super@bhojanos.com' };
      return next();
    }
    if (!req.header('authorization')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return res.status(403).json({ error: 'Forbidden' });
  };
  registerBhojanosLeadRoutes(app, db, {
    leadApiKey,
    fieldValue: FieldValue,
    requireSuperadmin,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    store,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

describe('BhojanOS Lead Registration API (POST /api/public/leads/bhojanos)', () => {
  it('bypasses tenant validation only for POST /api/public/leads/bhojanos', () => {
    assert.equal(shouldBypassTenantValidation('/api/public/leads/bhojanos', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/public/leads/bhojanos', 'GET'), false);
  });

  it('registers a valid lead with GRANTED consent, NEW status, UNVERIFIED mobile, and consent metadata', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const res = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify(validPayload()),
      });
      const body = await res.json();
      assert.equal(res.status, 201);
      assert.equal(body.success, true);
      assert.equal(body.status, 'NEW');
      assert.ok(typeof body.leadId === 'string' && body.leadId.startsWith('lead_'));

      const saved = store.get(`salesPipeline/${body.leadId}`);
      assert.ok(saved);
      assert.equal(saved.status, 'NEW');
      assert.equal(saved.stage, 'new');
      assert.equal(saved.mobileVerificationStatus, 'UNVERIFIED');
      assert.equal(saved.mobileNumber, '+919876543210');
      assert.equal(saved.customerName, 'Suresh Reddy');
      assert.equal(saved.businessName, 'Spice Garden Kitchen');
      assert.equal(saved.interactionId, 'samvaad_int_001');
      assert.equal((saved.consent as any).status, 'GRANTED');
      assert.ok(typeof (saved.consent as any).grantedAt === 'string');
      assert.ok(typeof (saved.consent as any).purpose === 'string');
    } finally {
      close();
    }
  });

  it('rejects declined or missing contactConsent without persisting', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      for (const consent of ['DECLINED', 'DENIED', '', false, undefined]) {
        const res = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
          },
          body: JSON.stringify(validPayload({ contactConsent: consent })),
        });
        assert.equal(res.status, 400);
      }
      assert.equal(store.size, 0);
    } finally {
      close();
    }
  });

  it('rejects missing or invalid mobileNumber without persisting', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      for (const mobile of ['', '12345', 'abcdefghij', undefined]) {
        const res = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
          },
          body: JSON.stringify(validPayload({ mobileNumber: mobile })),
        });
        assert.equal(res.status, 400);
      }
      assert.equal(store.size, 0);
    } finally {
      close();
    }
  });

  it('rejects missing or invalid x-bhojanos-lead-key with 401 and unconfigured key with 503', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const rMissing = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validPayload()),
      });
      assert.equal(rMissing.status, 401);

      const rInvalid = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'wrong-key',
        },
        body: JSON.stringify(validPayload()),
      });
      assert.equal(rInvalid.status, 401);
      assert.equal(store.size, 0);
    } finally {
      close();
    }

    const unconfigured = await startTestServer('');
    try {
      const r503 = await fetch(`${unconfigured.baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'any',
        },
        body: JSON.stringify(validPayload()),
      });
      assert.equal(r503.status, 503);
    } finally {
      unconfigured.close();
    }
  });

  it('prevents duplicate lead registration for the same interactionId', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const first = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify(validPayload({ interactionId: 'dup_int_999' })),
      });
      assert.equal(first.status, 201);
      const firstBody = await first.json();

      const second = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify(validPayload({ interactionId: 'dup_int_999' })),
      });
      assert.equal(second.status, 409);
      const secondBody = await second.json();
      assert.equal(secondBody.duplicate, true);
      assert.equal(secondBody.leadId, firstBody.leadId);
      assert.equal(store.size, 1);
    } finally {
      close();
    }
  });

  it('rejects validation failures (missing names, invalid outletCount, invalid leadTemperature)', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const invalidCases = [
        validPayload({ customerName: 'A' }),
        validPayload({ businessName: '' }),
        validPayload({ outletCount: 0 }),
        validPayload({ outletCount: 'many' }),
        validPayload({ leadTemperature: 'boiling' }),
        validPayload({ interestedFeatures: 12345 }),
      ];

      for (const payload of invalidCases) {
        const res = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
          },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400);
      }
      assert.equal(store.size, 0);
    } finally {
      close();
    }
  });
});

describe('Samvaad Webhook, Website Complete Proxy, Funnel & Super Admin Lead Updates', () => {
  it('bypasses tenant validation for samvaad webhook, complete proxy, and funnel analytics POST routes', () => {
    assert.equal(shouldBypassTenantValidation('/api/public/leads/samvaad-webhook', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/public/samvaad/complete', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/public/analytics/lead-funnel', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/public/samvaad/complete', 'GET'), false);
  });

  it('maps Samvaad snake_case payload on POST /api/public/leads/samvaad-webhook and persists to salesPipeline', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const res = await fetch(`${baseUrl}/api/public/leads/samvaad-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify({
          interaction_id: 'sv_call_888',
          channel: 'voice',
          output_variables: {
            customer_name: 'Ananya Rao',
            business_name: 'Deccan Biryani House',
            business_type: 'Restaurant',
            city: 'Hyderabad',
            outlet_count: 3,
            current_pos: 'Manual',
            primary_pain_point: 'Online Commissions',
            interested_features: 'Direct Ordering, Smart KDS',
            mobile_number: '9848012345',
            contact_preference: 'WHATSAPP',
            contact_consent: 'Yes, I agree',
            preferred_contact_time: 'Evening 6 PM',
            lead_temperature: 'NURTURE',
            lead_summary: '3-outlet biryani brand looking to cut commission.',
          },
          call_summary: 'Customer spoke in Telugu & English; explicitly agreed to callback.',
        }),
      });
      const body = await res.json();
      assert.equal(res.status, 201);
      assert.equal(body.success, true);
      assert.equal(body.status, 'NEW');
      const saved = store.get(`salesPipeline/${body.leadId}`);
      assert.ok(saved);
      assert.equal(saved.customerName, 'Ananya Rao');
      assert.equal(saved.businessName, 'Deccan Biryani House');
      assert.equal(saved.mobileNumber, '+919848012345');
      assert.equal(saved.source, 'sarvam_samvaad');
      assert.equal((saved.consent as any).status, 'GRANTED');
    } finally {
      close();
    }
  });

  it('skips creating a lead cleanly (200 skipped: true) when Samvaad webhook reports declined consent or missing mobile', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const declined = await fetch(`${baseUrl}/api/public/leads/samvaad-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify({
          interaction_id: 'sv_call_declined',
          output_variables: {
            customer_name: 'Visitor',
            business_name: 'Demo Cafe',
            mobile_number: '9848012345',
            contact_consent: 'No, do not contact me',
          },
        }),
      });
      assert.equal(declined.status, 200);
      const declinedBody = await declined.json();
      assert.equal(declinedBody.skipped, true);
      assert.equal(declinedBody.leadCreated, false);

      const noMobile = await fetch(`${baseUrl}/api/public/leads/samvaad-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify({
          interaction_id: 'sv_call_nomobile',
          output_variables: {
            customer_name: 'Visitor 2',
            business_name: 'Demo Cafe 2',
            contact_consent: 'GRANTED',
          },
        }),
      });
      assert.equal(noMobile.status, 200);
      const noMobileBody = await noMobile.json();
      assert.equal(noMobileBody.skipped, true);
      assert.equal(noMobileBody.leadCreated, false);
      assert.equal(store.size, 0);
    } finally {
      close();
    }
  });

  it('creates website lead via POST /api/public/samvaad/complete without requiring browser API key and rejects non-GRANTED consent', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const denied = await fetch(`${baseUrl}/api/public/samvaad/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validPayload({ contactConsent: 'DECLINED', interactionId: 'web_1' })),
      });
      assert.equal(denied.status, 400);
      assert.equal(store.size, 0);

      const ok = await fetch(`${baseUrl}/api/public/samvaad/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          validPayload({
            interactionId: 'web_2',
            source: 'attempted_spoof',
            channel: 'web_chat',
          }),
        ),
      });
      assert.equal(ok.status, 201);
      const body = await ok.json();
      const saved = store.get(`salesPipeline/${body.leadId}`);
      assert.ok(saved);
      assert.equal(saved.source, 'bhojanos_website');
      assert.equal(saved.status, 'NEW');
    } finally {
      close();
    }
  });

  it('increments funnel counters via POST /api/public/analytics/lead-funnel', async () => {
    const { store, baseUrl, close } = await startTestServer();
    try {
      const bad = await fetch(`${baseUrl}/api/public/analytics/lead-funnel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'invalid_event' }),
      });
      assert.equal(bad.status, 400);

      for (const evt of ['website_visit', 'widget_open', 'consent_granted']) {
        const res = await fetch(`${baseUrl}/api/public/analytics/lead-funnel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: evt }),
        });
        assert.equal(res.status, 202);
      }
      const doc = store.get('platform_analytics/lead_funnel');
      assert.ok(doc);
      assert.equal(doc.website_visit, 1);
      assert.equal(doc.widget_open, 1);
      assert.equal(doc.consent_granted, 1);
    } finally {
      close();
    }
  });

  it('protects PATCH /api/platform/leads/:leadId with Super Admin auth and updates workflow statuses', async () => {
    const { store, baseUrl, close } = await startTestServer('test-bhojanos-lead-key-123', {
      allowSuperadmin: true,
    });
    try {
      const createRes = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'test-bhojanos-lead-key-123',
        },
        body: JSON.stringify(validPayload({ interactionId: 'crm_flow_1' })),
      });
      const { leadId } = await createRes.json();

      const unauth = await fetch(`${baseUrl}/api/platform/leads/${leadId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'DEMO_SCHEDULED' }),
      });
      assert.equal(unauth.status, 401);

      const forbidden = await fetch(`${baseUrl}/api/platform/leads/${leadId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer regular-user-token',
        },
        body: JSON.stringify({ status: 'DEMO_SCHEDULED' }),
      });
      assert.equal(forbidden.status, 403);

      const patchDemo = await fetch(`${baseUrl}/api/platform/leads/${leadId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer super-token',
        },
        body: JSON.stringify({
          status: 'DEMO_SCHEDULED',
          assignedTo: 'founder@bhojanos.com',
          followUpNotes: 'Scheduled for 4 PM Zoom',
          nextFollowUpAt: '2026-12-09T16:00',
        }),
      });
      assert.equal(patchDemo.status, 200);
      const demoBody = await patchDemo.json();
      assert.equal(demoBody.status, 'DEMO_SCHEDULED');
      assert.equal(demoBody.stage, 'demo_scheduled');

      const patchConverted = await fetch(`${baseUrl}/api/platform/leads/${leadId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer super-token',
        },
        body: JSON.stringify({
          status: 'CONVERTED',
          convertedTenantId: 'spice-garden-hyd',
        }),
      });
      assert.equal(patchConverted.status, 200);
      const saved = store.get(`salesPipeline/${leadId}`);
      assert.ok(saved);
      assert.equal(saved.status, 'CONVERTED');
      assert.equal(saved.convertedTenantId, 'spice-garden-hyd');
    } finally {
      close();
    }
  });

  it('enforces x-bhojanos-lead-key (401/503) on samvaad-webhook and prevents duplicate leads across tool and website fallback', async () => {
    const unconfigured = await startTestServer('');
    try {
      const res503 = await fetch(`${unconfigured.baseUrl}/api/public/leads/samvaad-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-bhojanos-lead-key': 'any' },
        body: JSON.stringify({}),
      });
      assert.equal(res503.status, 503);
    } finally {
      unconfigured.close();
    }

    const { store, baseUrl, close } = await startTestServer('secret-lead-key');
    try {
      const res401 = await fetch(`${baseUrl}/api/public/leads/samvaad-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-bhojanos-lead-key': 'wrong-key' },
        body: JSON.stringify({}),
      });
      assert.equal(res401.status, 401);

      const sharedInteractionId = '20261209/80da08e2-00:36:23-shared-test';
      const first = await fetch(`${baseUrl}/api/public/leads/bhojanos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': 'secret-lead-key',
        },
        body: JSON.stringify(validPayload({ interactionId: sharedInteractionId })),
      });
      assert.equal(first.status, 201);
      const firstBody = await first.json();

      const fallbackRetry = await fetch(`${baseUrl}/api/public/samvaad/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          validPayload({ interactionId: sharedInteractionId, channel: 'web_voice' }),
        ),
      });
      assert.equal(fallbackRetry.status, 409);
      const retryBody = await fallbackRetry.json();
      assert.equal(retryBody.duplicate, true);
      assert.equal(retryBody.leadId, firstBody.leadId);
      assert.equal(store.size, 1);
    } finally {
      close();
    }
  });
});
