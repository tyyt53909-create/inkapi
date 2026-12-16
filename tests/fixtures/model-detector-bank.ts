// lmfpd-sdk cache format: two length-prefixed JSON headers. Keep the detector
// weights synthetic — tests cover catalog matching, parsing and relay drift,
// not the accuracy of a trained classifier. No external bank is downloaded.
function header(data: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(data));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(json.length);
  return Buffer.concat([prefix, json]);
}

export function modelDetectorBank(): Buffer {
  const families = ['claude', 'gpt', 'deepseek', 'gemini', 'qwen', 'llama',
    'grok', 'mistral', 'glm', 'kimi', 'minimax'];
  const targets = ['claude-sonnet-4.6', 'gpt-5', 'deepseek-v4.1-flash'];
  const models = families.flatMap((family, index) =>
    Array.from({ length: 5 }, (_, i) => {
      const id = (i === 0 && targets[index]) || `${family}-sample-${i}`;
      return { id, display_name: id, family, family_name: family, response_count: 1 };
    }),
  );
  const builtAt = '2026-01-01T00:00:00Z';
  const bundle = header({
    built_at: builtAt, models, files: { 'shared_detector.bin': { sha256: 'test' } },
  });

  // SDK v2 has a 355-bin histogram and four 16-bin ordered blocks, plus ten last digits.
  const params = (size: number) => ({ mean: Array(size).fill(0), scale: Array(size).fill(1) });
  const blocks = [params(355), params(74)];
  const bank = ({ mean, scale }: ReturnType<typeof params>) => {
    const centroids = models.map(() => mean);
    return { feature_mean: mean, feature_scale: scale, centroids,
      nuisance_basis: [], environment_centroids: [centroids] };
  };
  const bias = models.map((_, i) => i);
  const weights = models.map(() => [0]);
  const detector = header({
    schema: 'shared-detector-v2', bank_built_at: builtAt, base_sha256: 'test',
    model_ids: models.map(m => m.id), response_counts: models.map(m => m.response_count),
    ranker: {
      full_params: blocks, head_params: blocks, lda_weights: weights, lda_bias: bias,
      references: models.map(() => [Array(355 + 74).fill(0)]),
      bank: { hellinger: bank(blocks[0]!), ordered_blocks: bank(blocks[1]!) },
      positional: { params: [...blocks, params(1024), params(1024)], weights, bias },
      blend: { frequency: 0.5, positional: 0.5 },
    },
  });
  return Buffer.concat([bundle, detector, Buffer.alloc((4 - detector.length % 4) % 4)]);
}
