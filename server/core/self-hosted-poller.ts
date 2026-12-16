import type { ChannelRecord, FlashRepository } from '../db/repositories.js';
import { shouldAllowPrivateNetworkForChannel } from './ssrf.js';
import {
  buildProbeAuthHeaders,
  detectSelfHostedEngine,
  fetchProbeEndpoint,
  probeOllamaTagsAndPs,
} from './self-hosted/engine-detectors.js';
import {
  clamp,
  computeSelfHostedLoad,
  isOllamaModelLoaded,
  parseLlamaCppSlots,
  parseOllamaPsPayload,
  parseOpenMetricsForEngine,
  round4,
  stripTrailingV1,
} from './self-hosted/metrics-parsers.js';
import {
  DEFAULT_METRICS_SUPPRESS_MS,
  DEFAULT_PROBE_MAX_BYTES,
  DEFAULT_PROBE_TIMEOUT_MS,
  METRICS_PROBE_MAX_BYTES,
  METRICS_UNSUPPORTED_STATUSES,
  type DetectSelfHostedEngineOptions,
  type DetectSelfHostedEngineResult,
  type DetectSelfHostedEngineSpec,
  type DetectedModelDetail,
  type EngineTelemetrySample,
  type OllamaPsSummary,
  type OllamaTagsProbeResult,
  type ParsedOpenMetricsResult,
  type ProbeHttpTransport,
  type ResolvedSelfHostedEngineType,
  type SelfHostedPollerOptions,
  type SelfHostedTelemetrySnapshot,
} from './self-hosted/types.js';

export {
  computeSelfHostedLoad,
  detectSelfHostedEngine,
  isOllamaModelLoaded,
  parseOpenMetricsForEngine,
  probeOllamaTagsAndPs,
  stripTrailingV1,
  type DetectSelfHostedEngineOptions,
  type DetectSelfHostedEngineResult,
  type DetectSelfHostedEngineSpec,
  type DetectedModelDetail,
  type EngineTelemetrySample,
  type OllamaPsSummary,
  type OllamaTagsProbeResult,
  type ParsedOpenMetricsResult,
  type ProbeHttpTransport,
  type ResolvedSelfHostedEngineType,
  type SelfHostedPollerOptions,
  type SelfHostedTelemetrySnapshot,
};

export class SelfHostedTelemetryPoller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private pollAllInFlight = false;
  private readonly inFlightByChannel = new Map<
    string,
    Promise<SelfHostedTelemetrySnapshot>
  >();
  private readonly snapshots = new Map<string, SelfHostedTelemetrySnapshot>();
  private readonly metricsUnsupportedUntil = new Map<string, number>();
  private readonly consecutiveTimeouts = new Map<string, number>();
  private readonly detectedEngineCache = new Map<
    string,
    {
      baseUrl: string;
      engineType: ResolvedSelfHostedEngineType;
      engineVersion: string | null;
      totalSlots: number | null;
    }
  >();

  private readonly timeoutMs: number;
  private readonly metricsSuppressMs: number;
  private readonly fetchImpl: ProbeHttpTransport | undefined;

  constructor(
    private readonly repo: FlashRepository,
    private readonly options: SelfHostedPollerOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.metricsSuppressMs =
      options.metricsSuppressMs ?? DEFAULT_METRICS_SUPPRESS_MS;
    this.fetchImpl = options.fetchImpl;
  }

  public getSnapshot(channelId: string): SelfHostedTelemetrySnapshot | undefined {
    const snap = this.snapshots.get(channelId);
    return snap ? { ...snap } : undefined;
  }

  public isMetricsSuppressed(channelId: string, now = Date.now()): boolean {
    const until = this.metricsUnsupportedUntil.get(channelId);
    return until !== undefined && now < until;
  }

  public forgetChannel(channelId: string): void {
    this.snapshots.delete(channelId);
    this.metricsUnsupportedUntil.delete(channelId);
    this.consecutiveTimeouts.delete(channelId);
    this.detectedEngineCache.delete(channelId);
    this.inFlightByChannel.delete(channelId);
  }

  public start(intervalMs = 10_000): void {
    this.stop();
    this.startupTimer = setTimeout(() => {
      void this.pollAllOnce();
    }, 500);
    this.startupTimer.unref();

    this.timer = setInterval(() => {
      void this.pollAllOnce();
    }, intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async pollAllOnce(now = Date.now()): Promise<void> {
    if (this.pollAllInFlight) return;
    this.pollAllInFlight = true;
    try {
      const channels = this.repo
        .listChannels()
        .filter(
          (ch) =>
            ch.enabled &&
            !ch.upstreamChannelId &&
            ch.sourceType === 'self_hosted' &&
            ch.healthStatus !== 'quarantined',
        );
      if (channels.length === 0) return;
      await Promise.allSettled(
        channels.map((ch) => this.pollChannelOnce(ch, now)),
      );
    } finally {
      this.pollAllInFlight = false;
    }
  }

  public async pollChannelOnce(
    channel: ChannelRecord,
    now = Date.now(),
  ): Promise<SelfHostedTelemetrySnapshot> {
    if (channel.upstreamChannelId) {
      return (
        this.snapshots.get(channel.id) ?? {
          engineType: 'openai-compatible',
          engineVersion: null,
          metricsSupported: false,
          runningReqs: null,
          waitingReqs: null,
          kvCacheUsageRatio: null,
          engineCacheHitRate: null,
          preemptionsTotal: null,
          totalSlots: null,
          modelLoaded: null,
          vramRatio: null,
          effectiveMaxConcurrency: Math.max(1, channel.maxConcurrency),
          loadFactor: 1.0,
          loadSaturated: false,
          fetchedAt: now,
          error: '',
        }
      );
    }

    const existing = this.inFlightByChannel.get(channel.id);
    if (existing) {
      return existing;
    }

    const task = this.executePollChannel(channel, now).finally(() => {
      if (this.inFlightByChannel.get(channel.id) === task) {
        this.inFlightByChannel.delete(channel.id);
      }
    });
    this.inFlightByChannel.set(channel.id, task);
    return task;
  }

  private publishSnapshot(
    channelId: string,
    snapshot: SelfHostedTelemetrySnapshot,
  ): SelfHostedTelemetrySnapshot {
    this.snapshots.set(channelId, snapshot);
    this.options.onSnapshot?.(channelId, { ...snapshot });
    return { ...snapshot };
  }

  private handleProbeNetworkFailure(
    channel: ChannelRecord,
    engineType: ResolvedSelfHostedEngineType,
    effectiveMaxConcurrency: number,
    errorMessage: string,
    now: number,
  ): SelfHostedTelemetrySnapshot {
    const prevCount = this.consecutiveTimeouts.get(channel.id) ?? 0;
    const nextCount = prevCount + 1;
    this.consecutiveTimeouts.set(channel.id, nextCount);

    const activeCount = this.options.getActiveCount?.(channel.id) ?? 0;
    const prev = this.snapshots.get(channel.id);

    const shouldReportError = activeCount === 0 && nextCount >= 3;
    const reportedError = shouldReportError ? errorMessage : '';

    if (prev) {
      return this.publishSnapshot(channel.id, {
        ...prev,
        effectiveMaxConcurrency,
        fetchedAt: now,
        error: reportedError,
      });
    }

    return this.publishSnapshot(channel.id, {
      engineType,
      engineVersion: null,
      metricsSupported: false,
      runningReqs: null,
      waitingReqs: null,
      kvCacheUsageRatio: null,
      engineCacheHitRate: null,
      preemptionsTotal: null,
      totalSlots: null,
      modelLoaded: null,
      vramRatio: null,
      effectiveMaxConcurrency,
      loadFactor: 1.0,
      loadSaturated: false,
      fetchedAt: now,
      error: reportedError,
    });
  }

  private async resolveEngineForChannel(
    channel: ChannelRecord,
  ): Promise<{
    engineType: ResolvedSelfHostedEngineType;
    engineVersion: string | null;
    totalSlots: number | null;
  }> {
    if (channel.engineType !== 'auto' && channel.engineType !== 'cloud') {
      const cached = this.detectedEngineCache.get(channel.id);
      const sameUrl = cached && cached.baseUrl === channel.baseUrl;
      return {
        engineType: channel.engineType,
        engineVersion: sameUrl ? cached.engineVersion : null,
        totalSlots: sameUrl ? cached.totalSlots : null,
      };
    }

    const cached = this.detectedEngineCache.get(channel.id);
    if (cached && cached.baseUrl === channel.baseUrl) return cached;

    const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
      this.repo,
      channel,
    );
    const detected = await detectSelfHostedEngine(
      {
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        authType: channel.authType,
        authHeaderName: channel.authHeaderName,
        extraHeaders: channel.extraHeaders,
        endpointOverrides: channel.endpointOverrides,
      },
      {
        timeoutMs: this.timeoutMs,
        allowPrivateNetwork,
        fetchImpl: this.fetchImpl,
      },
    );
    const meta = {
      baseUrl: channel.baseUrl,
      engineType: detected.engineType,
      engineVersion: detected.engineVersion,
      totalSlots: detected.totalSlots,
    };
    if (detected.ok) {
      this.detectedEngineCache.set(channel.id, meta);
    }
    return meta;
  }

  private async executePollChannel(
    channel: ChannelRecord,
    now: number,
  ): Promise<SelfHostedTelemetrySnapshot> {
    const effectiveMaxConcurrency = Math.max(
      1,
      Math.round(
        this.options.getEffectiveMaxConcurrency?.(channel) ??
          channel.maxConcurrency,
      ),
    );
    const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
      this.repo,
      channel,
    );
    const root = stripTrailingV1(channel.baseUrl);
    const prev = this.snapshots.get(channel.id);
    const engineMeta = await this.resolveEngineForChannel(channel);
    const engineType = engineMeta.engineType;
    const jsonHeaders = buildProbeAuthHeaders(channel, 'application/json');
    const textHeaders = buildProbeAuthHeaders(
      channel,
      'text/plain; version=0.0.4, text/plain, */*',
    );

    if (engineType === 'ollama') {
      const psRes = await fetchProbeEndpoint(
        `${root}/api/ps`,
        jsonHeaders,
        this.timeoutMs,
        DEFAULT_PROBE_MAX_BYTES,
        this.fetchImpl,
        true,
        allowPrivateNetwork,
      );
      if (psRes.status === 0) {
        return this.handleProbeNetworkFailure(
          channel,
          engineType,
          effectiveMaxConcurrency,
          psRes.networkError || 'Ollama /api/ps 请求超时',
          now,
        );
      }

      this.consecutiveTimeouts.set(channel.id, 0);
      if (!psRes.ok) {
        return this.publishSnapshot(channel.id, {
          engineType,
          engineVersion: engineMeta.engineVersion ?? prev?.engineVersion ?? null,
          metricsSupported: false,
          runningReqs: null,
          waitingReqs: null,
          kvCacheUsageRatio: null,
          engineCacheHitRate: null,
          preemptionsTotal: null,
          totalSlots: null,
          modelLoaded: prev?.modelLoaded ?? null,
          loadedModels: prev?.loadedModels,
          vramRatio: prev?.vramRatio ?? null,
          effectiveMaxConcurrency,
          loadFactor: 1.0,
          loadSaturated: false,
          fetchedAt: now,
          error: `HTTP ${psRes.status}`,
        });
      }

      const runningModels = parseOllamaPsPayload(psRes.json);
      const targetModel = channel.upstreamModel.trim();
      const matched =
        !targetModel || targetModel === '*'
          ? runningModels
          : runningModels.filter(
              (m) =>
                m.name === targetModel ||
                m.name.startsWith(`${targetModel}:`) ||
                targetModel.startsWith(`${m.name}:`),
            );

      const modelLoaded = matched.length > 0;
      let vramRatio: number | null = null;
      if (matched.length > 0) {
        let totalSize = 0;
        let totalVram = 0;
        let hasSize = false;
        for (const m of matched) {
          if (m.size !== null && m.size > 0 && m.sizeVram !== null) {
            totalSize += m.size;
            totalVram += m.sizeVram;
            hasSize = true;
          }
        }
        if (hasSize && totalSize > 0) {
          vramRatio = round4(clamp(totalVram / totalSize, 0, 1));
        } else {
          const firstRatio = matched.find(
            (m) => m.vramRatio !== null,
          )?.vramRatio;
          vramRatio = firstRatio ?? null;
        }
      }

      return this.publishSnapshot(channel.id, {
        engineType,
        engineVersion: engineMeta.engineVersion ?? prev?.engineVersion ?? null,
        metricsSupported: false,
        runningReqs: null,
        waitingReqs: null,
        kvCacheUsageRatio: null,
        engineCacheHitRate: null,
        preemptionsTotal: null,
        totalSlots: null,
        modelLoaded,
        loadedModels: runningModels.map((m) => m.name),
        vramRatio,
        effectiveMaxConcurrency,
        loadFactor: 1.0,
        loadSaturated: false,
        fetchedAt: now,
        error: '',
      });
    }

    let metricsSupported = false;
    let runningReqs: number | null = null;
    let waitingReqs: number | null = null;
    let kvCacheUsageRatio: number | null = null;
    let engineCacheHitRate: number | null = null;
    let preemptionsTotal: number | null = null;
    let totalSlots: number | null =
      engineMeta.totalSlots ?? prev?.totalSlots ?? null;
    let modelLoaded: boolean | null = prev?.modelLoaded ?? true;
    let gotAnyHttpResponse = false;
    let lastNetworkError = '';

    const suppressedUntil = this.metricsUnsupportedUntil.get(channel.id);
    const metricsSuppressed =
      suppressedUntil !== undefined && now < suppressedUntil;

    if (!metricsSuppressed) {
      const metricsRes = await fetchProbeEndpoint(
        `${root}/metrics`,
        textHeaders,
        this.timeoutMs,
        METRICS_PROBE_MAX_BYTES,
        this.fetchImpl,
        false,
        allowPrivateNetwork,
      );
      if (metricsRes.status === 0) {
        lastNetworkError = metricsRes.networkError || '/metrics 请求超时';
      } else {
        gotAnyHttpResponse = true;
        if (METRICS_UNSUPPORTED_STATUSES.has(metricsRes.status)) {
          this.metricsUnsupportedUntil.set(
            channel.id,
            now + this.metricsSuppressMs,
          );
          metricsSupported = false;
        } else if (metricsRes.ok) {
          const parsed = parseOpenMetricsForEngine(metricsRes.text, engineType);
          if (parsed.matchedMetricsCount > 0) {
            metricsSupported = true;
            runningReqs = parsed.runningReqs;
            waitingReqs = parsed.waitingReqs;
            kvCacheUsageRatio = parsed.kvCacheUsageRatio;
            engineCacheHitRate = parsed.engineCacheHitRate;
            preemptionsTotal = parsed.preemptionsTotal;
          }
        }
      }
    }

    if (engineType === 'llamacpp' && !metricsSupported) {
      const [slotsRes, healthRes] = await Promise.all([
        fetchProbeEndpoint(
          `${root}/slots`,
          jsonHeaders,
          this.timeoutMs,
          DEFAULT_PROBE_MAX_BYTES,
          this.fetchImpl,
          true,
          allowPrivateNetwork,
        ),
        fetchProbeEndpoint(
          `${root}/health`,
          jsonHeaders,
          this.timeoutMs,
          DEFAULT_PROBE_MAX_BYTES,
          this.fetchImpl,
          true,
          allowPrivateNetwork,
        ),
      ]);

      if (slotsRes.status > 0) {
        gotAnyHttpResponse = true;
        if (slotsRes.ok) {
          const parsedSlots = parseLlamaCppSlots(slotsRes.json);
          if (parsedSlots) {
            totalSlots =
              parsedSlots.totalSlots > 0 ? parsedSlots.totalSlots : totalSlots;
            runningReqs = parsedSlots.runningReqs;
            waitingReqs = 0;
          }
        }
      } else if (slotsRes.networkError) {
        lastNetworkError = slotsRes.networkError;
      }

      if (healthRes.status > 0) {
        gotAnyHttpResponse = true;
        if (healthRes.status === 503) {
          modelLoaded = false;
        } else if (healthRes.ok) {
          modelLoaded = true;
        }
      }
    }

    if (
      !gotAnyHttpResponse &&
      metricsSuppressed &&
      engineType !== 'llamacpp'
    ) {
      const healthRes = await fetchProbeEndpoint(
        `${root}/health`,
        jsonHeaders,
        this.timeoutMs,
        DEFAULT_PROBE_MAX_BYTES,
        this.fetchImpl,
        false,
        allowPrivateNetwork,
      );
      if (healthRes.status > 0) {
        gotAnyHttpResponse = true;
        modelLoaded =
          healthRes.status === 503 ? false : healthRes.ok ? true : modelLoaded;
      } else {
        lastNetworkError = healthRes.networkError || '/health 请求超时';
      }
    }

    if (!gotAnyHttpResponse) {
      return this.handleProbeNetworkFailure(
        channel,
        engineType,
        effectiveMaxConcurrency,
        lastNetworkError || '探针网络不可达',
        now,
      );
    }

    this.consecutiveTimeouts.set(channel.id, 0);
    const { loadFactor, loadSaturated } = computeSelfHostedLoad(
      kvCacheUsageRatio,
      waitingReqs,
      effectiveMaxConcurrency,
    );

    return this.publishSnapshot(channel.id, {
      engineType,
      engineVersion: engineMeta.engineVersion ?? prev?.engineVersion ?? null,
      metricsSupported,
      runningReqs,
      waitingReqs,
      kvCacheUsageRatio,
      engineCacheHitRate,
      preemptionsTotal,
      totalSlots,
      modelLoaded,
      vramRatio: null,
      effectiveMaxConcurrency,
      loadFactor,
      loadSaturated,
      fetchedAt: now,
      error: '',
    });
  }
}
