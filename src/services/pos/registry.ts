// Adapter registry: pos_type string -> PosAdapter implementation.
// Routes resolve the adapter from the location's pos_type column so the
// portal never imports a POS client directly.
import { assertPosType, PosAdapter, PosType } from './types.js';
import { squareAdapter } from './square.js';
import { cloverAdapter } from './clover.js';
import { touchbistroAdapter } from './touchbistro.js';
import { shopifyAdapter } from './shopify.js';
import { helcimAdapter } from './helcim.js';

const REGISTRY: Record<PosType, () => PosAdapter> = {
  square: () => squareAdapter,
  clover: () => cloverAdapter,
  lightspeed: () => {
    throw new Error('lightspeed adapter not implemented yet (v0.3 roadmap)');
  },
  toast: () => {
    throw new Error('toast adapter not implemented yet (v0.3 roadmap)');
  },
  touchbistro: () => touchbistroAdapter,
  shopify: () => shopifyAdapter,
  helcim: () => helcimAdapter,
};

export function getAdapter(posType: string): PosAdapter {
  return REGISTRY[assertPosType(posType)]();
}

/**
 * FPA-14 M1: the POS allow-list for NEW onboarding. POS_ENABLED_TYPES is
 * a comma-separated env list (e.g. "square,clover"); when unset/empty the
 * default is Square only. Read live on every call so the env is the
 * single source of truth. This gates new connections only (the oauth
 * routes enforce it) — getAdapter() above intentionally still resolves
 * every registered type so EXISTING locations keep working even if
 * their type is later removed from the allow-list.
 */
export function isPosEnabled(posType: string): boolean {
  const raw = process.env.POS_ENABLED_TYPES;
  const enabled = (raw === undefined || raw.trim() === ''
    ? ['square']
    : raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  return enabled.includes(String(posType).trim().toLowerCase());
}
