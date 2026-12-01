import {
  Kelviq,
  environmentFromEnv,
  validateEvent,
  WebhookVerificationError,
  ApiError as KelviqApiError,
  InvalidRequestError as KelviqInvalidRequestError,
  NotFoundError as KelviqNotFoundError,
  type ChargePeriod,
  type FeatureListItem,
} from '@kelviq/node-sdk';

export { WebhookVerificationError, KelviqApiError, KelviqInvalidRequestError, KelviqNotFoundError };
export type { ChargePeriod, FeatureListItem };

export interface KelviqEnv {
  KELVIQ_SERVER_API_KEY?: string;
  KELVIQ_WEBHOOK_SECRET?: string;
  KELVIQ_ENV?: string;
  APP_BASE_URL?: string;
}

export const SHADOWFLOW_APP_ID = 'shadowflow';
export const SHADOWFLOW_CUSTOMER_PREFIX = 'sf_';

export type KelviqPlanIdentifier = 'shadowflow-pro' | 'shadowflow-enterprise';

export const KELVIQ_ALLOWED_PLANS: Record<KelviqPlanIdentifier, readonly ChargePeriod[]> = {
  'shadowflow-pro': ['MONTHLY', 'YEARLY'],
  'shadowflow-enterprise': ['MONTHLY', 'YEARLY'],
};

/**
 * Namespaces ShadowFlow customer IDs inside a shared Kelviq organization
 * (`sf_<user.id>`) so portals and entitlements do not collide with other apps.
 */
export function toShadowFlowCustomerId(userId: string): string {
  const clean = userId.trim();
  return clean.startsWith(SHADOWFLOW_CUSTOMER_PREFIX) ? clean : `${SHADOWFLOW_CUSTOMER_PREFIX}${clean}`;
}

export function fromShadowFlowCustomerId(customerId: string | null | undefined): string | null {
  if (typeof customerId !== 'string') return null;
  const clean = customerId.trim();
  if (!clean.startsWith(SHADOWFLOW_CUSTOMER_PREFIX)) return null;
  const stripped = clean.slice(SHADOWFLOW_CUSTOMER_PREFIX.length).trim();
  return stripped.length > 0 ? stripped : null;
}

/**
 * Returns true only for webhook events belonging to ShadowFlow (by metadata,
 * plan identifier prefix, or namespaced `sf_` customer ID). Events from other
 * products in the same Kelviq account (e.g., `styloric`) are ignored safely.
 */
export function isShadowFlowWebhookEvent(params: {
  rawPlan: string;
  customerId: string | null;
  metadata: Record<string, unknown> | null;
}): boolean {
  if (params.metadata?.app === SHADOWFLOW_APP_ID) {
    return true;
  }
  if (params.rawPlan.startsWith('shadowflow-')) {
    return true;
  }
  if (typeof params.customerId === 'string' && params.customerId.trim().startsWith(SHADOWFLOW_CUSTOMER_PREFIX)) {
    return true;
  }
  return false;
}

export function isValidKelviqPlanAndPeriod(
  planIdentifier: string,
  chargePeriod: string
): planIdentifier is KelviqPlanIdentifier {
  if (!Object.prototype.hasOwnProperty.call(KELVIQ_ALLOWED_PLANS, planIdentifier)) {
    return false;
  }
  const allowedPeriods = KELVIQ_ALLOWED_PLANS[planIdentifier as KelviqPlanIdentifier];
  return (allowedPeriods as readonly string[]).includes(chargePeriod);
}

export function resolveAppBaseUrl(env: KelviqEnv): string {
  const raw = (env.APP_BASE_URL || 'https://shadowflow.work').trim();
  return raw.replace(/\/+$/, '');
}

/**
 * Instantiates a server-side Kelviq SDK client bound to Cloudflare Worker `env`.
 * Uses `environmentFromEnv(env.KELVIQ_ENV)` (defaults to 'sandbox' when unset)
 * and Axios's `'fetch'` adapter for Cloudflare Workers compatibility.
 */
export function createKelviqClient(env: KelviqEnv): Kelviq {
  const accessToken = (env.KELVIQ_SERVER_API_KEY || '').trim();
  if (!accessToken) {
    throw new Error('KELVIQ_SERVER_API_KEY is not configured');
  }
  const environment = environmentFromEnv(env.KELVIQ_ENV);
  return new Kelviq({
    accessToken,
    environment,
    adapter: 'fetch',
    logger: false,
  });
}

/**
 * Checks whether `customerId` has access to `featureId` in Kelviq.
 * Fails closed (`false`) if billing is unconfigured or the entitlement check errors.
 */
export async function hasFeature(
  env: KelviqEnv,
  customerId: string,
  featureId: string
): Promise<boolean> {
  const cleanCustomerId = customerId.trim();
  const cleanFeatureId = featureId.trim();
  if (!cleanCustomerId || !cleanFeatureId || !env.KELVIQ_SERVER_API_KEY) {
    return false;
  }
  try {
    const client = createKelviqClient(env);
    return await client.entitlements.hasAccess({
      customerId: cleanCustomerId,
      featureId: cleanFeatureId,
    });
  } catch (err) {
    console.warn(
      `[Kelviq] Entitlement check failed closed for feature="${cleanFeatureId}": ${
        err instanceof Error ? err.message : 'unknown error'
      }`
    );
    return false;
  }
}

/**
 * Verifies a raw Kelviq webhook payload using `validateEvent`.
 * Converts `Headers` to a plain object as required by `@kelviq/node-sdk`.
 */
export function verifyKelviqWebhook(
  rawBody: string,
  headers: Headers,
  secret: string
): Record<string, unknown> {
  const plainHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    plainHeaders[key] = value;
  });
  return validateEvent(rawBody, plainHeaders, secret);
}
