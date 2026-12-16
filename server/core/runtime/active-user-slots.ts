export interface ActiveUserSlotCheckResult {
  allowed: boolean;
  activeCount: number;
  maxActiveUsers: number | null;
  alreadyBound: boolean;
}

export interface ActiveUserSlotReservationResult extends ActiveUserSlotCheckResult {
  reservationToken: string | null;
}

export interface ActiveUserSlotSnapshot {
  activeUsers: number;
  maxActiveUsers: number | null;
  idleSec: number;
}

interface UserSlotEntry {
  lastSeen: number;
  confirmed: boolean;
  pendingTokens: Set<string>;
}

const DEFAULT_IDLE_SEC = 600;
const MAX_TRACKED_USERS_PER_CHANNEL = 512;

/**
 * Tracks distinct active users bound to each self-hosted GPU node so that a
 * single machine can enforce `maxActiveUsers` (e.g. 4 people per GPU) and
 * preserve high Prefix / KV Cache hit rates without evicting each other.
 *
 * v0.19 M4: Supports atomic per-attempt temporary reservations (`reserveUserSlot`)
 * that are confirmed (`confirmUserSlot`) only once an upstream produces a valid
 * response, and cleanly released (`releaseUserSlotReservation`) on failure or
 * abort WITHOUT evicting other confirmed or in-flight sessions of the same user.
 */
export class ActiveUserSlotTracker {
  private readonly channels = new Map<string, Map<string, UserSlotEntry>>();
  private tokenSeq = 0;

  private pruneExpired(
    channelId: string,
    idleSec: number,
    now: number,
  ): Map<string, UserSlotEntry> | undefined {
    const map = this.channels.get(channelId);
    if (!map) return undefined;
    const ttlMs = Math.max(30, Math.floor(idleSec || DEFAULT_IDLE_SEC)) * 1000;
    const cutoff = now - ttlMs;
    for (const [userKey, entry] of map.entries()) {
      if (entry.confirmed && entry.lastSeen < cutoff) {
        entry.confirmed = false;
      }
      if (!entry.confirmed && entry.pendingTokens.size === 0) {
        map.delete(userKey);
      }
    }
    if (map.size === 0) {
      this.channels.delete(channelId);
      return undefined;
    }
    return map;
  }

  public canAcceptUser(params: {
    channelId: string;
    userKey: string;
    maxActiveUsers: number | null | undefined;
    idleSec?: number | null;
    now?: number;
  }): ActiveUserSlotCheckResult {
    const limit =
      typeof params.maxActiveUsers === 'number' &&
      Number.isFinite(params.maxActiveUsers) &&
      params.maxActiveUsers > 0
        ? Math.floor(params.maxActiveUsers)
        : null;
    const now = params.now ?? Date.now();
    const idleSec = params.idleSec ?? DEFAULT_IDLE_SEC;
    const map = this.pruneExpired(params.channelId, idleSec, now);
    const activeCount = map?.size ?? 0;
    const key = params.userKey.trim();
    const alreadyBound = Boolean(key && map?.has(key));

    if (limit === null) {
      return {
        allowed: true,
        activeCount,
        maxActiveUsers: null,
        alreadyBound,
      };
    }

    if (alreadyBound || activeCount < limit) {
      return {
        allowed: true,
        activeCount,
        maxActiveUsers: limit,
        alreadyBound,
      };
    }

    return {
      allowed: false,
      activeCount,
      maxActiveUsers: limit,
      alreadyBound: false,
    };
  }

  /**
   * Atomically reserves a temporary active-user slot for one upstream attempt.
   * Call `confirmUserSlot` once a valid response begins, or `releaseUserSlotReservation`
   * on failure/abort/finally.
   */
  public reserveUserSlot(params: {
    channelId: string;
    userKey: string;
    maxActiveUsers: number | null | undefined;
    idleSec?: number | null;
    now?: number;
  }): ActiveUserSlotReservationResult {
    const key = params.userKey.trim();
    const now = params.now ?? Date.now();
    const check = this.canAcceptUser({ ...params, now });
    if (!check.allowed || !key) {
      return { ...check, reservationToken: null };
    }
    let map = this.channels.get(params.channelId);
    if (!map) {
      map = new Map<string, UserSlotEntry>();
      this.channels.set(params.channelId, map);
    }
    let entry = map.get(key);
    if (!entry) {
      if (map.size >= MAX_TRACKED_USERS_PER_CHANNEL) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      entry = {
        lastSeen: now,
        confirmed: false,
        pendingTokens: new Set<string>(),
      };
      map.set(key, entry);
    }
    this.tokenSeq += 1;
    const token = `slot_${this.tokenSeq}`;
    entry.pendingTokens.add(token);
    return {
      allowed: true,
      activeCount: map.size,
      maxActiveUsers: check.maxActiveUsers,
      alreadyBound: true,
      reservationToken: token,
    };
  }

  /**
   * Confirms a previously reserved attempt slot once a valid upstream response is established.
   */
  public confirmUserSlot(params: {
    channelId: string;
    userKey: string;
    reservationToken: string | null | undefined;
    now?: number;
  }): void {
    const key = params.userKey.trim();
    if (!key) return;
    const now = params.now ?? Date.now();
    let map = this.channels.get(params.channelId);
    if (!map) {
      map = new Map<string, UserSlotEntry>();
      this.channels.set(params.channelId, map);
    }
    let entry = map.get(key);
    if (!entry) {
      entry = {
        lastSeen: now,
        confirmed: true,
        pendingTokens: new Set<string>(),
      };
      map.set(key, entry);
      return;
    }
    if (params.reservationToken) {
      entry.pendingTokens.delete(params.reservationToken);
    }
    entry.confirmed = true;
    entry.lastSeen = now;
  }

  /**
   * Releases ONLY this attempt's temporary reservation token.
   * Never deletes the user's slot if they have an already-confirmed session OR
   * another in-flight attempt on the same channel.
   */
  public releaseUserSlotReservation(params: {
    channelId: string;
    userKey: string;
    reservationToken: string | null | undefined;
  }): void {
    const key = params.userKey.trim();
    const token = params.reservationToken;
    if (!key || !token) return;
    const map = this.channels.get(params.channelId);
    if (!map) return;
    const entry = map.get(key);
    if (!entry) return;
    entry.pendingTokens.delete(token);
    if (!entry.confirmed && entry.pendingTokens.size === 0) {
      map.delete(key);
      if (map.size === 0) {
        this.channels.delete(params.channelId);
      }
    }
  }

  public touchUserSlot(params: {
    channelId: string;
    userKey: string;
    maxActiveUsers: number | null | undefined;
    idleSec?: number | null;
    now?: number;
  }): ActiveUserSlotCheckResult {
    const key = params.userKey.trim();
    const now = params.now ?? Date.now();
    const check = this.canAcceptUser({ ...params, now });
    if (!check.allowed || !key) {
      return check;
    }
    let map = this.channels.get(params.channelId);
    if (!map) {
      map = new Map<string, UserSlotEntry>();
      this.channels.set(params.channelId, map);
    }
    let entry = map.get(key);
    if (!entry) {
      if (map.size >= MAX_TRACKED_USERS_PER_CHANNEL) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      entry = {
        lastSeen: now,
        confirmed: true,
        pendingTokens: new Set<string>(),
      };
      map.set(key, entry);
    } else {
      entry.confirmed = true;
      entry.lastSeen = now;
    }
    return {
      allowed: true,
      activeCount: map.size,
      maxActiveUsers: check.maxActiveUsers,
      alreadyBound: true,
    };
  }

  public getSnapshot(
    channelId: string,
    maxActiveUsers: number | null | undefined,
    idleSec?: number | null,
    now = Date.now(),
  ): ActiveUserSlotSnapshot {
    const effectiveIdle = Math.max(
      30,
      Math.floor(idleSec ?? DEFAULT_IDLE_SEC),
    );
    const map = this.pruneExpired(channelId, effectiveIdle, now);
    const limit =
      typeof maxActiveUsers === 'number' &&
      Number.isFinite(maxActiveUsers) &&
      maxActiveUsers > 0
        ? Math.floor(maxActiveUsers)
        : null;
    return {
      activeUsers: map?.size ?? 0,
      maxActiveUsers: limit,
      idleSec: effectiveIdle,
    };
  }

  public clearChannel(channelId: string): void {
    this.channels.delete(channelId);
  }
}
