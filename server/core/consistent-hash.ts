import crypto from 'node:crypto';

export interface HrwNode {
  id: string;
  weight: number;          // > 0, default 100
  activeLoad: number;      // >= 0 (e.g. activeConcurrency + waitingReqs)
  maxCapacity?: number;    // optional hard cap
}

const TWO_POW_32 = 4294967296;
const TWO_POW_52 = 4503599627370496;
const HRW_U_EPSILON = 1e-12;
const DEFAULT_HRW_WEIGHT = 100;
const DEFAULT_BOUNDED_LOAD_FACTOR = 1.25;

/**
 * Computes a deterministic Weighted Rendezvous Hashing (HRW) score for `(key, nodeId)`.
 *
 * Uses SHA-256 to derive a uniform 52-bit float `u` clamped strictly inside
 * `[1e-12, 1 - 1e-12]`, then applies `-weight / Math.log(u)` so `Math.log(u)`
 * can never be `0` or `-Infinity`.
 * Higher weight proportionally wins more keys while preserving minimal disruption
 * when nodes are added or removed.
 */
export function computeHrwScore(
  key: string,
  nodeId: string,
  weight: number = DEFAULT_HRW_WEIGHT,
): number {
  if (typeof weight === 'number' && !Number.isNaN(weight) && weight <= 0) {
    return 0;
  }
  const effectiveWeight = Number.isFinite(weight) ? weight : DEFAULT_HRW_WEIGHT;

  const digest = crypto
    .createHash('sha256')
    .update(`${key}\0${nodeId}`, 'utf8')
    .digest();

  // Extract 52 unsigned bits in [0, 2^52 - 1] and clamp strictly inside (1e-12, 1 - 1e-12)
  // so Math.log(u) is strictly negative and bounded away from 0 and -Infinity.
  const hi20 = digest.readUInt32BE(0) >>> 12;
  const lo32 = digest.readUInt32BE(4);
  const int52 = hi20 * TWO_POW_32 + lo32;
  const rawU = (int52 + 0.5) / TWO_POW_52;
  const u = Math.min(1 - HRW_U_EPSILON, Math.max(HRW_U_EPSILON, rawU));

  const score = -effectiveWeight / Math.log(u);
  return Number.isFinite(score) ? score : Number.MAX_VALUE;
}

/**
 * Ranks nodes descending by deterministic Weighted HRW score for the given key.
 * Returns a new array without mutating the input.
 */
export function rankNodesByHrw(key: string, nodes: readonly HrwNode[]): HrwNode[] {
  if (!key || nodes.length === 0) {
    return [];
  }

  const scored = nodes.map((node) => ({
    node,
    score: computeHrwScore(key, node.id, node.weight),
  }));

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score > a.score ? 1 : -1;
    }
    return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
  });

  return scored.map((entry) => entry.node);
}

function normalizeActiveLoad(activeLoad: number): number {
  if (activeLoad === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return Number.isFinite(activeLoad) && activeLoad > 0 ? activeLoad : 0;
}

function satisfiesHardCapacity(node: HrwNode): boolean {
  const load = normalizeActiveLoad(node.activeLoad);
  if (node.maxCapacity === undefined || !Number.isFinite(node.maxCapacity) || node.maxCapacity <= 0) {
    return true;
  }
  return load < node.maxCapacity;
}

/**
 * Bounded-Load Rendezvous Hashing (HRW).
 *
 * Picks the highest-ranked node whose `activeLoad < avgAllowed` (where
 * `avgAllowed = Math.ceil(((sum(activeLoad) + 1) / nodes.length) * loadFactor)`)
 * and that satisfies its optional hard `maxCapacity`.
 *
 * If all nodes exceed `avgAllowed`, falls back to the highest-ranked node that
 * still satisfies `maxCapacity` (which is `ranked[0]` if no hard cap is set).
 * Returns `null` if `key` or `nodes` is empty, or if every node has hit its hard `maxCapacity`.
 */
export function selectBoundedLoadHrw(
  key: string,
  nodes: readonly HrwNode[],
  loadFactor: number = DEFAULT_BOUNDED_LOAD_FACTOR,
): string | null {
  if (!key || nodes.length === 0) {
    return null;
  }

  const effectiveLoadFactor =
    Number.isFinite(loadFactor) && loadFactor >= 1
      ? loadFactor
      : DEFAULT_BOUNDED_LOAD_FACTOR;

  const ranked = rankNodesByHrw(key, nodes);
  let totalLoad = 1;
  let finiteCount = 0;
  for (const node of nodes) {
    const load = normalizeActiveLoad(node.activeLoad);
    if (Number.isFinite(load)) {
      totalLoad += load;
      finiteCount += 1;
    }
  }
  const avgAllowed =
    finiteCount > 0 ? Math.ceil((totalLoad / finiteCount) * effectiveLoadFactor) : 0;

  for (const node of ranked) {
    const load = normalizeActiveLoad(node.activeLoad);
    if (Number.isFinite(load) && load < avgAllowed && satisfiesHardCapacity(node)) {
      return node.id;
    }
  }

  for (const node of ranked) {
    if (satisfiesHardCapacity(node)) {
      return node.id;
    }
  }

  return null;
}
