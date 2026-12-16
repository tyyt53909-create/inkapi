import type { ApiKeyView, CreditsSettings } from './types';

export type SpeechOutputFormat =
  | 'mp3'
  | 'opus'
  | 'aac'
  | 'flac'
  | 'wav'
  | 'pcm';

export type AsrResponseFormat =
  | 'json'
  | 'verbose_json'
  | 'text'
  | 'srt'
  | 'vtt';

export interface PlaygroundSpeechRequest {
  keyId: string;
  model: string;
  input: string;
  voice?: string;
  responseFormat?: SpeechOutputFormat;
  speed?: number;
}

export interface PlaygroundSpeechResult {
  blob: Blob;
  mimeType: string;
  byteLength: number;
  durationMs: number;
  requestId: string | null;
}

export interface PlaygroundTranscribeRequest {
  keyId: string;
  model: string;
  file: Blob;
  fileName?: string;
  language?: string;
  prompt?: string;
  responseFormat?: AsrResponseFormat;
}

export interface PlaygroundTranscribeResult {
  text: string;
  language?: string;
  durationSec?: number;
  rawFormat: AsrResponseFormat;
  durationMs: number;
  requestId: string | null;
}

export interface MeDailyUsagePoint {
  date: string;
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  avgTtftMs?: number | null;
}

export interface MeHourlyUsagePoint {
  timestamp: number;
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  avgTtftMs?: number | null;
}

export interface MeModelUsageItem {
  model: string;
  requests: number;
  successRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  outputTokens: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  shareRatio: number;
}

export interface MeKeyUsageItem {
  keyId: string;
  keyName: string;
  keyPrefix: string;
  enabled: boolean;
  requests: number;
  successRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  shareRatio: number;
}

export interface MeUsageStatsResponse {
  days: 7 | 30;
  credits: CreditsSettings;
  totals: {
    requests: number;
    successRequests: number;
    errorRequests: number;
    successRate: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheHitRate: number;
    outputTokens: number;
    totalTokens: number;
    spentCny: number;
    spentCredits: number;
  };
  daily: MeDailyUsagePoint[];
  hourly24h?: MeHourlyUsagePoint[];
  byModel: MeModelUsageItem[];
  byKey: MeKeyUsageItem[];
  savings?: {
    cacheSavedCny?: number;
    cacheReadTokens?: number;
    bpeSavedTokens?: number;
    bpeSavedCny?: number;
    bpeClampedCount?: number;
    offPeakSavedCny?: number;
  };
}

export interface RotateApiKeyResponse {
  key: ApiKeyView;
  plaintextKey: string;
}

/**
 * Generates a clean 16kHz 16-bit mono PCM WAV audio Blob (~0.5s soft chime)
 * entirely in memory so users can test ASR speech-to-text in one click without
 * needing a microphone permission prompt or local audio file.
 */
export function buildClientSampleWavBlob(
  durationMs = 500,
  freqHz = 440,
): Blob {
  const sampleRate = 16_000;
  const clampedMs = Math.max(100, Math.min(3_000, Math.floor(durationMs)));
  const numSamples = Math.floor((sampleRate * clampedMs) / 1000);
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const envelope = Math.sin((Math.PI * i) / numSamples);
    const sample = Math.sin(2 * Math.PI * freqHz * t) * 0.25 * envelope;
    view.setInt16(44 + i * 2, Math.round(sample * 32_767), true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}
