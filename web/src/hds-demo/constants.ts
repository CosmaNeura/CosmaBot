/** Demo-only HDS registry service-info URL. Hard-locked for CB-HDS-1. */
export const HDS_DEMO_SERVICE_INFO_URL =
  'https://demo.datasafe.dev/reg/service/info' as const;

/** Account / API host for demo registry and personal endpoints (HTTPS only). */
export const HDS_DEMO_DATA_HOST = 'demo.datasafe.dev' as const;

/**
 * Static model-definition hosts that `hds-lib` may fetch after service/info
 * (pack.json, event-types, asset definitions). Never HDS production API hosts.
 */
export const HDS_DEMO_STATIC_ASSET_HOSTS = [
  'model.datasafe.dev',
  'pryv.github.io',
  'healthdatasafe.github.io',
] as const;

/** Full fetch allowlist: demo data host + static model-definition hosts. */
export const HDS_DEMO_FETCH_ALLOWLIST = [
  HDS_DEMO_DATA_HOST,
  ...HDS_DEMO_STATIC_ASSET_HOSTS,
] as const;

/** @deprecated Use HDS_DEMO_DATA_HOST — kept for existing export surface. */
export const HDS_DEMO_ALLOWED_HOST = HDS_DEMO_DATA_HOST;

/** Explicit production / non-demo hosts that must never be contacted. */
export const HDS_PRODUCTION_HOST_BLOCKLIST = [
  'reg.api.datasafe.dev',
  'access.api.datasafe.dev',
  'account.hds.ngo',
] as const;

/** Feature flag env key. Off unless the value is exactly the string `true`. */
export const HDS_DEMO_FLAG_ENV = 'COSMABOT_HDS_DEMO_ENABLED' as const;

/** Demo model mode env key. Defaults to `mock`; live modes are `ollama` | `mlx`. */
export const HDS_DEMO_MODEL_ENV = 'COSMABOT_HDS_DEMO_MODEL' as const;

/** Optional live model tag env key. Must match /^medgemma2/i; default `medgemma2-e4b`. */
export const HDS_DEMO_MODEL_TAG_ENV = 'COSMABOT_HDS_DEMO_MODEL_TAG' as const;

/** Synthetic app id used when registering throwaway demo accounts. */
export const HDS_DEMO_APP_ID = 'cosma-bot-hds-demo' as const;

/** CMC collector app code for the clinician FormSpec / invite. */
export const HDS_DEMO_COLLECTOR_APP_CODE = 'hds-collector' as const;

/** CMC patient app code for accept / revoke scope. */
export const HDS_DEMO_PATIENT_APP_CODE = 'hds-patient' as const;

/** Collector leaf used under `:_cmc:apps:hds-collector:<id>`. */
export const HDS_DEMO_COLLECTOR_ID = 'body-weight-demo' as const;

/** Sole synthetic stream in the V0 demo FormSpec. */
export const HDS_DEMO_STREAM_ID = 'body-weight' as const;

/** Pryv event type for synthetic body-weight readings. */
export const HDS_DEMO_EVENT_TYPE = 'mass/kg' as const;

/** HTTP / Pryv error id that means the patient revoked the grant. */
export const HDS_INVALID_ACCESS_TOKEN = 'invalid-access-token' as const;
