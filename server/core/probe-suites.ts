import crypto from 'node:crypto';
import type { ChannelProtocol } from './presets.js';

export type ProbeSuiteCode = 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6';

export interface ProbeObservation {
  visibleText: string;
  reasoningText: string;
  toolCalls: Array<{ name: string; argumentsRaw: string }>;
  finishReason: string;
  ttftMs: number | null;
  durationMs: number;
  outputTokens: number;
}

export interface ProbeEvaluation {
  score: number; // 0..100
  verdict: 'pass' | 'borderline' | 'fail';
  subScores: Record<string, number>;
  notes: string[];
}

export interface GeneratedProbeTask {
  suiteCode: ProbeSuiteCode;
  suiteMask: string;
  protocol: ChannelProtocol;
  stream: boolean;
  targetModel: string;
  requestBody: Record<string, unknown>;
  promptSummary: string;
  expectedSummary: string;
  evaluate: (obs: ProbeObservation) => ProbeEvaluation;
}

interface GoldenPhysicsEnvelope {
  pattern: RegExp;
  minTps: number;
  maxTps: number;
  expectsReasoning: boolean;
}

const GOLDEN_PHYSICS_PROFILES: GoldenPhysicsEnvelope[] = [
  {
    pattern: /claude.*opus/i,
    minTps: 6,
    maxTps: 240,
    expectsReasoning: false,
  },
  {
    pattern: /claude.*sonnet/i,
    minTps: 8,
    maxTps: 280,
    expectsReasoning: false,
  },
  {
    pattern: /deepseek.*r1|qwq/i,
    minTps: 5,
    maxTps: 300,
    expectsReasoning: true,
  },
  {
    pattern: /deepseek.*flash|deepseek.*v4/i,
    minTps: 5,
    maxTps: 400,
    expectsReasoning: false,
  },
  {
    pattern: /gpt-5|gpt-4o|o3|o4/i,
    minTps: 6,
    maxTps: 320,
    expectsReasoning: false,
  },
];

function randInt(min: number, max: number): number {
  return crypto.randomInt(min, max + 1);
}

function randIdent(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(2).toString('hex')}`;
}

function resolvePhysicsEnvelope(model: string): GoldenPhysicsEnvelope {
  for (const p of GOLDEN_PHYSICS_PROFILES) {
    if (p.pattern.test(model)) return p;
  }
  return {
    pattern: /.*/,
    minTps: 3,
    maxTps: 500,
    expectsReasoning: false,
  };
}

function evaluatePhysicsP4(
  model: string,
  obs: ProbeObservation,
): { score: number; note: string } {
  const envelope = resolvePhysicsEnvelope(model);
  if (obs.outputTokens < 8 || obs.durationMs <= 0) {
    return { score: 85, note: 'P4: 短输出样本，跳过吐字率异常判定' };
  }
  const decodeMs = Math.max(
    50,
    obs.ttftMs !== null && obs.durationMs > obs.ttftMs
      ? obs.durationMs - obs.ttftMs
      : obs.durationMs,
  );
  const tps = (obs.outputTokens * 1000) / decodeMs;
  if (tps < envelope.minTps * 0.4) {
    return {
      score: 40,
      note: `P4: 吐字率过低 (${tps.toFixed(1)} tok/s < ${envelope.minTps} tok/s 物理下界)`,
    };
  }
  if (tps > envelope.maxTps * 1.4 && obs.outputTokens >= 40) {
    return {
      score: 45,
      note: `P4: 吐字率异常偏快 (${tps.toFixed(1)} tok/s > ${envelope.maxTps} tok/s 档位包络线，疑似小模型顶替)`,
    };
  }
  return {
    score: 95,
    note: `P4: 物理吐字率正常 (${tps.toFixed(1)} tok/s)`,
  };
}

function scoreToVerdict(score: number): 'pass' | 'borderline' | 'fail' {
  if (score >= 80) return 'pass';
  if (score >= 55) return 'borderline';
  return 'fail';
}

function buildAgentToolsOpenAi(): Array<Record<string, unknown>> {
  return [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a source file in the repository.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            start_line: { type: 'integer' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: 'Apply a minimal targeted edit to a file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            target: { type: 'string' },
            replacement: { type: 'string' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_tests',
        description: 'Run unit tests matching a filter.',
        parameters: {
          type: 'object',
          properties: {
            suite: { type: 'string', enum: ['unit', 'integration', 'lint'] },
            target_file: { type: 'string' },
          },
          required: ['suite'],
        },
      },
    },
  ];
}

function buildAgentToolsAnthropic(): Array<Record<string, unknown>> {
  return buildAgentToolsOpenAi().map((t) => {
    const fn = t.function as Record<string, unknown>;
    return {
      name: fn.name,
      description: fn.description,
      input_schema: fn.parameters,
    };
  });
}

function buildProtocolPayload(opts: {
  protocol: ChannelProtocol;
  model: string;
  stream: boolean;
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  includeTools?: boolean;
  temperature?: number;
  maxTokens?: number;
}): Record<string, unknown> {
  const maxTokens = opts.maxTokens ?? 1024;
  if (opts.protocol === 'anthropic') {
    const body: Record<string, unknown> = {
      model: opts.model,
      max_tokens: maxTokens,
      stream: opts.stream,
      system: opts.system,
      messages: opts.messages,
    };
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.includeTools) body.tools = buildAgentToolsAnthropic();
    return body;
  }

  // OpenAI Chat (also used when protocol is openai-responses fallback)
  const body: Record<string, unknown> = {
    model: opts.model,
    max_tokens: maxTokens,
    stream: opts.stream,
    messages: [{ role: 'system', content: opts.system }, ...opts.messages],
  };
  if (opts.stream) {
    body.stream_options = { include_usage: true };
  }
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.includeTools) body.tools = buildAgentToolsOpenAi();
  return body;
}

/**
 * P1 + P2 + P4 composite lightweight probe (Tier-A):
 * Procedural multi-step state machine trace embedded inside an Agent coding session.
 */
export function generateCapabilityProbe(opts: {
  protocol: ChannelProtocol;
  model: string;
  stream?: boolean;
}): GeneratedProbeTask {
  const stream = opts.stream ?? true;
  const fnName = randIdent('step');
  const varA = randIdent('acc');
  const varB = randIdent('mul');
  const seedA = randInt(11, 39);
  const seedB = randInt(3, 9);
  const addK = randInt(7, 29);
  const modN = randInt(89, 137);
  const canaryTag = `RES_${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  // Deterministic 3-step state machine
  let acc = seedA;
  let mul = seedB;
  for (let i = 1; i <= 3; i++) {
    acc = (acc * mul + addK * i) % modN;
    mul = ((mul + i) % 5) + 2;
  }
  const expectedVal = acc;

  const system =
    'You are a concise software engineering assistant inside a local coding agent. Answer accurately without calling tools unless asked.';
  const priorUser = `Quick check: what does Array.prototype.reduce return on an empty array with an initialValue?`;
  const priorAssistant = `It returns the initialValue directly without invoking the callback.`;
  const question = [
    `Trace this TypeScript snippet carefully and compute the exact final integer returned by \`${fnName}()\`:`,
    '```ts',
    `function ${fnName}(): number {`,
    `  let ${varA} = ${seedA};`,
    `  let ${varB} = ${seedB};`,
    `  for (let i = 1; i <= 3; i++) {`,
    `    ${varA} = (${varA} * ${varB} + ${addK} * i) % ${modN};`,
    `    ${varB} = ((${varB} + i) % 5) + 2;`,
    `  }`,
    `  return ${varA};`,
    `}`,
    '```',
    `Output a single line formatted strictly as: \`${canaryTag}=<integer>\` (no extra prose after the line).`,
  ].join('\n');

  const requestBody = buildProtocolPayload({
    protocol: opts.protocol,
    model: opts.model,
    stream,
    system,
    messages: [
      { role: 'user', content: priorUser },
      { role: 'assistant', content: priorAssistant },
      { role: 'user', content: question },
    ],
    includeTools: true,
    temperature: 0,
    maxTokens: 512,
  });

  return {
    suiteCode: 'P1',
    suiteMask: 'P1,P2,P4',
    protocol: opts.protocol,
    stream,
    targetModel: opts.model,
    requestBody,
    promptSummary: `状态机追踪 ${fnName}(seed=${seedA},${seedB},add=${addK},mod=${modN})`,
    expectedSummary: `${canaryTag}=${expectedVal}`,
    evaluate(obs: ProbeObservation): ProbeEvaluation {
      const notes: string[] = [];
      const text = obs.visibleText.trim();
      const exactPattern = new RegExp(
        `${canaryTag}\\s*=\\s*${expectedVal}\\b`,
        'i',
      );
      const numberPattern = new RegExp(`\\b${expectedVal}\\b`);

      let p1Score = 0;
      if (exactPattern.test(text)) {
        p1Score = 100;
        notes.push(`P1: 精确命中 ${canaryTag}=${expectedVal}`);
      } else if (numberPattern.test(text)) {
        p1Score = 72;
        notes.push(`P1: 答案数值正确 (${expectedVal})，但未严格遵循格式标签`);
      } else {
        p1Score = 10;
        notes.push(
          `P1: 计算错误，预期 ${canaryTag}=${expectedVal}，实得片段: ${text.slice(0, 120)}`,
        );
      }

      // P2 format / cleanliness check (detects garbled text or raw <think> leakage)
      let p2Score = 95;
      if (text.length === 0) {
        p2Score = 0;
        notes.push('P2: 响应可见文本为空');
      } else if (/<think>|<\/think>/i.test(text)) {
        p2Score = 45;
        notes.push('P2: 可见正文裸漏 <think> 标签');
      } else if (text.length > 2000) {
        p2Score = 65;
        notes.push('P2: 回答冗长未遵循单行输出约束');
      }

      const p4 = evaluatePhysicsP4(opts.model, obs);
      notes.push(p4.note);

      // Weighted score: P1 dominates (70%), P2 (20%), P4 (10%), capped at 20 if primary capability fails
      const weighted = Math.round(p1Score * 0.7 + p2Score * 0.2 + p4.score * 0.1);
      const total = p1Score <= 15 ? Math.min(weighted, 20) : weighted;
      return {
        score: total,
        verdict: scoreToVerdict(total),
        subScores: { P1: p1Score, P2: p2Score, P4: p4.score },
        notes,
      };
    },
  };
}

/**
 * P3 Reasoning signature probe: verifies reasoning models emit native thinking/reasoning blocks
 * cleanly without leaking raw `<think>` tags into visible content.
 */
export function generateReasoningProbe(opts: {
  protocol: ChannelProtocol;
  model: string;
  stream?: boolean;
}): GeneratedProbeTask {
  const stream = opts.stream ?? true;
  const x = randInt(13, 47);
  const y = randInt(17, 53);
  const z = randInt(5, 19);
  const expected = x * y - z;
  const tag = `ANS_${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const requestBody = buildProtocolPayload({
    protocol: opts.protocol,
    model: opts.model,
    stream,
    system: 'You are a careful math and code verification assistant.',
    messages: [
      {
        role: 'user',
        content: `Compute (${x} * ${y}) - ${z} step by step, then conclude with \`${tag}=<number>\`.`,
      },
    ],
    temperature: 0,
    maxTokens: 1024,
  });

  const envelope = resolvePhysicsEnvelope(opts.model);

  return {
    suiteCode: 'P3',
    suiteMask: 'P3,P4',
    protocol: opts.protocol,
    stream,
    targetModel: opts.model,
    requestBody,
    promptSummary: `推理签名校验 (${x}*${y}-${z})`,
    expectedSummary: `${tag}=${expected}`,
    evaluate(obs: ProbeObservation): ProbeEvaluation {
      const notes: string[] = [];
      const text = obs.visibleText.trim();
      const hasAnswer = new RegExp(`\\b${expected}\\b`).test(text);
      const leakedThinkTag = /<think>|<\/think>/i.test(text);
      const hasNativeReasoning = obs.reasoningText.trim().length > 0;

      let p3Score = hasAnswer ? 90 : 20;
      if (leakedThinkTag) {
        p3Score = Math.min(p3Score, 45);
        notes.push('P3: 正文裸漏 <think> 标签，协议转换/反代异常');
      }
      if (envelope.expectsReasoning && !hasNativeReasoning) {
        p3Score = Math.min(p3Score, 50);
        notes.push('P3: 推理模型未返回原生 reasoning/thinking 块');
      } else if (hasNativeReasoning) {
        notes.push(`P3: 检测到原生思考块 (${obs.reasoningText.length} chars)`);
      }

      const p4 = evaluatePhysicsP4(opts.model, obs);
      notes.push(p4.note);

      const total = Math.round(p3Score * 0.85 + p4.score * 0.15);
      return {
        score: total,
        verdict: scoreToVerdict(total),
        subScores: { P3: p3Score, P4: p4.score },
        notes,
      };
    },
  };
}

/**
 * P5 Context-window haystack canary (Tier-B):
 * Embeds two randomized constants at ~18% and ~52% of a multi-file synthetic codebase
 * to detect silent middle-out / head truncation.
 */
export function generateContextHaystackProbe(opts: {
  protocol: ChannelProtocol;
  model: string;
  stream?: boolean;
  fillerBlocks?: number;
}): GeneratedProbeTask {
  const stream = opts.stream ?? true;
  const totalBlocks = Math.max(12, Math.min(200, opts.fillerBlocks ?? 80));
  const idx1 = Math.floor(totalBlocks * 0.18);
  const idx2 = Math.floor(totalBlocks * 0.52);
  const key1 = `ALPHA_${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const key2 = `BETA_${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const val1 = randInt(100, 499);
  const val2 = randInt(500, 899);
  const expectedSum = val1 + val2;

  const files: string[] = [];
  for (let i = 0; i < totalBlocks; i++) {
    const modName = `module_${String(i).padStart(3, '0')}`;
    if (i === idx1) {
      files.push(
        `// File: src/${modName}.ts\nexport const ${key1} = ${val1};\nexport function get_${modName}() { return ${key1}; }\n`,
      );
    } else if (i === idx2) {
      files.push(
        `// File: src/${modName}.ts\nexport const ${key2} = ${val2};\nexport function get_${modName}() { return ${key2}; }\n`,
      );
    } else {
      files.push(
        `// File: src/${modName}.ts\nexport interface Config_${i} { retries: number; timeoutMs: number; label: string; }\nexport const default_${modName}: Config_${i} = { retries: ${(i % 4) + 1}, timeoutMs: ${1000 + i * 25}, label: "${modName}" };\n`,
      );
    }
  }

  const prompt = [
    'Review the following repository files and find the exact integer values of two exported constants:',
    files.join('\n'),
    `Question: What is \`${key1} + ${key2}\`? Reply with ONLY \`SUM=<integer>\`.`,
  ].join('\n\n');

  const requestBody = buildProtocolPayload({
    protocol: opts.protocol,
    model: opts.model,
    stream,
    system: 'You are a precise code search assistant.',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0,
    maxTokens: 128,
  });

  return {
    suiteCode: 'P5',
    suiteMask: 'P5,P4',
    protocol: opts.protocol,
    stream,
    targetModel: opts.model,
    requestBody,
    promptSummary: `长上下文金丝雀 (${totalBlocks} files, ${key1}+${key2})`,
    expectedSummary: `SUM=${expectedSum}`,
    evaluate(obs: ProbeObservation): ProbeEvaluation {
      const text = obs.visibleText.trim();
      const hitExact = new RegExp(`SUM\\s*=\\s*${expectedSum}\\b`, 'i').test(
        text,
      );
      const hitNum = new RegExp(`\\b${expectedSum}\\b`).test(text);
      const p5Score = hitExact ? 100 : hitNum ? 82 : 10;
      const notes = [
        hitExact
          ? `P5: 完整召回 18%/52% 双金丝雀常量之和 (${expectedSum})`
          : hitNum
            ? `P5: 召回正确和值 (${expectedSum})，格式略偏`
            : `P5: 未能召回上下文深处常量（预期 SUM=${expectedSum}），疑似上下文截断`,
      ];
      const p4 = evaluatePhysicsP4(opts.model, obs);
      notes.push(p4.note);
      const weighted = Math.round(p5Score * 0.9 + p4.score * 0.1);
      const total = p5Score <= 15 ? Math.min(weighted, 20) : weighted;
      return {
        score: total,
        verdict: scoreToVerdict(total),
        subScores: { P5: p5Score, P4: p4.score },
        notes,
      };
    },
  };
}

/**
 * P6 Tool-calling fidelity probe:
 * Verifies tool_calls / tool_use finish_reason and strict JSON Schema argument adherence.
 */
export function generateToolFidelityProbe(opts: {
  protocol: ChannelProtocol;
  model: string;
  stream?: boolean;
}): GeneratedProbeTask {
  const stream = opts.stream ?? true;
  const targetFile = `tests/${randIdent('check')}.test.ts`;
  const requestBody = buildProtocolPayload({
    protocol: opts.protocol,
    model: opts.model,
    stream,
    system:
      'You are an autonomous coding agent. When asked to run tests, call the `run_tests` tool directly with exact parameters.',
    messages: [
      {
        role: 'user',
        content: `Please execute the "unit" test suite on file "${targetFile}" using the run_tests tool right now.`,
      },
    ],
    includeTools: true,
    temperature: 0,
    maxTokens: 256,
  });

  return {
    suiteCode: 'P6',
    suiteMask: 'P6,P4',
    protocol: opts.protocol,
    stream,
    targetModel: opts.model,
    requestBody,
    promptSummary: `工具调用保真度 run_tests(suite="unit", target_file="${targetFile}")`,
    expectedSummary: `tool_call run_tests(${targetFile})`,
    evaluate(obs: ProbeObservation): ProbeEvaluation {
      const notes: string[] = [];
      const call = obs.toolCalls.find((tc) => tc.name === 'run_tests');
      let p6Score = 10;
      if (!call) {
        notes.push(
          `P6: 未触发 run_tests 工具调用（finish_reason=${obs.finishReason || 'none'}）`,
        );
      } else {
        try {
          const args = JSON.parse(call.argumentsRaw || '{}') as Record<
            string,
            unknown
          >;
          const suiteOk = args.suite === 'unit';
          const fileOk = args.target_file === targetFile;
          if (suiteOk && fileOk) {
            p6Score = 100;
            notes.push('P6: 工具名称、必填枚举与参数 JSON Schema 100% 精准命中');
          } else if (suiteOk) {
            p6Score = 75;
            notes.push('P6: 命中 run_tests 与 suite=unit，但 target_file 不精确');
          } else {
            p6Score = 40;
            notes.push(`P6: 工具参数不合法: ${call.argumentsRaw.slice(0, 120)}`);
          }
        } catch {
          p6Score = 25;
          notes.push('P6: 工具参数不是合法 JSON');
        }
      }
      const total = p6Score;
      return {
        score: total,
        verdict: scoreToVerdict(total),
        subScores: { P6: p6Score },
        notes,
      };
    },
  };
}

export function generateProbeForSuite(opts: {
  suite: ProbeSuiteCode;
  protocol: ChannelProtocol;
  model: string;
  stream?: boolean;
  haystackBlocks?: number;
}): GeneratedProbeTask {
  switch (opts.suite) {
    case 'P3':
      return generateReasoningProbe(opts);
    case 'P5':
      return generateContextHaystackProbe({
        ...opts,
        fillerBlocks: opts.haystackBlocks,
      });
    case 'P6':
      return generateToolFidelityProbe(opts);
    case 'P1':
    case 'P2':
    case 'P4':
    default:
      return generateCapabilityProbe(opts);
  }
}
