/**
 * BhojanOS — Sarvam Voice Agents Provisioning Script (Dry-Run by Default)
 *
 * Previews or executes (when explicitly authorized with --execute):
 *   1. Webhook creation (POST .../webhooks)
 *   2. Inbound telephone deployment (POST .../deployments)
 *
 * Usage:
 *   npx tsx scripts/provision-sarvam-voice-agent.ts --dry-run --step=deployment
 *   npx tsx scripts/provision-sarvam-voice-agent.ts --execute --step=webhook
 *   npx tsx scripts/provision-sarvam-voice-agent.ts --execute --step=deployment --webhook-id=<id>
 */
import {
  buildInboundDeploymentRequest,
  buildSarvamWebhookRegistrationRequest,
  DEFAULT_SARVAM_VOICE_CONFIG,
  getSarvamVoiceAgentConfig,
} from '../backend-lib/marketplace/sarvamVoiceAgentRoutes.js';

export interface ProvisioningCliOptions {
  execute: boolean;
  step: 'all' | 'webhook' | 'deployment';
  webhookId?: string;
  webhookUrl?: string;
}

export function parseProvisioningArgs(argv: string[]): ProvisioningCliOptions {
  const execute = argv.includes('--execute');
  const stepArg = argv.find((a) => a.startsWith('--step='))?.split('=')[1];
  const step: ProvisioningCliOptions['step'] =
    stepArg === 'webhook' || stepArg === 'deployment' ? stepArg : 'all';
  const webhookId = argv.find((a) => a.startsWith('--webhook-id='))?.split('=')[1];
  const webhookUrl = argv.find((a) => a.startsWith('--webhook-url='))?.split('=')[1];
  return { execute, step, webhookId, webhookUrl };
}

const CONFIRMED_SARVAM_CONNECTION_ID = 'c0fb5950-67-4d7b6942-3421';
const CONFIRMED_SARVAM_PHONE_NUMBER = '+918064271788';

export function validateInboundDeploymentPreview(body: Record<string, unknown>) {
  const name = typeof body.name === 'string' ? body.name : '';
  const description = typeof body.description === 'string' ? body.description : '';
  const connList = Array.isArray(body.connection_configs)
    ? (body.connection_configs as Record<string, unknown>[])
    : [];
  const firstConn = connList[0] || {};
  const connId = typeof firstConn.connection_id === 'string' ? firstConn.connection_id : '';
  const phoneList = Array.isArray(firstConn.phone_numbers)
    ? (firstConn.phone_numbers as string[])
    : [];
  const firstPhone = phoneList[0] || '';

  const checks = {
    nameWithin50Chars: name.length > 0 && name.length <= 50,
    nameLength: name.length,
    descriptionWithin150Chars: description.length > 0 && description.length <= 150,
    descriptionLength: description.length,
    appVersionIsInteger: Number.isInteger(body.app_version),
    connectionIdExactMatch: connId === CONFIRMED_SARVAM_CONNECTION_ID,
    phoneNumberExactMatch: firstPhone === CONFIRMED_SARVAM_PHONE_NUMBER,
    phoneNumberIsE164: /^\+[1-9]\d{7,14}$/.test(firstPhone),
    inboundConfigOmitted: !Object.prototype.hasOwnProperty.call(body, 'inbound_config'),
    webhookConfigOmitted: !Object.prototype.hasOwnProperty.call(body, 'webhook_config'),
  };

  const valid =
    checks.nameWithin50Chars &&
    checks.descriptionWithin150Chars &&
    checks.appVersionIsInteger &&
    checks.connectionIdExactMatch &&
    checks.phoneNumberExactMatch &&
    checks.phoneNumberIsE164 &&
    checks.inboundConfigOmitted;

  return { valid, checks };
}

export function buildProvisioningPreview(options: ProvisioningCliOptions) {
  const cfg = getSarvamVoiceAgentConfig();
  const redactedHeaders = {
    'Content-Type': 'application/json',
    'X-API-Key': '<REDACTED:SARVAM_VOICE_AGENTS_API_KEY>',
  };

  const deploymentReq = buildInboundDeploymentRequest(cfg, {
    name: 'BhojanOS-Inbound-Sales',
    description: 'BhojanOS 24/7 Sales and Onboarding.',
    webhookId: options.webhookId || cfg.webhookId || undefined,
  });

  const deploymentValidation = validateInboundDeploymentPreview(deploymentReq.body);

  const schemaDiscrepancy = {
    resolved: false,
    reason:
      'Sarvam Create Deployment docs (docs.sarvam.ai/voice-agents/api/deployments/create.md) contain an internal discrepancy: main request examples and field table specify connection_configs[].phone_numbers (string[]), while the ConnectionConfig type definition specifies connection_id and agent_phone_number (string). Cannot be resolved definitively without a live API request.',
    selectedPreviewProperty: 'connection_configs[].phone_numbers',
    alternativePropertyInTypeDef: 'connection_configs[].agent_phone_number',
  };

  if (options.step === 'deployment') {
    return {
      mode: options.execute ? 'EXECUTE' : 'DRY_RUN',
      step: 'deployment',
      apiKeyConfigured: Boolean(cfg.apiKey),
      url: deploymentReq.endpoint,
      headers: redactedHeaders,
      body: deploymentReq.body,
      validation: deploymentValidation,
      schemaDiscrepancy,
    };
  }

  const webhookPreview = buildSarvamWebhookRegistrationRequest(
    cfg,
    options.webhookUrl || 'https://manaintibojanam-backend.onrender.com/api/public/sarvam/voice-agent-webhook',
  );

  return {
    mode: options.execute ? 'EXECUTE' : 'DRY_RUN',
    step: options.step,
    apiKeyConfigured: Boolean(cfg.apiKey),
    webhookPreview: {
      url: webhookPreview.endpoint,
      headers: redactedHeaders,
      body: webhookPreview.body,
    },
    deploymentPreview: {
      url: deploymentReq.endpoint,
      headers: redactedHeaders,
      body: deploymentReq.body,
      validation: deploymentValidation,
      schemaDiscrepancy,
    },
  };
}

async function runCli() {
  const opts = parseProvisioningArgs(process.argv.slice(2));
  const preview = buildProvisioningPreview(opts);

  if (!opts.execute) {
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  const cfg = getSarvamVoiceAgentConfig();
  if (!cfg.apiKey) {
    console.error('ERROR: SARVAM_VOICE_AGENTS_API_KEY is not set.');
    process.exitCode = 1;
    return;
  }

  let resolvedWebhookId = opts.webhookId || cfg.webhookId;

  if (opts.step === 'all' || opts.step === 'webhook') {
    const webhookReq = buildSarvamWebhookRegistrationRequest(
      cfg,
      opts.webhookUrl || 'https://manaintibojanam-backend.onrender.com/api/public/sarvam/voice-agent-webhook',
    );
    const res = await fetch(webhookReq.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': cfg.apiKey,
      },
      body: JSON.stringify(webhookReq.body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      console.error('Webhook creation failed:', res.status, data);
      process.exitCode = 1;
      return;
    }
    resolvedWebhookId = String(data.webhook_id || '');
    console.log('Webhook created. webhook_id:', resolvedWebhookId);
    console.log(
      'IMPORTANT: Copy the one-time signing_secret from Sarvam response into Render as SARVAM_VOICE_WEBHOOK_SIGNING_SECRET.',
    );
  }

  if (opts.step === 'all' || opts.step === 'deployment') {
    const deployReq = buildInboundDeploymentRequest(cfg, {
      name: 'BhojanOS-Inbound-Sales',
      description: 'BhojanOS 24/7 Sales and Onboarding.',
      webhookId: resolvedWebhookId || undefined,
    });
    const res = await fetch(deployReq.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': cfg.apiKey,
      },
      body: JSON.stringify(deployReq.body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      console.error('Inbound deployment failed:', res.status, data);
      process.exitCode = 1;
      return;
    }
    console.log('Inbound deployment activated:', {
      deployment_id: data.deployment_id,
      app_id: deployReq.body.app_id,
      app_version: deployReq.body.app_version,
    });
  }
}

const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('provision-sarvam-voice-agent');

if (isDirectRun) {
  void runCli();
}
