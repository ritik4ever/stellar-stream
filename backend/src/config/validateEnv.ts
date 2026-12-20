import { z } from 'zod';
import { logger } from '../logger';
import { validateRotationConfig } from "./validateRotation";
/**
 * Validates Soroban-related environment variables at startup.
 * Fails fast with helpful messages if config is invalid.
 * Distinguishes between required and optional config.
 * Allows local non-chain development to run intentionally.
 */

// Stellar contract ID format: 56 chars, starts with C, RFC 4648 base32 (A-Z, 2-7)
const stellarAccountIdSchema = z
  .string()
  .length(56, 'must be exactly 56 characters')
  .regex(/^C/, 'must start with C (contract)')
  .regex(
    /^C[A-Z2-7]{55}$/,
    'must contain only valid Stellar base32 characters (A-Z, 2-7)',
  );

// Stellar secret key format: 56 chars, starts with S, RFC 4648 base32 (A-Z, 2-7)
const stellarSecretKeySchema = z
  .string()
  .length(56, 'must be exactly 56 characters')
  .regex(/^S/, 'must start with S')
  .regex(
    /^S[A-Z2-7]{55}$/,
    'must contain only valid Stellar base32 characters (A-Z, 2-7)',
  );

// HTTP(S) URL validation (rejects non-http(s) schemes such as ftp:, file:, javascript:)
const urlSchema = z
  .string()
  .url('must be a valid URL')
  .refine(
    (value: string) => {
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          parsed.hostname.length > 0
        );
      } catch {
        return false;
      }
    },
    { message: 'must use http:// or https:// protocol' },
  );

// ---------------------------------------------------------------------------
// Stellar network selection (issue #1205)
//
// STELLAR_NETWORK chooses a network profile: "testnet" (default) or "mainnet"
// (aliases: "public", "main"). Each profile carries the well-known public
// endpoints so the other checks can tell a testnet RPC URL from a mainnet one
// and fail fast on a mismatch instead of surfacing later as signing or lookup
// failures on-chain. See DEPLOYMENT.md, "Network selection".
// ---------------------------------------------------------------------------
const NETWORK_PROFILES = {
  testnet: {
    rpcUrl: 'https://soroban-testnet.stellar.org:443',
    networkPassphrase: 'Test SDF Network ; September 2015',
  },
  mainnet: {
    rpcUrl: 'https://soroban-rpc.stellar.org:443',
    networkPassphrase: 'Public Global Stellar Network ; September 2015',
  },
} as const;

export type StellarNetworkName = keyof typeof NETWORK_PROFILES;

const MAINNET_ALIASES = new Set(['mainnet', 'public', 'main']);
const TESTNET_ALIASES = new Set(['testnet', 'test']);

/**
 * Resolves the Stellar network before the legacy env-var mapping in
 * validateEnv() overwrites process.env.STELLAR_NETWORK with the passphrase
 * (documented fallback: STELLAR_NETWORK falls back to NETWORK_PASSPHRASE).
 */
function resolveStellarNetwork(): { name: StellarNetworkName; source: string } {
  const rawValue = process.env.STELLAR_NETWORK?.trim();
  if (rawValue) {
    // Tolerate re-entry: the legacy mapping below copies NETWORK_PASSPHRASE into
    // STELLAR_NETWORK when it was unset, so a passphrase in STELLAR_NETWORK is a
    // valid network signal, not a typo.
    if (rawValue === NETWORK_PROFILES.testnet.networkPassphrase) {
      return { name: 'testnet', source: 'NETWORK_PASSPHRASE' };
    }
    if (rawValue === NETWORK_PROFILES.mainnet.networkPassphrase) {
      return { name: 'mainnet', source: 'NETWORK_PASSPHRASE' };
    }
    const raw = rawValue.toLowerCase();
    if (TESTNET_ALIASES.has(raw)) {
      return { name: 'testnet', source: 'STELLAR_NETWORK' };
    }
    if (MAINNET_ALIASES.has(raw)) {
      return { name: 'mainnet', source: 'STELLAR_NETWORK' };
    }
    logger.error(
      { stellarNetwork: process.env.STELLAR_NETWORK },
      'STELLAR_NETWORK validation failed',
    );
    logger.error(
      'STELLAR_NETWORK must be "testnet" or "mainnet" (aliases: "public", "main")',
    );
    process.exit(1);
    throw new Error('Environment validation failed');
  }

  const rotation = validateRotationConfig(process.env);
rotation.warnings.forEach((w) => logger.warn(w));
if (rotation.errors.length > 0) {
  rotation.errors.forEach((e) => logger.error(`Invalid secrets rotation config: ${e}`));
  process.exit(1);
}

  if (
    process.env.NETWORK_PASSPHRASE ===
    NETWORK_PROFILES.mainnet.networkPassphrase
  ) {
    return { name: 'mainnet', source: 'NETWORK_PASSPHRASE' };
  }
  return { name: 'testnet', source: 'default' };
}

/**
 * Cross-checks the selected network against the endpoints and passphrase that
 * are actually configured, so a testnet/mainnet mismatch fails at startup
 * instead of being discovered on-chain.
 *
 * Hard failures (exit 1):
 *  - mainnet selected but a testnet RPC endpoint is configured (or vice versa)
 *  - the well-known passphrase of the opposite network is configured
 *
 * Warnings (startup continues):
 *  - mainnet selected but ADMIN_API_KEY / JWT_SECRET are unset
 *
 * Custom passphrases (local standalone nodes, futurenet) are allowed: only the
 * well-known opposite-network passphrase is treated as a misconfiguration.
 */
function validateNetworkConsistency(network: StellarNetworkName): void {
  const profile = NETWORK_PROFILES[network];
  const opposite: StellarNetworkName =
    network === 'mainnet' ? 'testnet' : 'mainnet';
  const oppositeProfile = NETWORK_PROFILES[opposite];

  const rpcUrl = process.env.SOROBAN_RPC_URL || process.env.RPC_URL || '';
  const explicitRpc = rpcUrl.length > 0;

  // Classify the host only; provider tokens in paths or query parameters may
  // themselves contain words such as "mainnet" or "testnet".
  let rpcHostname = '';
  try {
    rpcHostname = new URL(rpcUrl).hostname;
  } catch {
    // URL format validation below reports malformed values without echoing them.
  }
  const rpcTargetsMainnet =
    explicitRpc &&
    (/mainnet/i.test(rpcHostname) || rpcUrl === NETWORK_PROFILES.mainnet.rpcUrl);
  const rpcTargetsTestnet = explicitRpc && /testnet/i.test(rpcHostname);

  if (network === 'mainnet' && rpcTargetsTestnet) {
    logger.error(
      { rpcUrl: redactUrlForConfigLog(rpcUrl) },
      'network configuration mismatch',
    );
    logger.error(
      `STELLAR_NETWORK=mainnet but RPC_URL points at a testnet endpoint. ` +
        `Set RPC_URL=${NETWORK_PROFILES.mainnet.rpcUrl} (or your mainnet RPC provider), or use STELLAR_NETWORK=testnet.`,
    );
    process.exit(1);
    throw new Error('Environment validation failed');
  }
  if (network === 'testnet' && rpcTargetsMainnet) {
    logger.error(
      { rpcUrl: redactUrlForConfigLog(rpcUrl) },
      'network configuration mismatch',
    );
    logger.error(
      `STELLAR_NETWORK=testnet but RPC_URL points at a mainnet endpoint. ` +
        `Set RPC_URL=${NETWORK_PROFILES.testnet.rpcUrl} or remove it to use the testnet default.`,
    );
    process.exit(1);
    throw new Error('Environment validation failed');
  }
  const passphrase = process.env.NETWORK_PASSPHRASE;
  if (passphrase === oppositeProfile.networkPassphrase) {
    logger.error('network configuration mismatch');
    logger.error(
      `NETWORK_PASSPHRASE is the ${opposite} passphrase but STELLAR_NETWORK=${network} ` +
        `(expected the ${network} passphrase). Align NETWORK_PASSPHRASE with STELLAR_NETWORK.`,
    );
    process.exit(1);
    throw new Error('Environment validation failed');
  }

  if (network === 'mainnet') {
    if (!process.env.ADMIN_API_KEY) {
      logger.warn(
        'STELLAR_NETWORK=mainnet without ADMIN_API_KEY — admin endpoints will be inaccessible',
      );
    }
    if (!process.env.JWT_SECRET) {
      logger.warn(
        'STELLAR_NETWORK=mainnet without JWT_SECRET — JWT authentication will not be configured',
      );
    }
  }
}

// Port validation
const portSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => !isNaN(val) && val > 0 && val < 65536, {
    message: 'must be a valid port number (1-65535)',
  });

// Indexer poll interval validation
const indexerPollIntervalSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => !isNaN(val) && val >= 5000, {
    message: 'must be a valid number >= 5000 (minimum 5 seconds)',
  });

// Reconciliation job interval validation
const reconciliationIntervalSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => !isNaN(val) && val >= 10000, {
    message: 'must be a valid number >= 10000 (minimum 10 seconds)',
  });

// Archive job interval validation
const archiveCronIntervalSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => !isNaN(val) && val >= 60000, {
    message: 'must be a valid number >= 60000 (minimum 1 minute)',
  });

// Indexer fallback polling interval validation
const fallbackPollIntervalSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => !isNaN(val) && val >= 1000, {
    message: 'must be a valid number >= 1000 (minimum 1 second)',
  });

const nonNegativeIntegerSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => Number.isInteger(val) && val >= 0, {
    message: 'must be a non-negative integer',
  });

const positiveIntegerSchema = z
  .string()
  .transform((val: string) => parseInt(val, 10))
  .refine((val: number) => Number.isInteger(val) && val > 0, {
    message: 'must be a positive integer',
  });

// Admin API key validation
const adminApiKeySchema = z
  .string()
  .min(32, 'must be at least 32 characters for security');

// Environment config schema
const envSchema = z.object({
  PORT: portSchema.optional().default(3001),
  CONTRACT_ID: z.string().optional(),
  STELLAR_CONTRACT_ID: z.string().optional(),
  SERVER_PRIVATE_KEY: z.string().optional(),
  RPC_URL: z
    .string()
    .optional()
    .default('https://soroban-testnet.stellar.org:443'),
  SOROBAN_RPC_URL: z.string().optional(),
  NETWORK_PASSPHRASE: z
    .string()
    .optional()
    .default('Test SDF Network ; September 2015'),
  STELLAR_NETWORK: z.string().optional(),
  ALLOWED_ASSETS: z.string().optional().default('USDC,XLM'),
  DB_PATH: z.string().optional().default('backend/data/streams.db'),
  WEBHOOK_DESTINATION_URL: z.string().optional(),
  WEBHOOK_SIGNING_SECRET: z.string().optional(),
  JWT_SECRET: z.string().optional(),
  SERVER_SIGNING_KEY: z.string().optional(),
  DOMAIN: z.string().optional().default('localhost'),
  SOROBAN_DISABLED: z.string().optional(),
  INDEXER_POLL_INTERVAL_MS: indexerPollIntervalSchema.optional().default(10000),
  RECONCILIATION_INTERVAL_MS: reconciliationIntervalSchema
    .optional()
    .default(60000),
  ARCHIVE_CRON_INTERVAL_MS: archiveCronIntervalSchema
    .optional()
    .default(86400000),
  INDEXER_FALLBACK_POLLING_ENABLED: z.string().optional().default('false'),
  INDEXER_FALLBACK_POLL_INTERVAL_MS: fallbackPollIntervalSchema
    .optional()
    .default(10000),
  WEBHOOK_MONITOR_PENDING_WARN_THRESHOLD: positiveIntegerSchema
    .optional()
    .default(100),
  WEBHOOK_MONITOR_RETRY_DUE_WARN_THRESHOLD: positiveIntegerSchema
    .optional()
    .default(10),
  WEBHOOK_MONITOR_DEAD_LETTER_ALERT_THRESHOLD: positiveIntegerSchema
    .optional()
    .default(1),
  INDEXER_MONITOR_MAX_LEDGER_LAG: nonNegativeIntegerSchema
    .optional()
    .default(100),
  INDEXER_MONITOR_MAX_CONSECUTIVE_ERRORS: positiveIntegerSchema
    .optional()
    .default(5),
  ALLOWED_ORIGINS: z.string().optional(),
});

export interface ValidatedConfig {
  port: number;
  /** Resolved network profile: "testnet" (default) or "mainnet". */
  stellarNetwork: StellarNetworkName;
  sorobanEnabled: boolean;
  contractId: string | null;
  serverPrivateKey: string | null;
  rpcUrl: string;
  networkPassphrase: string;
  allowedAssets: string[];
  dbPath: string;
  webhookDestinationUrl: string | null;
  webhookSigningSecret: string | null;
  jwtSecret: string | undefined;
  serverSigningKey: string | null;
  domain: string;
  indexerPollIntervalMs: number;
  reconciliationIntervalMs: number;
  archiveCronIntervalMs: number;
  indexerFallbackPollingEnabled: boolean;
  indexerFallbackPollIntervalMs: number;
  webhookMonitorPendingWarnThreshold: number;
  webhookMonitorRetryDueWarnThreshold: number;
  webhookMonitorDeadLetterAlertThreshold: number;
  indexerMonitorMaxLedgerLag: number;
  indexerMonitorMaxConsecutiveErrors: number;
  adminApiKey: string | null;
  allowedOrigins: string | undefined;
}

const SENSITIVE_CONFIG_KEY_REGEX = /(secret|token|password|signature|key)/i;
const EMBEDDED_URL_CREDENTIALS_REGEX = /:\/\/[^/\s]*@/;

export function redactUrlForConfigLog(value: string): string {
  try {
    const url = new URL(value);
    if (url.username) url.username = '[REDACTED]';
    if (url.password) url.password = '[REDACTED]';
    for (const key of Array.from(url.searchParams.keys())) {
      if (SENSITIVE_CONFIG_KEY_REGEX.test(key)) {
        url.searchParams.set(key, '[REDACTED]');
      }
    }
    return url.toString();
  } catch {
    return SENSITIVE_CONFIG_KEY_REGEX.test(value) ||
      EMBEDDED_URL_CREDENTIALS_REGEX.test(value)
      ? '[REDACTED_INVALID_URL]'
      : value;
  }
}

export function validateEnv(): ValidatedConfig {
  // Resolve the selected Stellar network first, before the legacy mapping below
  // overwrites process.env.STELLAR_NETWORK with the passphrase, and fail fast on
  // an unknown value or a testnet/mainnet endpoint mismatch (issue #1205).
  const network = resolveStellarNetwork();
  validateNetworkConsistency(network.name);

  // Derive normalized values locally so process.env is not mutated until all
  // validation checks pass. On failure, process.env remains unchanged, making
  // fix-and-retry or local rollback to SOROBAN_DISABLED=true explicit and safe.
  const configuredRpcUrl = process.env.SOROBAN_RPC_URL || process.env.RPC_URL;
  const effectiveRpcUrl =
    configuredRpcUrl || NETWORK_PROFILES[network.name].rpcUrl;
  const effectiveNetworkPassphrase =
    process.env.NETWORK_PASSPHRASE ||
    NETWORK_PROFILES[network.name].networkPassphrase;

  // Parse environment variables against a non-mutating snapshot
  const parsed = envSchema.safeParse({
    ...process.env,
    RPC_URL: effectiveRpcUrl,
    SOROBAN_RPC_URL: effectiveRpcUrl,
    NETWORK_PASSPHRASE: effectiveNetworkPassphrase,
  });

  if (!parsed.success) {
    logger.error(
      { issues: parsed.error.issues },
      'environment validation failed',
    );
    parsed.error.issues.forEach((issue: z.ZodIssue) => {
      const envVar = issue.path.join('.');
      logger.error(
        { envVar, issue: issue.message },
        'environment variable validation issue',
      );
    });
    process.exit(1);
    throw new Error('Environment validation failed'); // Ensure execution stops in tests
  }

  const env = parsed.data;
  const isProduction = process.env.NODE_ENV === 'production';
  const sorobanDisabled =
    process.env.SOROBAN_DISABLED?.toLowerCase() === 'true';

  if (sorobanDisabled && (isProduction || network.name === 'mainnet')) {
    logger.error(
      'SOROBAN_DISABLED=true is only allowed for non-production testnet runs; configure CONTRACT_ID and SERVER_PRIVATE_KEY for production or mainnet.',
    );
    process.exit(1);
    throw new Error('Environment validation failed');
  }

  // Validate explicitly configured RPC_URL / SOROBAN_RPC_URL regardless of
  // SOROBAN_DISABLED so malformed URLs fail fast instead of surfacing later.
  if (configuredRpcUrl) {
    const rpcValidation = urlSchema.safeParse(effectiveRpcUrl);
    if (!rpcValidation.success) {
      logger.error(
        { rpcUrl: redactUrlForConfigLog(effectiveRpcUrl) },
        'RPC_URL validation failed',
      );
      rpcValidation.error.issues.forEach((issue: z.ZodIssue) => {
        logger.error({ issue: issue.message }, 'RPC_URL validation issue');
      });
      process.exit(1);
      throw new Error('Environment validation failed');
    }
  }

  if (!sorobanDisabled) {
    // CONTRACT_ID and SERVER_PRIVATE_KEY are required for Soroban operations
    if (!env.CONTRACT_ID || !env.SERVER_PRIVATE_KEY) {
      const missingConfig = [
        !env.CONTRACT_ID && 'CONTRACT_ID',
        !env.SERVER_PRIVATE_KEY && 'SERVER_PRIVATE_KEY',
      ].filter(Boolean);
      logger.error(
        {
          outcome: 'blocked',
          outcomeCode: 2,
          detail: `Missing required Soroban configuration: ${missingConfig.join(', ')}`,
          network: network.name,
        },
        'deployment configuration outcome',
      );
      logger.error(
        '❌ Soroban configuration incomplete. Either provide both CONTRACT_ID and SERVER_PRIVATE_KEY, or set SOROBAN_DISABLED=true for local development.\n',
      );
      logger.error(
        'required for on-chain operations: CONTRACT_ID and SERVER_PRIVATE_KEY',
      );
      logger.error('optional Soroban config: RPC_URL and NETWORK_PASSPHRASE');
      logger.error(
        'to run locally without on-chain operations, set SOROBAN_DISABLED=true',
      );
      process.exit(1);
      throw new Error('Environment validation failed');
    }

    // Validate CONTRACT_ID format
    const contractIdValidation = stellarAccountIdSchema.safeParse(
      env.CONTRACT_ID,
    );
    if (!contractIdValidation.success) {
      logger.error('CONTRACT_ID validation failed');
      contractIdValidation.error.issues.forEach((issue: z.ZodIssue) => {
        logger.error({ issue: issue.message }, 'CONTRACT_ID validation issue');
      });
      process.exit(1);
      throw new Error('Environment validation failed');
    }

    // Validate SERVER_PRIVATE_KEY format
    const keyValidation = stellarSecretKeySchema.safeParse(
      env.SERVER_PRIVATE_KEY,
    );
    if (!keyValidation.success) {
      logger.error('SERVER_PRIVATE_KEY validation failed');
      keyValidation.error.issues.forEach((issue: z.ZodIssue) => {
        logger.error(
          { issue: issue.message },
          'SERVER_PRIVATE_KEY validation issue',
        );
      });
      process.exit(1);
      throw new Error('Environment validation failed');
    }

    // Validate effective RPC_URL format
    const rpcValidation = urlSchema.safeParse(effectiveRpcUrl);
    if (!rpcValidation.success) {
      logger.error(
        { rpcUrl: redactUrlForConfigLog(effectiveRpcUrl) },
        'RPC_URL validation failed',
      );
      rpcValidation.error.issues.forEach((issue: z.ZodIssue) => {
        logger.error({ issue: issue.message }, 'RPC_URL validation issue');
      });
      process.exit(1);
      throw new Error('Environment validation failed');
    }

    // Validate STELLAR_CONTRACT_ID if explicitly provided and ensure it does not conflict with CONTRACT_ID
    if (process.env.STELLAR_CONTRACT_ID) {
      const stellarContractIdValidation = stellarAccountIdSchema.safeParse(
        process.env.STELLAR_CONTRACT_ID,
      );
      if (!stellarContractIdValidation.success) {
        logger.error('❌ STELLAR_CONTRACT_ID validation failed:');
        stellarContractIdValidation.error.issues.forEach((issue: z.ZodIssue) => {
          logger.error(
            { issue: issue.message },
            'STELLAR_CONTRACT_ID validation issue',
          );
        });
        process.exit(1);
        throw new Error('Environment validation failed');
      }
      if (process.env.STELLAR_CONTRACT_ID !== env.CONTRACT_ID) {
        logger.error(
          'CONTRACT_ID and STELLAR_CONTRACT_ID conflict; set only CONTRACT_ID or ensure both match.',
        );
        process.exit(1);
        throw new Error('Environment validation failed');
      }
    }

    logger.info('Soroban configuration validated');
    logger.info(
      {
        outcome: 'success',
        outcomeCode: 0,
        detail: 'Required Soroban configuration is present and valid.',
        network: network.name,
      },
      'deployment configuration outcome',
    );
  } else {
    if (env.SERVER_PRIVATE_KEY) {
      logger.warn(
        '⚠️  SOROBAN_DISABLED=true is set and SERVER_PRIVATE_KEY is configured. The private key will not be used or logged in disabled mode.',
      );
    }
    if (env.CONTRACT_ID || process.env.STELLAR_CONTRACT_ID) {
      logger.warn(
        '⚠️  SOROBAN_DISABLED=true is set and CONTRACT_ID is configured. Contract credentials will not be used in disabled mode.',
      );
    }
    logger.info(
      'Soroban disabled (SOROBAN_DISABLED=true) — local development mode',
    );
    logger.info(
      {
        outcome: 'success',
        outcomeCode: 0,
        detail: 'Soroban is intentionally disabled.',
        network: network.name,
      },
      'deployment configuration outcome',
    );
  }

  // Validate optional webhook URL if provided
  if (env.WEBHOOK_DESTINATION_URL) {
    const webhookValidation = urlSchema.safeParse(env.WEBHOOK_DESTINATION_URL);
    if (!webhookValidation.success) {
      logger.error(
        {
          webhookDestinationUrl: redactUrlForConfigLog(
            env.WEBHOOK_DESTINATION_URL,
          ),
        },
        'WEBHOOK_DESTINATION_URL validation failed',
      );
      webhookValidation.error.issues.forEach((issue: z.ZodIssue) => {
        logger.error(
          { issue: issue.message },
          'WEBHOOK_DESTINATION_URL validation issue',
        );
      });
      process.exit(1);
      throw new Error('Environment validation failed');
    }
  }

  // Validate webhook signing secret if webhook URL is set
  if (env.WEBHOOK_DESTINATION_URL && !env.WEBHOOK_SIGNING_SECRET) {
    logger.warn(
      '⚠️  WEBHOOK_DESTINATION_URL is set but WEBHOOK_SIGNING_SECRET is not — webhooks will not be signed',
    );
  }

  // Parse allowed assets
  const allowedAssets = (env.ALLOWED_ASSETS || '')
    .split(',')
    .map((asset: string) => asset.trim().toUpperCase())
    .filter((asset: string) => asset.length > 0);

  if (allowedAssets.length === 0) {
    logger.error('ALLOWED_ASSETS must contain at least one asset code');
    process.exit(1);
    throw new Error('Environment validation failed');
  }

  // Validate ADMIN_API_KEY if provided
  let adminApiKey: string | null = null;

  if (process.env.ADMIN_API_KEY) {
    const adminKeyValidation = adminApiKeySchema.safeParse(
      process.env.ADMIN_API_KEY,
    );
    if (!adminKeyValidation.success) {
      logger.error('ADMIN_API_KEY validation failed');
      adminKeyValidation.error.issues.forEach((issue: z.ZodIssue) => {
        logger.error(
          { issue: issue.message },
          'ADMIN_API_KEY validation issue',
        );
      });
      if (isProduction) {
        logger.error(
          'in production, ADMIN_API_KEY must be at least 32 characters',
        );
        process.exit(1);
        throw new Error('Environment validation failed');
      } else {
        logger.warn(
          'in development, short ADMIN_API_KEY values are allowed but not recommended',
        );
      }
    } else {
      adminApiKey = process.env.ADMIN_API_KEY;
    }
  } else if (isProduction) {
    logger.error(
      'ADMIN_API_KEY is not set in production — refusing to start',
    );
    throw new Error('Environment validation failed');
  } else {
    logger.warn(
      'ADMIN_API_KEY is not set — admin endpoints will be inaccessible in this environment',
    );
  }

  // Commit normalized legacy env aliases only after all validation checks pass.
  // Keeping process.env untouched on failure ensures retry/rollback paths are
  // side-effect-free and cannot leak stale malformed URLs or contract IDs.
  process.env.RPC_URL = effectiveRpcUrl;
  process.env.SOROBAN_RPC_URL = effectiveRpcUrl;
  process.env.NETWORK_PASSPHRASE = effectiveNetworkPassphrase;
  if (!sorobanDisabled && env.CONTRACT_ID && !process.env.STELLAR_CONTRACT_ID) {
    process.env.STELLAR_CONTRACT_ID = env.CONTRACT_ID;
  }
  if (!process.env.STELLAR_NETWORK && effectiveNetworkPassphrase) {
    process.env.STELLAR_NETWORK = effectiveNetworkPassphrase;
  }

  logger.info(
    {
      port: env.PORT,
      allowedAssets,
      indexerPollIntervalMs: env.INDEXER_POLL_INTERVAL_MS,
      reconciliationIntervalMs: env.RECONCILIATION_INTERVAL_MS,
      archiveCronIntervalMs: env.ARCHIVE_CRON_INTERVAL_MS,
      indexerFallbackPollingEnabled: env.INDEXER_FALLBACK_POLLING_ENABLED,
      indexerFallbackPollIntervalMs: env.INDEXER_FALLBACK_POLL_INTERVAL_MS,
      webhookMonitorPendingWarnThreshold:
        env.WEBHOOK_MONITOR_PENDING_WARN_THRESHOLD,
      webhookMonitorRetryDueWarnThreshold:
        env.WEBHOOK_MONITOR_RETRY_DUE_WARN_THRESHOLD,
      webhookMonitorDeadLetterAlertThreshold:
        env.WEBHOOK_MONITOR_DEAD_LETTER_ALERT_THRESHOLD,
      indexerMonitorMaxLedgerLag: env.INDEXER_MONITOR_MAX_LEDGER_LAG,
      indexerMonitorMaxConsecutiveErrors:
        env.INDEXER_MONITOR_MAX_CONSECUTIVE_ERRORS,
      stellarNetwork: network.name,
      stellarNetworkSource: network.source,
    },
    'configuration validated',
  );

  return {
    port: env.PORT || 3001,
    stellarNetwork: network.name,
    sorobanEnabled: !sorobanDisabled,
    contractId: sorobanDisabled
      ? null
      : process.env.STELLAR_CONTRACT_ID || null,
    serverPrivateKey: sorobanDisabled
      ? null
      : process.env.SERVER_PRIVATE_KEY || null,
    rpcUrl: effectiveRpcUrl,
    networkPassphrase: effectiveNetworkPassphrase,
    allowedAssets,
    dbPath: env.DB_PATH || 'backend/data/streams.db',
    webhookDestinationUrl: env.WEBHOOK_DESTINATION_URL || null,
    webhookSigningSecret: env.WEBHOOK_SIGNING_SECRET || null,
    jwtSecret: env.JWT_SECRET || '',
    serverSigningKey: env.SERVER_SIGNING_KEY || null,
    domain: env.DOMAIN,
    indexerPollIntervalMs: env.INDEXER_POLL_INTERVAL_MS,
    reconciliationIntervalMs: env.RECONCILIATION_INTERVAL_MS,
    archiveCronIntervalMs: env.ARCHIVE_CRON_INTERVAL_MS,
    indexerFallbackPollingEnabled:
      process.env.INDEXER_FALLBACK_POLLING_ENABLED === 'true',
    indexerFallbackPollIntervalMs: env.INDEXER_FALLBACK_POLL_INTERVAL_MS,
    webhookMonitorPendingWarnThreshold:
      env.WEBHOOK_MONITOR_PENDING_WARN_THRESHOLD,
    webhookMonitorRetryDueWarnThreshold:
      env.WEBHOOK_MONITOR_RETRY_DUE_WARN_THRESHOLD,
    webhookMonitorDeadLetterAlertThreshold:
      env.WEBHOOK_MONITOR_DEAD_LETTER_ALERT_THRESHOLD,
    indexerMonitorMaxLedgerLag: env.INDEXER_MONITOR_MAX_LEDGER_LAG,
    indexerMonitorMaxConsecutiveErrors:
      env.INDEXER_MONITOR_MAX_CONSECUTIVE_ERRORS,
    adminApiKey,
    allowedOrigins: env.ALLOWED_ORIGINS,
  };
}
