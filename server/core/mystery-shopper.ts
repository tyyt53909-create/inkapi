import crypto from 'node:crypto';
import { roundMicroCny } from './billing-chain.js';
import type { AlertNotifier } from './notifier.js';
import type { ChannelProtocol } from './presets.js';
import { computeSampleCost } from './pricing.js';
import {
  generateProbeForSuite,
  type GeneratedProbeTask,
  type ProbeObservation,
  type ProbeSuiteCode,
} from './probe-suites.js';
import { recalculateChannelAndMerchantReputation } from './reputation.js';
import { getBeijingDayStartMs } from './time.js';
import {
  countRequestInputTokens,
  countResponseOutputTokens,
  countTextTokens,
} from './token-counter.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from './upstream.js';
import { shouldAllowPrivateNetworkForChannel } from './ssrf.js';
import { readResponseTextLimited, upstreamRequest } from './upstream-fetch.js';
import { LedgerRepository } from '../db/ledger-repo.js';
import type {
  ChannelRecord,
  ChannelVerificationStatus,
  FlashRepository,
} from '../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';

export type ProbeTriggerType =
  | 'scheduled'
  | 'onboarding'
  | 'complaint_followup'
  | 'manual'
  | 'suspect_recheck';

export type ProbeVerdict = 'pass' | 'borderline' | 'fail' | 'network_error';

export interface VerificationProbeRecord {
  id: string;
  createdAt: number;
  channelId: string;
  channelName: string | null;
  merchantId: string;
  merchantName: string | null;
  triggerType: ProbeTriggerType;
  suiteMask: string;
  targetModel: string;
  verdict: ProbeVerdict;
  score: number;
  ttftMs: number | null;
  tpotMs: number | null;
  inputTokens: number;
  outputTokens: number;
  probeCostCny: number;
  evidence: {
    promptSummary?: string;
    expectedSummary?: string;
    outputPreview?: string;
    subScores?: Record<string, number>;
    notes?: string[];
    error?: string;
  };
}

export interface RunProbeOptions {
  channelId: string;
  triggerType: ProbeTriggerType;
  suite?: ProbeSuiteCode;
  stream?: boolean;
  haystackBlocks?: number;
  bypassBudget?: boolean;
  now?: number;
}

export interface RunProbeResult {
  skipped: boolean;
  skipReason?: string;
  probe?: VerificationProbeRecord;
  newVerificationStatus?: ChannelVerificationStatus;
  confirmedFailed?: boolean;
}

const PROBE_TIMEOUT_MS = 30_000;
const COMPANION_SAMPLE_RATE = 0.015; // ~1.5% of real requests trigger async companion probe
const IDLE_PATROL_TICK_MS = 30 * 60 * 1000; // Check every 30 min for idle unprobed channels

function pickProbeModel(channel: ChannelRecord, defaultModel: string): string {
  const upstream = channel.upstreamModel.trim();
  if (upstream && upstream !== '*' && !upstream.includes('*')) {
    return upstream;
  }
  const mapKeys = Object.keys(channel.modelMap ?? {});
  if (mapKeys.length > 0) return channel.modelMap[mapKeys[0]!] || mapKeys[0]!;
  const explicitPattern = (channel.modelPatterns ?? []).find(
    (p) => p.trim() && !p.includes('*'),
  );
  if (explicitPattern) return explicitPattern.trim();
  return defaultModel || 'deepseek-v4.1-flash';
}

function isChannelProbeable(channel: ChannelRecord): boolean {
  return channel.protocols.some(
    (p) => p === 'openai-chat' || p === 'anthropic',
  );
}

function pickProbeProtocol(
  db: FlashDatabase,
  channel: ChannelRecord,
): ChannelProtocol {
  const hasAnthropic = channel.protocols.includes('anthropic');
  const hasChat = channel.protocols.includes('openai-chat');
  if (hasAnthropic && hasChat) {
    // Mimic recent 24h client protocol mix on this channel
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const rows = toPlainArray(
      db.raw
        .prepare(
          `SELECT upstream_protocol, COUNT(*) AS cnt
           FROM request_logs
           WHERE COALESCE(served_channel_id, channel_id) = ? AND created_at >= ?
           GROUP BY upstream_protocol`,
        )
        .all(channel.id, since) as Array<{
        upstream_protocol: string;
        cnt: number;
      }>,
    );
    let anthropicCnt = 0;
    let total = 0;
    for (const r of rows) {
      total += Number(r.cnt ?? 0);
      if (r.upstream_protocol === 'anthropic') anthropicCnt += Number(r.cnt ?? 0);
    }
    if (total > 0) {
      const ratio = anthropicCnt / total;
      return Math.random() < ratio ? 'anthropic' : 'openai-chat';
    }
    return 'openai-chat';
  }
  if (hasChat) return 'openai-chat';
  if (hasAnthropic) return 'anthropic';
  return 'openai-chat';
}

async function consumeProbeResponse(
  resp: Response,
  protocol: ChannelProtocol,
  stream: boolean,
  startMs: number,
): Promise<ProbeObservation> {
  let visibleText = '';
  let reasoningText = '';
  let finishReason = '';
  let ttftMs: number | null = null;
  const toolCallsMap = new Map<
    number,
    { name: string; argumentsRaw: string }
  >();

  const contentType = resp.headers.get('content-type') || '';
  const treatAsSse =
    stream &&
    (contentType.includes('text/event-stream') ||
      !contentType.includes('application/json'));

  if (!treatAsSse || !resp.body) {
    const rawText = await readResponseTextLimited(resp, 512 * 1024);
    const durationMs = Date.now() - startMs;
    ttftMs = durationMs;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return {
        visibleText: rawText.slice(0, 500),
        reasoningText: '',
        toolCalls: [],
        finishReason: 'parse_error',
        ttftMs,
        durationMs,
        outputTokens: countTextTokens(rawText.slice(0, 2000)),
      };
    }

    if (protocol === 'anthropic') {
      finishReason = String(parsed.stop_reason ?? '');
      if (Array.isArray(parsed.content)) {
        for (const rawBlock of parsed.content) {
          if (!rawBlock || typeof rawBlock !== 'object') continue;
          const b = rawBlock as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            visibleText += b.text;
          } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
            reasoningText += b.thinking;
          } else if (b.type === 'tool_use') {
            toolCallsMap.set(toolCallsMap.size, {
              name: String(b.name ?? ''),
              argumentsRaw:
                typeof b.input === 'string'
                  ? b.input
                  : JSON.stringify(b.input ?? {}),
            });
          }
        }
      }
    } else {
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (first) {
        finishReason = String(first.finish_reason ?? '');
        const msg = (first.message ?? {}) as Record<string, unknown>;
        if (typeof msg.content === 'string') visibleText += msg.content;
        if (typeof msg.reasoning_content === 'string') {
          reasoningText += msg.reasoning_content;
        }
        if (Array.isArray(msg.tool_calls)) {
          for (let i = 0; i < msg.tool_calls.length; i++) {
            const tc = msg.tool_calls[i] as Record<string, unknown>;
            const fn = (tc?.function ?? {}) as Record<string, unknown>;
            toolCallsMap.set(i, {
              name: String(fn.name ?? ''),
              argumentsRaw: String(fn.arguments ?? ''),
            });
          }
        }
      }
    }

    return {
      visibleText,
      reasoningText,
      toolCalls: Array.from(toolCallsMap.values()),
      finishReason,
      ttftMs,
      durationMs,
      outputTokens: countResponseOutputTokens(protocol, parsed),
    };
  }

  // Streaming SSE consumption
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let activeAnthropicToolIdx = -1;

  const processSseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }

    if (protocol === 'anthropic') {
      const type = String(ev.type ?? '');
      if (type === 'content_block_start') {
        const block = (ev.content_block ?? {}) as Record<string, unknown>;
        if (block.type === 'tool_use') {
          activeAnthropicToolIdx = Number(ev.index ?? toolCallsMap.size);
          toolCallsMap.set(activeAnthropicToolIdx, {
            name: String(block.name ?? ''),
            argumentsRaw: '',
          });
        }
      } else if (type === 'content_block_delta') {
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        if (typeof delta.text === 'string') visibleText += delta.text;
        if (typeof delta.thinking === 'string') reasoningText += delta.thinking;
        if (typeof delta.partial_json === 'string') {
          const idx = Number(ev.index ?? activeAnthropicToolIdx);
          const cur = toolCallsMap.get(idx);
          if (cur) cur.argumentsRaw += delta.partial_json;
        }
      } else if (type === 'message_delta') {
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        if (delta.stop_reason) finishReason = String(delta.stop_reason);
      }
    } else {
      const choices = Array.isArray(ev.choices) ? ev.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (!first) return;
      if (first.finish_reason) finishReason = String(first.finish_reason);
      const delta = (first.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.content === 'string') visibleText += delta.content;
      if (typeof delta.reasoning_content === 'string') {
        reasoningText += delta.reasoning_content;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue;
          const tc = rawTc as Record<string, unknown>;
          const idx = Number(tc.index ?? 0);
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          const cur = toolCallsMap.get(idx) ?? { name: '', argumentsRaw: '' };
          if (typeof fn.name === 'string' && fn.name) cur.name = fn.name;
          if (typeof fn.arguments === 'string') {
            cur.argumentsRaw += fn.arguments;
          }
          toolCallsMap.set(idx, cur);
        }
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (ttftMs === null) ttftMs = Date.now() - startMs;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        processSseLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      if (visibleText.length + reasoningText.length > 64_000) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (buffer.trim()) processSseLine(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
  }

  const durationMs = Date.now() - startMs;
  const outputTokens = countTextTokens(
    visibleText +
      reasoningText +
      Array.from(toolCallsMap.values())
        .map((tc) => tc.name + tc.argumentsRaw)
        .join(''),
  );

  return {
    visibleText,
    reasoningText,
    toolCalls: Array.from(toolCallsMap.values()),
    finishReason,
    ttftMs,
    durationMs,
    outputTokens,
  };
}

export class MysteryShopperEngine {
  private readonly ledgerRepo: LedgerRepository;
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly inFlightChannels = new Set<string>();
  private readonly scheduledChannels = new Set<string>();
  private inFlightBudgetReserveMicro = 0;
  private readonly probeLeaseTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private patrolTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: FlashDatabase,
    private readonly repo: FlashRepository,
    private readonly notifier?: AlertNotifier,
    private readonly options?: { allowPrivateUpstreamForMerchants?: boolean },
  ) {
    this.ledgerRepo = new LedgerRepository(db);
    this.rehydrateProbeReservations(Date.now());
  }

  private rehydrateProbeReservations(now = Date.now()): void {
    try {
      this.db.raw
        .prepare(
          "DELETE FROM inflight_reservations WHERE kind = 'probe_budget' AND expires_at <= ?",
        )
        .run(now);
      const rows = toPlainArray(
        this.db.raw
          .prepare(
            "SELECT id, cost_micro, expires_at FROM inflight_reservations WHERE kind = 'probe_budget' AND expires_at > ?",
          )
          .all(now) as Array<{
          id: string;
          cost_micro: number;
          expires_at: number;
        }>,
      );
      for (const r of rows) {
        const id = String(r.id);
        const micro = Math.max(0, Math.round(Number(r.cost_micro ?? 0)));
        if (micro <= 0) continue;
        this.inFlightBudgetReserveMicro += micro;
        const ttlMs = Math.max(1_000, Number(r.expires_at) - now);
        const timer = setTimeout(() => {
          this.probeLeaseTimers.delete(id);
          this.inFlightBudgetReserveMicro = Math.max(
            0,
            this.inFlightBudgetReserveMicro - micro,
          );
          try {
            this.db.raw
              .prepare('DELETE FROM inflight_reservations WHERE id = ?')
              .run(id);
          } catch {
            // Ignore
          }
        }, ttlMs);
        timer.unref();
        this.probeLeaseTimers.set(id, timer);
      }
    } catch {
      // Ignore if DB closed
    }
  }

  public getInFlightProbeReserveCny(): number {
    return this.inFlightBudgetReserveMicro <= 0
      ? 0
      : roundMicroCny(this.inFlightBudgetReserveMicro / 1_000_000);
  }

  public reserveInFlightProbeBudget(
    probeId: string,
    channelId: string,
    costCny: number,
    leaseTtlMs = 5 * 60_000,
  ): () => void {
    const micro =
      Number.isFinite(costCny) && costCny > 0
        ? Math.round(costCny * 1_000_000)
        : 0;
    if (micro <= 0) {
      return () => {};
    }
    const id = `pres_${probeId}`;
    const now = Date.now();
    const safeTtlMs = Math.max(5_000, Math.round(leaseTtlMs));
    this.inFlightBudgetReserveMicro += micro;
    try {
      this.db.raw
        .prepare(
          `INSERT OR REPLACE INTO inflight_reservations (
            id, kind, api_key_id, member_id, channel_id, cost_micro, created_at, expires_at
          ) VALUES (?, 'probe_budget', NULL, NULL, ?, ?, ?, ?)`,
        )
        .run(id, channelId, micro, now, now + safeTtlMs);
    } catch {
      // Ignore if DB closed
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const t = this.probeLeaseTimers.get(id);
      if (t) {
        clearTimeout(t);
        this.probeLeaseTimers.delete(id);
      }
      this.inFlightBudgetReserveMicro = Math.max(
        0,
        this.inFlightBudgetReserveMicro - micro,
      );
      try {
        this.db.raw
          .prepare('DELETE FROM inflight_reservations WHERE id = ?')
          .run(id);
      } catch {
        // Ignore if DB closed
      }
    };
    const timer = setTimeout(release, safeTtlMs);
    timer.unref();
    this.probeLeaseTimers.set(id, timer);
    return release;
  }

  public getTodayProbeSpentCny(now = Date.now()): number {
    const dayStart = getBeijingDayStartMs(now);
    const row = this.db.raw
      .prepare(
        'SELECT COALESCE(SUM(probe_cost_cny), 0) AS total FROM verification_probes WHERE created_at >= ?',
      )
      .get(dayStart) as { total?: number } | undefined;
    return roundMicroCny(Number(row?.total ?? 0));
  }

  public getChannelTodayProbeSpentCny(
    channelId: string,
    now = Date.now(),
  ): number {
    const dayStart = getBeijingDayStartMs(now);
    const row = this.db.raw
      .prepare(
        'SELECT COALESCE(SUM(probe_cost_cny), 0) AS total FROM verification_probes WHERE channel_id = ? AND created_at >= ?',
      )
      .get(channelId, dayStart) as { total?: number } | undefined;
    return roundMicroCny(Number(row?.total ?? 0));
  }

  public getChannelDailyBudgetCapCny(
    channelId: string,
    now = Date.now(),
  ): number {
    const since24h = now - 24 * 60 * 60 * 1000;
    const row = this.db.raw
      .prepare(
        `SELECT COALESCE(SUM(cost_cny), 0) AS gross
         FROM request_logs
         WHERE COALESCE(served_channel_id, channel_id) = ? AND created_at >= ?
           AND outcome IN ('success', 'failover_success')`,
      )
      .get(channelId, since24h) as { gross?: number } | undefined;
    const gross24h = Number(row?.gross ?? 0);
    return Math.min(0.5, Math.max(0.03, gross24h * 0.015));
  }

  public checkBudgetForRoutineProbe(
    channelId: string,
    now = Date.now(),
    ignoreChannelCap = false,
  ): { allowed: true } | { allowed: false; reason: string; scope: 'global' | 'channel' } {
    const settings = this.db.getSystemSettings();
    const globalLimit = settings.verification.dailyBudgetCny;
    const globalSpent = roundMicroCny(
      this.getTodayProbeSpentCny(now) + this.getInFlightProbeReserveCny(),
    );
    if (globalSpent >= globalLimit) {
      return {
        allowed: false,
        scope: 'global',
        reason: `全站当日抽检预算已达上限 (${globalSpent.toFixed(2)}/${globalLimit.toFixed(2)} 元)`,
      };
    }

    if (!ignoreChannelCap) {
      const chCap = this.getChannelDailyBudgetCapCny(channelId, now);
      const chSpent = this.getChannelTodayProbeSpentCny(channelId, now);
      if (chSpent >= chCap) {
        return {
          allowed: false,
          scope: 'channel',
          reason: `单渠道当日抽检预算已达上限 (${chSpent.toFixed(3)}/${chCap.toFixed(3)} 元)`,
        };
      }
    }
    return { allowed: true };
  }

  private resolvePhysicalChannel(
    channel: ChannelRecord,
  ): ChannelRecord | null {
    const visited = new Set<string>([channel.id]);
    let cur = channel;
    while (cur.upstreamChannelId) {
      if (visited.has(cur.upstreamChannelId)) return null;
      const next = this.repo.getChannelById(cur.upstreamChannelId);
      if (!next) return null;
      visited.add(next.id);
      cur = next;
    }
    return cur;
  }

  /**
   * Executes a single mystery-shopper probe against a channel, records evidence,
   * settles probe cost (S4-D2: platform pays on pass/borderline; zero on fail),
   * and advances the sequential testing state machine (`verified -> suspect -> failed_confirmed`).
   */
  public async runProbe(opts: RunProbeOptions): Promise<RunProbeResult> {
    const now = opts.now ?? Date.now();
    let channel = this.repo.getChannelById(opts.channelId);
    if (!channel) {
      return { skipped: true, skipReason: 'channel_not_found' };
    }

    // Resale wrapper channels have no physical endpoint; automatic probes skip them,
    // while complaint follow-ups redirect to the underlying physical serving channel (C_root).
    if (channel.upstreamChannelId) {
      if (opts.triggerType !== 'complaint_followup') {
        return { skipped: true, skipReason: 'resale_channel_skipped' };
      }
      const root = this.resolvePhysicalChannel(channel);
      if (!root) {
        return { skipped: true, skipReason: 'resale_root_not_found' };
      }
      channel = root;
    }

    if (!isChannelProbeable(channel)) {
      return { skipped: true, skipReason: 'protocol_not_probeable' };
    }

    // Non-manual background probes must respect channel enable & quarantine state
    if (
      (!channel.enabled || channel.healthStatus === 'quarantined') &&
      opts.triggerType !== 'manual' &&
      opts.triggerType !== 'complaint_followup'
    ) {
      return {
        skipped: true,
        skipReason:
          channel.healthStatus === 'quarantined'
            ? 'channel_quarantined'
            : 'channel_disabled',
      };
    }

    const bypassAllBudget =
      opts.bypassBudget === true ||
      opts.triggerType === 'complaint_followup' ||
      opts.triggerType === 'manual';

    if (!bypassAllBudget) {
      // suspect_recheck still enforces the global daily cap (only relaxes per-channel cap)
      const ignoreChannelCap = opts.triggerType === 'suspect_recheck';
      const budget = this.checkBudgetForRoutineProbe(
        channel.id,
        now,
        ignoreChannelCap,
      );
      if (!budget.allowed) {
        return { skipped: true, skipReason: budget.reason };
      }
    }

    if (this.inFlightChannels.has(channel.id)) {
      return { skipped: true, skipReason: 'probe_already_in_flight' };
    }
    this.inFlightChannels.add(channel.id);
    const probeReserveId = `run_${crypto.randomBytes(6).toString('hex')}`;
    const releaseProbeReserve = bypassAllBudget
      ? () => {}
      : this.reserveInFlightProbeBudget(probeReserveId, channel.id, 0.02);

    try {
      const settings = this.db.getSystemSettings();
      const targetModel = pickProbeModel(channel, settings.publicModelId);
      const protocol = pickProbeProtocol(this.db, channel);
      const suite: ProbeSuiteCode =
        opts.suite ??
        (opts.triggerType === 'suspect_recheck' ? 'P5' : 'P1');

      const task: GeneratedProbeTask = generateProbeForSuite({
        suite,
        protocol,
        model: targetModel,
        stream: opts.stream ?? true,
        haystackBlocks: opts.haystackBlocks,
      });

      const url = buildUpstreamUrl(channel, protocol);
      const headers = buildUpstreamHeaders(channel, protocol, {
        'x-opencode-session': `ses_${crypto.randomBytes(12).toString('hex')}`,
      });
      const inputTokens = countRequestInputTokens(
        task.requestBody,
        targetModel,
      );

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('probe_timeout'), PROBE_TIMEOUT_MS);
      const startMs = Date.now();

      let verdict: ProbeVerdict = 'network_error';
      let score = 0;
      let ttftMs: number | null = null;
      let tpotMs: number | null = null;
      let outputTokens = 0;
      let evidence: VerificationProbeRecord['evidence'] = {
        promptSummary: task.promptSummary,
        expectedSummary: task.expectedSummary,
      };

      try {
        const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
          this.repo,
          channel,
          this.options?.allowPrivateUpstreamForMerchants,
        );
        const resp = await upstreamRequest(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(task.requestBody),
          signal: controller.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
        });

        if (!resp.ok) {
          const errText = await readResponseTextLimited(resp, 4096).catch(
            () => '',
          );
          verdict = 'network_error';
          score = 0;
          evidence.error = `HTTP ${resp.status}: ${errText.slice(0, 240)}`;
        } else {
          const obs = await consumeProbeResponse(
            resp,
            protocol,
            task.stream,
            startMs,
          );
          ttftMs = obs.ttftMs;
          outputTokens = obs.outputTokens;
          if (outputTokens > 0 && obs.durationMs > 0) {
            const decodeMs = Math.max(
              1,
              ttftMs !== null && obs.durationMs > ttftMs
                ? obs.durationMs - ttftMs
                : obs.durationMs,
            );
            tpotMs = Math.round((decodeMs / outputTokens) * 100) / 100;
          }
          const evalRes = task.evaluate(obs);
          verdict = evalRes.verdict;
          score = evalRes.score;
          evidence = {
            promptSummary: task.promptSummary,
            expectedSummary: task.expectedSummary,
            outputPreview: obs.visibleText.slice(0, 500),
            subScores: evalRes.subScores,
            notes: evalRes.notes,
          };
        }
      } catch (err) {
        verdict = 'network_error';
        score = 0;
        evidence.error =
          err instanceof Error ? err.message.slice(0, 240) : 'network_error';
      } finally {
        clearTimeout(timer);
      }

      // Calculate probe cost (S4-D2: platform pays merchant on pass/borderline; zero on fail/network_error)
      let probeCostCny = 0;
      if (
        (verdict === 'pass' || verdict === 'borderline') &&
        (inputTokens > 0 || outputTokens > 0)
      ) {
        const sample = computeSampleCost(
          {
            createdAt: now,
            inputTokens,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens,
            tier: channel.tier,
            sourceType: channel.sourceType,
            requestModel: targetModel,
            upstreamModel: targetModel,
          },
          settings.modelPricing,
        );
        const baseCny = sample.estimatedPaygCostCny + sample.monthlySavedCny;
        probeCostCny = roundMicroCny(
          Math.max(0, baseCny * channel.merchantMultiplier),
        );
      }

      const probeId = `prb_${crypto.randomBytes(6).toString('hex')}`;
      const merchantInfo = this.repo.getMerchantLookupById(
        channel.ownerMerchantId,
      );

      // Persist probe + probe_expense ledger settlement + sequential state transition atomically
      let nextStatus: ChannelVerificationStatus = channel.verificationStatus;
      let confirmedFailed = false;

      this.db.withSavepoint('sp_record_probe', () => {
        this.db.raw
          .prepare(
            `INSERT INTO verification_probes (
              id, created_at, channel_id, merchant_id, trigger_type,
              suite_mask, target_model, verdict, score, ttft_ms, tpot_ms,
              input_tokens, output_tokens, probe_cost_cny, evidence_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            probeId,
            now,
            channel.id,
            channel.ownerMerchantId,
            opts.triggerType,
            task.suiteMask,
            targetModel,
            verdict,
            score,
            ttftMs,
            tpotMs,
            inputTokens,
            outputTokens,
            probeCostCny,
            JSON.stringify(evidence),
          );

        // Settle probe expense: platform pays merchant on pass/borderline (zero-sum!)
        // A self-owned probe records its cost above, without paying a supplier subsidy.
        if (!this.db.singleMerchant && probeCostCny > 0) {
          const delayDays = merchantInfo?.settlementDelayDays ?? 0;
          const note = `神秘顾客抽检补贴 (${probeId}, ${task.suiteMask})`;
          if (delayDays > 0) {
            const ledId = `led_${crypto.randomBytes(6).toString('hex')}`;
            this.ledgerRepo.insertEntries(
              [
                {
                  createdAt: now,
                  requestId: null,
                  accountType: 'platform',
                  accountId: 'platform',
                  kind: 'probe_expense',
                  amountCny: -probeCostCny,
                  merchantId: channel.ownerMerchantId,
                  hop: 0,
                  note,
                },
                {
                  id: ledId,
                  createdAt: now,
                  requestId: null,
                  accountType: 'merchant_pending',
                  accountId: channel.ownerMerchantId,
                  kind: 'merchant_earning',
                  amountCny: probeCostCny,
                  merchantId: channel.ownerMerchantId,
                  hop: 0,
                  note,
                },
              ],
              { inTransaction: true, now },
            );
            this.db.raw
              .prepare(
                `INSERT INTO settlement_holds (
                  id, ledger_entry_id, request_id, merchant_id, hop,
                  amount_cny, status, created_at, matures_at, resolved_at, resolution_note
                ) VALUES (?, ?, ?, ?, 0, ?, 'pending', ?, ?, NULL, '')`,
              )
              .run(
                `hld_${crypto.randomBytes(6).toString('hex')}`,
                ledId,
                probeId,
                channel.ownerMerchantId,
                probeCostCny,
                now,
                now + delayDays * 24 * 60 * 60 * 1000,
              );
            this.db.raw
              .prepare(
                `UPDATE merchants
                 SET pending_earning_cny = ROUND(pending_earning_cny + ?, 6),
                     earned_total_cny = ROUND(earned_total_cny + ?, 6),
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(probeCostCny, probeCostCny, now, channel.ownerMerchantId);
          } else {
            const ownerWalletId = merchantInfo?.ownerWalletId ?? null;
            const validWallet =
              ownerWalletId !== null &&
              Boolean(
                this.db.raw
                  .prepare('SELECT 1 FROM members WHERE id = ? LIMIT 1')
                  .get(ownerWalletId),
              );
            this.ledgerRepo.insertEntries(
              [
                {
                  createdAt: now,
                  requestId: null,
                  accountType: 'platform',
                  accountId: 'platform',
                  kind: 'probe_expense',
                  amountCny: -probeCostCny,
                  merchantId: channel.ownerMerchantId,
                  hop: 0,
                  note,
                },
                {
                  createdAt: now,
                  requestId: null,
                  accountType: validWallet ? 'wallet' : 'merchant',
                  accountId: validWallet
                    ? ownerWalletId!
                    : channel.ownerMerchantId,
                  kind: 'merchant_earning',
                  amountCny: probeCostCny,
                  merchantId: channel.ownerMerchantId,
                  hop: 0,
                  note,
                },
              ],
              { inTransaction: true, now },
            );
            if (validWallet) {
              this.db.raw
                .prepare(
                  `UPDATE members
                   SET earned_cny = ROUND(earned_cny + ?, 6),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(probeCostCny, now, ownerWalletId!);
            }
            this.db.raw
              .prepare(
                `UPDATE merchants
                 SET earned_total_cny = ROUND(earned_total_cny + ?, 6),
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(probeCostCny, now, channel.ownerMerchantId);
            this.db.bumpMembersVersion();
            this.db.invalidateMerchantCache();
            this.repo.invalidateCaches();
          }
        }

        // Sequential hypothesis testing over last 5 non-network-error probes
        if (verdict !== 'network_error') {
          const recentProbes = toPlainArray(
            this.db.raw
              .prepare(
                `SELECT verdict, score
                 FROM verification_probes
                 WHERE channel_id = ?
                   AND verdict != 'network_error'
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 5`,
              )
              .all(channel.id) as Array<{ verdict: string; score: number }>,
          );
          const failCount = recentProbes.filter(
            (p) => p.verdict === 'fail',
          ).length;
          const avgScore =
            recentProbes.reduce((acc, p) => acc + Number(p.score ?? 0), 0) /
            Math.max(1, recentProbes.length);
          const consecutiveBorderline =
            recentProbes.length >= 2 &&
            recentProbes[0]!.verdict === 'borderline' &&
            recentProbes[1]!.verdict === 'borderline';
          const recentPasses =
            recentProbes.length >= 2 &&
            recentProbes[0]!.verdict === 'pass' &&
            recentProbes[1]!.verdict === 'pass';

          if (verdict === 'fail' && failCount >= 3 && avgScore < 55) {
            nextStatus = 'failed';
            confirmedFailed = true;
            this.db.raw
              .prepare(
                `UPDATE channels
                 SET verification_status = 'failed',
                     enabled = 0,
                     last_probed_at = ?,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, now, channel.id);

            // Freeze unsettled T+7 payouts for this merchant pending investigation
            if (channel.ownerMerchantId !== 'mch_platform') {
              this.db.raw
                .prepare(
                  `UPDATE merchants
                   SET settlement_frozen = 1,
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(now, channel.ownerMerchantId);
            }

            // Record redline violation (-40 pts) only on transition into 'failed'
            if (channel.verificationStatus !== 'failed') {
              this.db.raw
                .prepare(
                  `INSERT INTO reputation_events (
                    id, created_at, merchant_id, channel_id, event_type,
                    penalty_points, ref_id, summary
                  ) VALUES (?, ?, ?, ?, 'probe_failed', 40, ?, ?)`,
                )
                .run(
                  `rep_${crypto.randomBytes(6).toString('hex')}`,
                  now,
                  channel.ownerMerchantId,
                  channel.id,
                  probeId,
                  `神秘顾客序贯抽检实锤不通过（近 5 次失败 ${failCount} 次，均分 ${avgScore.toFixed(1)}），已停用渠道并冻结待结算款`,
                );
            }
          } else if (verdict === 'fail' || consecutiveBorderline) {
            nextStatus = 'suspect';
            this.db.raw
              .prepare(
                `UPDATE channels
                 SET verification_status = 'suspect',
                     last_probed_at = ?,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, now, channel.id);
          } else if (verdict === 'pass') {
            if (channel.verificationStatus === 'unverified' || recentPasses) {
              nextStatus = 'verified';
            } else if (channel.verificationStatus === 'failed') {
              // First clean pass after failure moves to 'suspect' until 2 consecutive passes verify it
              nextStatus = 'suspect';
            }
            this.db.raw
              .prepare(
                `UPDATE channels
                 SET verification_status = ?,
                     last_probed_at = ?,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(nextStatus, now, now, channel.id);
          } else {
            this.db.raw
              .prepare(
                'UPDATE channels SET last_probed_at = ?, updated_at = ? WHERE id = ?',
              )
              .run(now, now, channel.id);
          }
        } else {
          this.db.raw
            .prepare(
              'UPDATE channels SET last_probed_at = ?, updated_at = ? WHERE id = ?',
            )
            .run(now, now, channel.id);
        }
      });

      // Recalculate 4D reputation scores for channel & merchant
      recalculateChannelAndMerchantReputation(this.db, this.repo, channel.id, now);

      if (confirmedFailed) {
        this.notifier?.notify({
          event: 'channel_cooldown',
          title: `神秘顾客抽检实锤异常，渠道已停用（${channel.name}）`,
          message: `探针 ${probeId} (${task.suiteMask}) 得分 ${score}，已触发自动停流与待结算款冻结。`,
          dedupeKey: `probe_failed:${channel.id}`,
          details: {
            channelId: channel.id,
            merchantId: channel.ownerMerchantId,
            probeId,
            score,
          },
        });
      }

      const storedProbe = this.getProbeById(probeId);
      return {
        skipped: false,
        probe: storedProbe,
        newVerificationStatus: nextStatus,
        confirmedFailed,
      };
    } finally {
      this.inFlightChannels.delete(channel.id);
      releaseProbeReserve();
    }
  }

  /**
   * Non-homogeneous Poisson companion probe trigger called after real proxy requests.
   */
  public maybeScheduleCompanionProbe(channel: ChannelRecord): void {
    if (this.db.singleMerchant) return;
    if (channel.id.startsWith('byok_')) return;
    const settings = this.db.getSystemSettings();
    if (!settings.verification.enabled) return;
    const target = channel.upstreamChannelId
      ? this.resolvePhysicalChannel(channel)
      : channel;
    if (!target) return;
    if (
      !target.enabled ||
      target.healthStatus === 'quarantined' ||
      !target.apiKey.trim() ||
      !isChannelProbeable(target)
    ) {
      return;
    }
    if (
      this.inFlightChannels.has(target.id) ||
      this.scheduledChannels.has(target.id)
    ) {
      return;
    }

    const rate =
      target.verificationStatus === 'suspect'
        ? 0.25
        : target.verificationStatus === 'unverified'
          ? 0.08
          : COMPANION_SAMPLE_RATE;
    if (Math.random() >= rate) return;

    const triggerType: ProbeTriggerType =
      target.verificationStatus === 'suspect' ? 'suspect_recheck' : 'scheduled';
    const budget = this.checkBudgetForRoutineProbe(
      target.id,
      Date.now(),
      triggerType === 'suspect_recheck',
    );
    if (!budget.allowed) return;

    // Exponential random delay (mean 45s) to prevent timing correlation
    const delayMs = Math.min(
      180_000,
      Math.max(3_000, Math.round(-Math.log(1 - Math.random()) * 45_000)),
    );
    this.scheduledChannels.add(target.id);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.scheduledChannels.delete(target.id);
      void this.runProbe({
        channelId: target.id,
        triggerType,
      }).catch(() => {
        // Best-effort background probe
      });
    }, delayMs);
    timer.unref();
    this.pendingTimers.add(timer);
  }

  /**
   * Schedules an immediate randomized followup probe (used when a user submits a complaint).
   */
  public scheduleComplaintFollowup(
    channelId: string,
    reasonCode: string,
    delayMs?: number,
  ): Promise<RunProbeResult> {
    const suite: ProbeSuiteCode =
      reasonCode === 'tool_call_broken'
        ? 'P6'
        : reasonCode === 'garbled_or_truncated'
          ? 'P5'
          : 'P1';
    if (!delayMs || delayMs <= 0) {
      return this.runProbe({
        channelId,
        triggerType: 'complaint_followup',
        suite,
        bypassBudget: true,
      });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        void this.runProbe({
          channelId,
          triggerType: 'complaint_followup',
          suite,
          bypassBudget: true,
        })
          .then(resolve)
          .catch(() => resolve({ skipped: true, skipReason: 'probe_error' }));
      }, delayMs);
      timer.unref();
      this.pendingTimers.add(timer);
    });
  }

  public start(): void {
    if (this.db.singleMerchant) return;
    this.stop();
    this.patrolTimer = setInterval(() => {
      const settings = this.db.getSystemSettings();
      if (!settings.verification.enabled) return;
      const now = Date.now();
      const channels = this.repo
        .listChannels()
        .filter(
          (ch) =>
            !ch.upstreamChannelId &&
            ch.enabled &&
            ch.healthStatus !== 'quarantined' &&
            ch.visibility === 'public' &&
            ch.apiKey.trim() &&
            isChannelProbeable(ch),
        );
      for (const ch of channels) {
        const lastProbed = ch.lastProbedAt ?? 0;
        const staleMs =
          ch.verificationStatus === 'suspect'
            ? 15 * 60 * 1000
            : 6 * 60 * 60 * 1000;
        if (now - lastProbed >= staleMs) {
          const isSuspect = ch.verificationStatus === 'suspect';
          const budget = this.checkBudgetForRoutineProbe(ch.id, now, isSuspect);
          if (!budget.allowed) {
            if (budget.scope === 'global') break;
            continue;
          }
          void this.runProbe({
            channelId: ch.id,
            triggerType: isSuspect ? 'suspect_recheck' : 'scheduled',
          }).catch(() => {});
          break; // At most 1 idle patrol probe per tick
        }
      }
    }, IDLE_PATROL_TICK_MS);
    this.patrolTimer.unref();
  }

  public stop(): void {
    if (this.patrolTimer) {
      clearInterval(this.patrolTimer);
      this.patrolTimer = null;
    }
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.scheduledChannels.clear();
  }

  public getProbeById(id: string): VerificationProbeRecord | undefined {
    const row = this.db.raw
      .prepare(
        `SELECT p.*, c.name AS channel_name, m.name AS merchant_name
         FROM verification_probes p
         LEFT JOIN channels c ON c.id = p.channel_id
         LEFT JOIN merchants m ON m.id = p.merchant_id
         WHERE p.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProbeRow(row) : undefined;
  }

  public listProbes(filter?: {
    channelId?: string;
    merchantId?: string;
    verdict?: ProbeVerdict;
    limit?: number;
    offset?: number;
  }): { items: VerificationProbeRecord[]; total: number } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.channelId) {
      where.push('p.channel_id = ?');
      params.push(filter.channelId);
    }
    if (filter?.merchantId) {
      where.push('p.merchant_id = ?');
      params.push(filter.merchantId);
    }
    if (filter?.verdict) {
      where.push('p.verdict = ?');
      params.push(filter.verdict);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 200);
    const offset = Math.max(filter?.offset ?? 0, 0);

    const cntRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM verification_probes p ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT p.*, c.name AS channel_name, m.name AS merchant_name
           FROM verification_probes p
           LEFT JOIN channels c ON c.id = p.channel_id
           LEFT JOIN merchants m ON m.id = p.merchant_id
           ${whereSql}
           ORDER BY p.created_at DESC, p.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>,
    );

    return {
      items: rows.map((r) => this.mapProbeRow(r)),
      total: Number(cntRow?.cnt ?? 0),
    };
  }

  private mapProbeRow(row: Record<string, unknown>): VerificationProbeRecord {
    let evidence: VerificationProbeRecord['evidence'] = {};
    if (typeof row.evidence_json === 'string' && row.evidence_json) {
      try {
        evidence = JSON.parse(row.evidence_json) as VerificationProbeRecord['evidence'];
      } catch {
        evidence = {};
      }
    }
    return {
      id: String(row.id),
      createdAt: Number(row.created_at),
      channelId: String(row.channel_id),
      channelName: row.channel_name ? String(row.channel_name) : null,
      merchantId: String(row.merchant_id),
      merchantName: row.merchant_name ? String(row.merchant_name) : null,
      triggerType: String(row.trigger_type) as ProbeTriggerType,
      suiteMask: String(row.suite_mask ?? 'P1'),
      targetModel: String(row.target_model ?? ''),
      verdict: String(row.verdict) as ProbeVerdict,
      score: Number(row.score ?? 0),
      ttftMs:
        row.ttft_ms !== null && row.ttft_ms !== undefined
          ? Number(row.ttft_ms)
          : null,
      tpotMs:
        row.tpot_ms !== null && row.tpot_ms !== undefined
          ? Number(row.tpot_ms)
          : null,
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      probeCostCny: roundMicroCny(Number(row.probe_cost_cny ?? 0)),
      evidence,
    };
  }
}
