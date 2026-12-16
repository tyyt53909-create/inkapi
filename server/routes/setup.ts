import type { IncomingMessage } from 'node:http';
import { Hono, type Context } from 'hono';
import type { AppConfig } from '../config.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  buildWindowsPowerShellRollbackScript,
  buildWindowsPowerShellSetupScript,
  hasDangerousPowerShellChars,
  validateSetupBaseUrlParam,
  validateSetupKeyParam,
  validateSetupModelParam,
} from './setup-ps1.js';

const DEFAULT_SAFE_SETUP_MODEL = 'deepseek-v4.1-flash';
const DEFAULT_SAFE_GEMINI_MODEL = 'gemini-2.5-flash';

export type SetupClientId =
  | 'claude-code'
  | 'opencode'
  | 'codex'
  | 'gemini-cli'
  | 'aider'
  | 'goose';

export interface SetupRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
}

const VALID_SETUP_CLIENTS = new Set<SetupClientId>([
  'claude-code',
  'opencode',
  'codex',
  'gemini-cli',
  'aider',
  'goose',
]);

const SAFE_HOST_RE = /^[a-zA-Z0-9.:[\]-]+$/;

function shSingleQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function isLoopbackHost(hostname: string): boolean {
  const cleaned = hostname.trim().toLowerCase();
  return (
    cleaned === '127.0.0.1' ||
    cleaned === 'localhost' ||
    cleaned === '::1' ||
    cleaned === '[::1]'
  );
}

function isAllowedSetupHost(rawHost: string, config: AppConfig): boolean {
  if (!rawHost || !SAFE_HOST_RE.test(rawHost)) return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${rawHost}`);
  } catch {
    return false;
  }
  const hostLower = parsed.host.toLowerCase();
  const hostnameLower = parsed.hostname.toLowerCase();
  if (isLoopbackHost(hostnameLower)) {
    return true;
  }
  const configuredHost = config.host.trim().toLowerCase();
  if (
    configuredHost &&
    configuredHost !== '0.0.0.0' &&
    configuredHost !== '::' &&
    configuredHost !== '[::]' &&
    (hostnameLower === configuredHost || hostLower === `${configuredHost}:${config.port}`)
  ) {
    return true;
  }
  for (const allowed of config.allowedSetupHosts ?? []) {
    const clean = allowed.trim().toLowerCase();
    if (clean && (hostLower === clean || hostnameLower === clean)) {
      return true;
    }
  }
  if (config.publicBaseUrl) {
    try {
      const pubUrl = new URL(config.publicBaseUrl);
      if (
        hostLower === pubUrl.host.toLowerCase() ||
        hostnameLower === pubUrl.hostname.toLowerCase()
      ) {
        return true;
      }
    } catch {
      // Ignore malformed publicBaseUrl
    }
  }
  return false;
}

function resolveSafeOrigin(c: Context, config: AppConfig): string {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl;
  }

  let fallbackOrigin = `http://127.0.0.1:${config.port}`;
  try {
    const parsed = new URL(c.req.url);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isAllowedSetupHost(parsed.host, config)
    ) {
      fallbackOrigin = parsed.origin;
    }
  } catch {
    // Use default fallbackOrigin
  }

  const rawHost = c.req.header('host')?.trim() ?? '';
  if (!isAllowedSetupHost(rawHost, config)) {
    return fallbackOrigin;
  }

  let proto = fallbackOrigin.startsWith('https://') ? 'https' : 'http';
  if (config.trustProxy) {
    const xfProto = c.req
      .header('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    if (xfProto === 'https' || xfProto === 'http') {
      proto = xfProto;
    }
  }

  try {
    const candidate = new URL(`${proto}://${rawHost}`);
    return candidate.origin;
  } catch {
    return fallbackOrigin;
  }
}

function buildNodeOrPythonRunner(jsScript: string, pyScript: string): string {
  return `if command -v node >/dev/null 2>&1; then
  node -e ${shSingleQuote(jsScript)}
elif command -v python3 >/dev/null 2>&1; then
  python3 -c ${shSingleQuote(pyScript)}
else
  echo "✗ 未检测到 node 或 python3，请手动复制页面下方的配置代码块。" >&2
  exit 1
fi`;
}

function buildSetupScript(
  client: SetupClientId,
  origin: string,
  defaultModel: string,
): string {
  const header = `#!/bin/sh
set -eu

export FLASH_ORIGIN=${shSingleQuote(origin)}
if [ -z "\${FLASH_MODEL:-}" ]; then
  FLASH_MODEL=${shSingleQuote(defaultModel)}
fi
export FLASH_MODEL

if [ -z "\${FLASH_KEY:-}" ]; then
  echo "✗ 缺少 FLASH_KEY 环境变量。请在工作台复制含密钥的完整单行命令，例如：" >&2
  echo "  curl -fsSL ${shSingleQuote(`${origin}/setup/${client}`)} | FLASH_KEY='fs-sk-your-key' sh" >&2
  exit 1
fi
`;

  let body = '';

  if (client === 'claude-code') {
    const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = process.env.HOME || os.homedir();
const dir = path.join(home, '.claude');
const file = path.join(dir, 'settings.json');
fs.mkdirSync(dir, { recursive: true });
let data = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8');
  const bak = file + '.bak.' + Math.floor(Date.now() / 1000);
  fs.writeFileSync(bak, raw, { mode: 0o600 });
  console.log('• 已备份原配置 -> ' + bak);
  if (raw.trim()) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  }
}
const envObj = (data.env && typeof data.env === 'object' && !Array.isArray(data.env)) ? data.env : {};
data.env = {
  ...envObj,
  ANTHROPIC_BASE_URL: process.env.FLASH_ORIGIN,
  ANTHROPIC_AUTH_TOKEN: process.env.FLASH_KEY,
  ANTHROPIC_MODEL: process.env.FLASH_MODEL,
};
fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\\n', { mode: 0o600 });
try { fs.chmodSync(file, 0o600); } catch {}
console.log('✓ 已写入 Claude Code 配置: ' + file);
`.trim();

    const py = `
import json, os, shutil, time
home = os.environ.get('HOME') or os.path.expanduser('~')
dir_path = os.path.join(home, '.claude')
file_path = os.path.join(dir_path, 'settings.json')
os.makedirs(dir_path, exist_ok=True)
data = {}
if os.path.exists(file_path):
    bak = f"{file_path}.bak.{int(time.time())}"
    shutil.copy2(file_path, bak)
    os.chmod(bak, 0o600)
    print(f"• 已备份原配置 -> {bak}")
    with open(file_path, 'r', encoding='utf-8') as f:
        raw = f.read().strip()
        if raw:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                data = parsed
env_obj = data.get('env') if isinstance(data.get('env'), dict) else {}
env_obj['ANTHROPIC_BASE_URL'] = os.environ['FLASH_ORIGIN']
env_obj['ANTHROPIC_AUTH_TOKEN'] = os.environ['FLASH_KEY']
env_obj['ANTHROPIC_MODEL'] = os.environ['FLASH_MODEL']
data['env'] = env_obj
with open(file_path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write('\\n')
os.chmod(file_path, 0o600)
print(f"✓ 已写入 Claude Code 配置: {file_path}")
`.trim();

    body = buildNodeOrPythonRunner(js, py);
  } else if (client === 'opencode') {
    const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = process.env.HOME || os.homedir();
const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
const dir = path.join(xdg, 'opencode');
const file = path.join(dir, 'opencode.json');
fs.mkdirSync(dir, { recursive: true });
let data = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8');
  const bak = file + '.bak.' + Math.floor(Date.now() / 1000);
  fs.writeFileSync(bak, raw, { mode: 0o600 });
  console.log('• 已备份原配置 -> ' + bak);
  if (raw.trim()) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  }
}
if (!data['$schema']) data['$schema'] = 'https://opencode.ai/config.json';
const providers = (data.provider && typeof data.provider === 'object' && !Array.isArray(data.provider)) ? data.provider : {};
const existingFs = (providers['flash-studio'] && typeof providers['flash-studio'] === 'object') ? providers['flash-studio'] : {};
const existingModels = (existingFs.models && typeof existingFs.models === 'object') ? existingFs.models : {};
const modelId = process.env.FLASH_MODEL;
providers['flash-studio'] = {
  ...existingFs,
  npm: '@ai-sdk/openai-compatible',
  name: 'Flash Studio',
  options: {
    ...(existingFs.options && typeof existingFs.options === 'object' ? existingFs.options : {}),
    baseURL: process.env.FLASH_ORIGIN + '/v1',
    apiKey: process.env.FLASH_KEY,
  },
  models: {
    ...existingModels,
    [modelId]: existingModels[modelId] || { name: modelId },
  },
};
data.provider = providers;
fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\\n', { mode: 0o600 });
try { fs.chmodSync(file, 0o600); } catch {}
console.log('✓ 已写入 OpenCode 配置: ' + file);
`.trim();

    const py = `
import json, os, shutil, time
home = os.environ.get('HOME') or os.path.expanduser('~')
xdg = os.environ.get('XDG_CONFIG_HOME') or os.path.join(home, '.config')
dir_path = os.path.join(xdg, 'opencode')
file_path = os.path.join(dir_path, 'opencode.json')
os.makedirs(dir_path, exist_ok=True)
data = {}
if os.path.exists(file_path):
    bak = f"{file_path}.bak.{int(time.time())}"
    shutil.copy2(file_path, bak)
    os.chmod(bak, 0o600)
    print(f"• 已备份原配置 -> {bak}")
    with open(file_path, 'r', encoding='utf-8') as f:
        raw = f.read().strip()
        if raw:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                data = parsed
data.setdefault('$schema', 'https://opencode.ai/config.json')
providers = data.get('provider') if isinstance(data.get('provider'), dict) else {}
existing_fs = providers.get('flash-studio') if isinstance(providers.get('flash-studio'), dict) else {}
existing_models = existing_fs.get('models') if isinstance(existing_fs.get('models'), dict) else {}
model_id = os.environ['FLASH_MODEL']
existing_models.setdefault(model_id, {'name': model_id})
opts = existing_fs.get('options') if isinstance(existing_fs.get('options'), dict) else {}
opts['baseURL'] = os.environ['FLASH_ORIGIN'] + '/v1'
opts['apiKey'] = os.environ['FLASH_KEY']
existing_fs.update({
    'npm': '@ai-sdk/openai-compatible',
    'name': 'Flash Studio',
    'options': opts,
    'models': existing_models,
})
providers['flash-studio'] = existing_fs
data['provider'] = providers
with open(file_path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write('\\n')
os.chmod(file_path, 0o600)
print(f"✓ 已写入 OpenCode 配置: {file_path}")
`.trim();

    body = buildNodeOrPythonRunner(js, py);
  } else if (client === 'gemini-cli') {
    const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = process.env.HOME || os.homedir();
const dir = path.join(home, '.gemini');
const dotenvFile = path.join(dir, '.env');
const shellEnvFile = path.join(dir, 'flash-studio.env');
fs.mkdirSync(dir, { recursive: true });
let raw = '';
if (fs.existsSync(dotenvFile)) {
  raw = fs.readFileSync(dotenvFile, 'utf8');
  const bak = dotenvFile + '.bak.' + Math.floor(Date.now() / 1000);
  fs.writeFileSync(bak, raw, { mode: 0o600 });
  console.log('• 已备份原配置 -> ' + bak);
}
const startTag = '# >>> flash-studio >>>';
const endTag = '# <<< flash-studio <<<';
const stripped = raw
  .replace(new RegExp(startTag + '[\\\\s\\\\S]*?' + endTag + '\\\\n?', 'g'), '')
  .split(/\\r?\\n/)
  .filter((line) => !/^\\s*(?:export\\s+)?(GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|GEMINI_BASE_URL|GEMINI_MODEL)\\s*=/.test(line))
  .join('\\n')
  .trimEnd();
const envVal = (v) => JSON.stringify(String(v));
const block = [
  startTag,
  '# Gemini CLI / @google/genai 自动在 GOOGLE_GEMINI_BASE_URL 后追加 /v1beta/...',
  'GEMINI_API_KEY=' + envVal(process.env.FLASH_KEY),
  'GOOGLE_GEMINI_BASE_URL=' + envVal(process.env.FLASH_ORIGIN),
  'GEMINI_BASE_URL=' + envVal(process.env.FLASH_ORIGIN),
  'GEMINI_MODEL=' + envVal(process.env.FLASH_MODEL),
  endTag,
].join('\\n');
const nextDotenv = (stripped ? stripped + '\\n\\n' : '') + block + '\\n';
fs.writeFileSync(dotenvFile, nextDotenv, { mode: 0o600 });
const shEsc = (v) => "'" + String(v).replace(/'/g, "'\\\\''") + "'";
const shellLines = [
  '# Flash Studio — Gemini CLI 环境变量（可在 ~/.zshrc 或 ~/.bashrc 中添加: . "$HOME/.gemini/flash-studio.env"）',
  'export GEMINI_API_KEY=' + shEsc(process.env.FLASH_KEY),
  'export GOOGLE_GEMINI_BASE_URL=' + shEsc(process.env.FLASH_ORIGIN),
  'export GEMINI_BASE_URL=' + shEsc(process.env.FLASH_ORIGIN),
  'export GEMINI_MODEL=' + shEsc(process.env.FLASH_MODEL),
].join('\\n') + '\\n';
fs.writeFileSync(shellEnvFile, shellLines, { mode: 0o600 });
try { fs.chmodSync(dotenvFile, 0o600); fs.chmodSync(shellEnvFile, 0o600); } catch {}
console.log('✓ 已写入 Gemini CLI 配置: ' + dotenvFile);
console.log('✓ 已保存 Shell 环境变量文件: ' + shellEnvFile);
console.log('  如需在任意终端生效，可将以下一行追加至 ~/.zshrc 或 ~/.bashrc（不会覆盖现有配置）：');
console.log('  [ -f "$HOME/.gemini/flash-studio.env" ] && . "$HOME/.gemini/flash-studio.env"');
`.trim();

    const py = `
import json, os, re, shutil, time
home = os.environ.get('HOME') or os.path.expanduser('~')
dir_path = os.path.join(home, '.gemini')
dotenv_file = os.path.join(dir_path, '.env')
shell_env_file = os.path.join(dir_path, 'flash-studio.env')
os.makedirs(dir_path, exist_ok=True)
raw = ''
if os.path.exists(dotenv_file):
    bak = f"{dotenv_file}.bak.{int(time.time())}"
    shutil.copy2(dotenv_file, bak)
    os.chmod(bak, 0o600)
    print(f"• 已备份原配置 -> {bak}")
    with open(dotenv_file, 'r', encoding='utf-8') as f:
        raw = f.read()
start_tag = '# >>> flash-studio >>>'
end_tag = '# <<< flash-studio <<<'
without_block = re.sub(re.escape(start_tag) + r'[\\s\\S]*?' + re.escape(end_tag) + r'\\n?', '', raw)
kept_lines = [
    ln for ln in without_block.splitlines()
    if not re.match(r'^\\s*(?:export\\s+)?(GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|GEMINI_BASE_URL|GEMINI_MODEL)\\s*=', ln)
]
stripped = '\\n'.join(kept_lines).rstrip()
block = '\\n'.join([
    start_tag,
    '# Gemini CLI / @google/genai 自动在 GOOGLE_GEMINI_BASE_URL 后追加 /v1beta/...',
    f'GEMINI_API_KEY={json.dumps(os.environ["FLASH_KEY"])}',
    f'GOOGLE_GEMINI_BASE_URL={json.dumps(os.environ["FLASH_ORIGIN"])}',
    f'GEMINI_BASE_URL={json.dumps(os.environ["FLASH_ORIGIN"])}',
    f'GEMINI_MODEL={json.dumps(os.environ["FLASH_MODEL"])}',
    end_tag,
])
next_dotenv = (stripped + '\\n\\n' if stripped else '') + block + '\\n'
with open(dotenv_file, 'w', encoding='utf-8') as f:
    f.write(next_dotenv)
def sh_esc(val):
    return "'" + str(val).replace("'", "'\\\\''") + "'"
shell_lines = '\\n'.join([
    '# Flash Studio — Gemini CLI 环境变量（可在 ~/.zshrc 或 ~/.bashrc 中添加: . "$HOME/.gemini/flash-studio.env"）',
    f'export GEMINI_API_KEY={sh_esc(os.environ["FLASH_KEY"])}',
    f'export GOOGLE_GEMINI_BASE_URL={sh_esc(os.environ["FLASH_ORIGIN"])}',
    f'export GEMINI_BASE_URL={sh_esc(os.environ["FLASH_ORIGIN"])}',
    f'export GEMINI_MODEL={sh_esc(os.environ["FLASH_MODEL"])}',
]) + '\\n'
with open(shell_env_file, 'w', encoding='utf-8') as f:
    f.write(shell_lines)
os.chmod(dotenv_file, 0o600)
os.chmod(shell_env_file, 0o600)
print(f"✓ 已写入 Gemini CLI 配置: {dotenv_file}")
print(f"✓ 已保存 Shell 环境变量文件: {shell_env_file}")
print('  如需在任意终端生效，可将以下一行追加至 ~/.zshrc 或 ~/.bashrc（不会覆盖现有配置）：')
print('  [ -f "$HOME/.gemini/flash-studio.env" ] && . "$HOME/.gemini/flash-studio.env"')
`.trim();

    body = buildNodeOrPythonRunner(js, py);
  } else if (client === 'aider') {
    const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = process.env.HOME || os.homedir();
const file = path.join(home, '.aider.conf.yml');
let raw = '';
if (fs.existsSync(file)) {
  raw = fs.readFileSync(file, 'utf8');
  const bak = file + '.bak.' + Math.floor(Date.now() / 1000);
  fs.writeFileSync(bak, raw, { mode: 0o600 });
  console.log('• 已备份原配置 -> ' + bak);
}
const startTag = '# >>> flash-studio >>>';
const endTag = '# <<< flash-studio <<<';
const stripped = raw.replace(new RegExp(startTag.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '[\\\\s\\\\S]*?' + endTag.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '\\\\n?', 'g'), '').trimEnd();
const block = [
  startTag,
  'openai-api-base: ' + JSON.stringify(process.env.FLASH_ORIGIN + '/v1'),
  'openai-api-key: ' + JSON.stringify(process.env.FLASH_KEY),
  'model: ' + JSON.stringify('openai/' + process.env.FLASH_MODEL),
  endTag,
].join('\\n');
const next = (stripped ? stripped + '\\n\\n' : '') + block + '\\n';
fs.writeFileSync(file, next, { mode: 0o600 });
try { fs.chmodSync(file, 0o600); } catch {}
console.log('✓ 已外科合并写入 Aider 配置（保留原有注释）: ' + file);
`.trim();

    const py = `
import json, os, re, shutil, time
home = os.environ.get('HOME') or os.path.expanduser('~')
file_path = os.path.join(home, '.aider.conf.yml')
raw = ''
if os.path.exists(file_path):
    bak = f"{file_path}.bak.{int(time.time())}"
    shutil.copy2(file_path, bak)
    os.chmod(bak, 0o600)
    print(f"• 已备份原配置 -> {bak}")
    with open(file_path, 'r', encoding='utf-8') as f:
        raw = f.read()
start_tag = '# >>> flash-studio >>>'
end_tag = '# <<< flash-studio <<<'
stripped = re.sub(re.escape(start_tag) + r'[\\s\\S]*?' + re.escape(end_tag) + r'\\n?', '', raw).rstrip()
block = '\\n'.join([
    start_tag,
    f'openai-api-base: {json.dumps(os.environ["FLASH_ORIGIN"] + "/v1")}',
    f'openai-api-key: {json.dumps(os.environ["FLASH_KEY"])}',
    f'model: {json.dumps("openai/" + os.environ["FLASH_MODEL"])}',
    end_tag,
])
next_content = (stripped + '\\n\\n' if stripped else '') + block + '\\n'
with open(file_path, 'w', encoding='utf-8') as f:
    f.write(next_content)
os.chmod(file_path, 0o600)
print(f"✓ 已外科合并写入 Aider 配置（保留原有注释）: {file_path}")
`.trim();

    body = buildNodeOrPythonRunner(js, py);
  } else if (client === 'goose') {
    const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = process.env.HOME || os.homedir();
const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
const dir = path.join(xdg, 'goose');
const file = path.join(dir, 'config.yaml');
const envFile = path.join(dir, 'flash-studio.env');
fs.mkdirSync(dir, { recursive: true });
let raw = '';
if (fs.existsSync(file)) {
  raw = fs.readFileSync(file, 'utf8');
  const bak = file + '.bak.' + Math.floor(Date.now() / 1000);
  fs.writeFileSync(bak, raw, { mode: 0o600 });
  console.log('• 已备份原配置 -> ' + bak);
}
const startTag = '# >>> flash-studio >>>';
const endTag = '# <<< flash-studio <<<';
const stripped = raw.replace(new RegExp(startTag.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '[\\\\s\\\\S]*?' + endTag.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '\\\\n?', 'g'), '').trimEnd();
const block = [
  startTag,
  'GOOSE_PROVIDER: "openai"',
  'OPENAI_HOST: ' + JSON.stringify(process.env.FLASH_ORIGIN),
  'OPENAI_BASE_PATH: "v1/chat/completions"',
  'GOOSE_MODEL: ' + JSON.stringify(process.env.FLASH_MODEL),
  endTag,
].join('\\n');
const next = (stripped ? stripped + '\\n\\n' : '') + block + '\\n';
fs.writeFileSync(file, next, { mode: 0o600 });
const shEsc = "'" + process.env.FLASH_KEY.replace(/'/g, "'\\\\''") + "'";
fs.writeFileSync(envFile, 'export OPENAI_API_KEY=' + shEsc + '\\n', { mode: 0o600 });
try { fs.chmodSync(file, 0o600); fs.chmodSync(envFile, 0o600); } catch {}
console.log('✓ 已外科合并写入 Goose 配置（保留原有注释）: ' + file);
console.log('✓ 运行: . "' + envFile + '" && goose session');
`.trim();

    const py = `
import json, os, re, shutil, time
home = os.environ.get('HOME') or os.path.expanduser('~')
xdg = os.environ.get('XDG_CONFIG_HOME') or os.path.join(home, '.config')
dir_path = os.path.join(xdg, 'goose')
file_path = os.path.join(dir_path, 'config.yaml')
env_file = os.path.join(dir_path, 'flash-studio.env')
os.makedirs(dir_path, exist_ok=True)
raw = ''
if os.path.exists(file_path):
    bak = f"{file_path}.bak.{int(time.time())}"
    shutil.copy2(file_path, bak)
    os.chmod(bak, 0o600)
    print(f"• 已备份原配置 -> {bak}")
    with open(file_path, 'r', encoding='utf-8') as f:
        raw = f.read()
start_tag = '# >>> flash-studio >>>'
end_tag = '# <<< flash-studio <<<'
stripped = re.sub(re.escape(start_tag) + r'[\\s\\S]*?' + re.escape(end_tag) + r'\\n?', '', raw).rstrip()
block = '\\n'.join([
    start_tag,
    'GOOSE_PROVIDER: "openai"',
    f'OPENAI_HOST: {json.dumps(os.environ["FLASH_ORIGIN"])}',
    'OPENAI_BASE_PATH: "v1/chat/completions"',
    f'GOOSE_MODEL: {json.dumps(os.environ["FLASH_MODEL"])}',
    end_tag,
])
next_content = (stripped + '\\n\\n' if stripped else '') + block + '\\n'
with open(file_path, 'w', encoding='utf-8') as f:
    f.write(next_content)
sh_esc = "'" + os.environ['FLASH_KEY'].replace("'", "'\\\\''") + "'"
with open(env_file, 'w', encoding='utf-8') as f:
    f.write(f"export OPENAI_API_KEY={sh_esc}\\n")
os.chmod(file_path, 0o600)
os.chmod(env_file, 0o600)
print(f"✓ 已外科合并写入 Goose 配置（保留原有注释）: {file_path}")
print(f'✓ 运行: . "{env_file}" && goose session')
`.trim();

    body = buildNodeOrPythonRunner(js, py);
  } else {
    // codex
    const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = process.env.HOME || os.homedir();
const dir = process.env.CODEX_HOME || path.join(home, '.codex');
const configFile = path.join(dir, 'config.toml');
const envFile = path.join(dir, 'flash-studio.env');
fs.mkdirSync(dir, { recursive: true });
const tomlEsc = (s) => JSON.stringify(String(s));
let raw = '';
if (fs.existsSync(configFile)) {
  raw = fs.readFileSync(configFile, 'utf8');
  const bak = configFile + '.bak.' + Math.floor(Date.now() / 1000);
  fs.writeFileSync(bak, raw, { mode: 0o600 });
  console.log('• 已备份原配置 -> ' + bak);
}
const startTag = '# >>> flash-studio >>>';
const endTag = '# <<< flash-studio <<<';
const stripped = raw.replace(new RegExp(startTag + '[\\\\s\\\\S]*?' + endTag + '\\\\n?', 'g'), '').trimEnd();
const firstTableMatch = /^\\s*\\[/m.exec(stripped);
const rawPreamble = firstTableMatch ? stripped.slice(0, firstTableMatch.index) : stripped;
const sections = firstTableMatch ? stripped.slice(firstTableMatch.index).trim() : '';
const keptPreambleLines = rawPreamble
  .split(/\\r?\\n/)
  .filter((line) => !/^\\s*(model_provider|model)\\s*=/.test(line));
while (keptPreambleLines.length && !keptPreambleLines[0].trim()) keptPreambleLines.shift();
while (keptPreambleLines.length && !keptPreambleLines[keptPreambleLines.length - 1].trim()) keptPreambleLines.pop();
const topLines = [
  'model_provider = "flash_studio"',
  'model = ' + tomlEsc(process.env.FLASH_MODEL),
  ...keptPreambleLines,
];
const block = [
  startTag,
  '[model_providers.flash_studio]',
  'name = "Flash Studio"',
  'base_url = ' + tomlEsc(process.env.FLASH_ORIGIN + '/v1'),
  'env_key = "FLASH_STUDIO_API_KEY"',
  'wire_api = "responses"',
  endTag,
].join('\\n');
const parts = [topLines.join('\\n')];
if (sections) parts.push(sections);
parts.push(block);
fs.writeFileSync(configFile, parts.join('\\n\\n') + '\\n', { mode: 0o600 });
const shEsc = "'" + String(process.env.FLASH_KEY).replace(/'/g, "'\\\\''") + "'";
fs.writeFileSync(envFile, 'export FLASH_STUDIO_API_KEY=' + shEsc + '\\n', { mode: 0o600 });
try { fs.chmodSync(configFile, 0o600); fs.chmodSync(envFile, 0o600); } catch {}
console.log('✓ 已写入 Codex 配置: ' + configFile);
console.log('✓ 已保存环境变量文件: ' + envFile + ' (运行: . "' + envFile + '" && codex)');
`.trim();

    const py = `
import json, os, re, shutil, time
home = os.environ.get('HOME') or os.path.expanduser('~')
dir_path = os.environ.get('CODEX_HOME') or os.path.join(home, '.codex')
config_file = os.path.join(dir_path, 'config.toml')
env_file = os.path.join(dir_path, 'flash-studio.env')
os.makedirs(dir_path, exist_ok=True)
raw = ''
if os.path.exists(config_file):
    bak = f"{config_file}.bak.{int(time.time())}"
    shutil.copy2(config_file, bak)
    os.chmod(bak, 0o600)
    print(f"• 已备份原配置 -> {bak}")
    with open(config_file, 'r', encoding='utf-8') as f:
        raw = f.read()
start_tag = '# >>> flash-studio >>>'
end_tag = '# <<< flash-studio <<<'
stripped = re.sub(re.escape(start_tag) + r'[\\s\\S]*?' + re.escape(end_tag) + r'\\n?', '', raw).rstrip()
table_match = re.search(r'^\\s*\\[', stripped, flags=re.M)
raw_preamble = stripped[:table_match.start()] if table_match else stripped
sections = stripped[table_match.start():].strip() if table_match else ''
kept_preamble = [
    ln for ln in raw_preamble.splitlines()
    if not re.match(r'^\\s*(model_provider|model)\\s*=', ln)
]
while kept_preamble and not kept_preamble[0].strip():
    kept_preamble.pop(0)
while kept_preamble and not kept_preamble[-1].strip():
    kept_preamble.pop()
top_lines = [
    'model_provider = "flash_studio"',
    f'model = {json.dumps(os.environ["FLASH_MODEL"])}',
    *kept_preamble,
]
parts = ['\\n'.join(top_lines)]
if sections:
    parts.append(sections)
block = '\\n'.join([
    start_tag,
    '[model_providers.flash_studio]',
    'name = "Flash Studio"',
    f'base_url = {json.dumps(os.environ["FLASH_ORIGIN"] + "/v1")}',
    'env_key = "FLASH_STUDIO_API_KEY"',
    'wire_api = "responses"',
    end_tag,
])
parts.append(block)
with open(config_file, 'w', encoding='utf-8') as f:
    f.write('\\n\\n'.join(parts) + '\\n')
sh_esc = "'" + os.environ['FLASH_KEY'].replace("'", "'\\\\''") + "'"
with open(env_file, 'w', encoding='utf-8') as f:
    f.write(f"export FLASH_STUDIO_API_KEY={sh_esc}\\n")
os.chmod(config_file, 0o600)
os.chmod(env_file, 0o600)
print(f"✓ 已写入 Codex 配置: {config_file}")
print(f'✓ 已保存环境变量文件: {env_file} (运行: . "{env_file}" && codex)')
`.trim();

    body = buildNodeOrPythonRunner(js, py);
  }

  const footer = `
if command -v curl >/dev/null 2>&1; then
  if curl -fsS -m 10 --noproxy '127.0.0.1,localhost,::1' -H "Authorization: Bearer \${FLASH_KEY}" "\${FLASH_ORIGIN}/v1/models" >/dev/null 2>&1; then
    echo "✓ Flash Studio 网关连通性验证通过 (\${FLASH_ORIGIN})"
  else
    echo "⚠ 配置文件已写入，但调用 \${FLASH_ORIGIN}/v1/models 未通过，请检查 Key 是否启用或网关地址是否可达。" >&2
  fi
fi
`;

  return `${header}\n${body}\n${footer}`;
}

export function buildRollbackScript(client: SetupClientId): string {
  const header = `#!/usr/bin/env sh
set -eu
# Flash Studio 一键回滚脚本 (${client})
# 自动恢复最近一次 .bak 备份；若无备份则仅清理 Flash Studio 注入块，保留原有配置。
`;

  const js = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const client = ${JSON.stringify(client)};
const home = process.env.HOME || os.homedir();
const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');

function resolveTarget(c) {
  if (c === 'claude-code') return path.join(home, '.claude', 'settings.json');
  if (c === 'opencode') return path.join(xdg, 'opencode', 'opencode.json');
  if (c === 'codex') return path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  if (c === 'gemini-cli') return path.join(home, '.gemini', '.env');
  if (c === 'aider') return path.join(home, '.aider.conf.yml');
  if (c === 'goose') return path.join(xdg, 'goose', 'config.yaml');
  throw new Error('Unknown client: ' + c);
}

const target = resolveTarget(client);
const dir = path.dirname(target);
const base = path.basename(target);
if (!fs.existsSync(dir)) {
  console.log('• 未发现配置目录，无需回滚: ' + dir);
  process.exit(0);
}

const ENV_FILE_CLIENTS = new Set(['codex', 'gemini-cli', 'goose']);
function removeFlashEnvFile() {
  if (!ENV_FILE_CLIENTS.has(client)) return;
  const envFile = path.join(dir, 'flash-studio.env');
  if (fs.existsSync(envFile)) {
    try { fs.unlinkSync(envFile); } catch {}
  }
}

const baks = fs.readdirSync(dir)
  .filter((name) => name.startsWith(base + '.bak.'))
  .map((name) => ({ name, ts: Number(name.slice((base + '.bak.').length)) || 0 }))
  .sort((a, b) => b.ts - a.ts);

if (baks.length > 0) {
  const latest = path.join(dir, baks[0].name);
  const content = fs.readFileSync(latest, 'utf8');
  fs.writeFileSync(target, content, { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch {}
  removeFlashEnvFile();
  console.log('✓ 已从最近备份还原 ' + client + ' 配置: ' + latest + ' -> ' + target);
  process.exit(0);
}

if (!fs.existsSync(target)) {
  removeFlashEnvFile();
  console.log('• 未找到配置文件或备份，无需回滚。');
  process.exit(0);
}

const raw = fs.readFileSync(target, 'utf8');
if (client === 'claude-code') {
  const data = JSON.parse(raw || '{}');
  if (data.env && typeof data.env === 'object') {
    delete data.env.ANTHROPIC_BASE_URL;
    delete data.env.ANTHROPIC_AUTH_TOKEN;
    delete data.env.ANTHROPIC_MODEL;
  }
  fs.writeFileSync(target, JSON.stringify(data, null, 2) + '\\n', { mode: 0o600 });
} else if (client === 'opencode') {
  const data = JSON.parse(raw || '{}');
  if (data.provider && typeof data.provider === 'object') {
    delete data.provider['flash-studio'];
  }
  fs.writeFileSync(target, JSON.stringify(data, null, 2) + '\\n', { mode: 0o600 });
} else if (client === 'codex') {
  let stripped = raw.replace(/# >>> flash-studio >>>[\\s\\S]*?# <<< flash-studio <<<\\r?\\n?/g, '').trimEnd();
  stripped = stripped.replace(/^\\s*\\[model_providers\\.flash_studio\\]\\s*(?:\\r?\\n(?!\\s*\\[)[^\\r\\n]*)*\\r?\\n?/gm, '').trimEnd();
  const firstTableMatch = /^\\s*\\[/m.exec(stripped);
  const rawPreamble = firstTableMatch ? stripped.slice(0, firstTableMatch.index) : stripped;
  const sections = firstTableMatch ? stripped.slice(firstTableMatch.index).trim() : '';
  const preambleLines = rawPreamble.split(/\\r?\\n/);
  const hadFlashProvider = preambleLines.some((line) => /^\\s*model_provider\\s*=\\s*["']flash_studio["']\\s*(?:#.*)?$/.test(line));
  const keptPreamble = preambleLines.filter((line) => {
    if (/^\\s*model_provider\\s*=\\s*["']flash_studio["']\\s*(?:#.*)?$/.test(line)) return false;
    if (hadFlashProvider && /^\\s*model\\s*=/.test(line)) return false;
    return true;
  });
  while (keptPreamble.length && !keptPreamble[0].trim()) keptPreamble.shift();
  while (keptPreamble.length && !keptPreamble[keptPreamble.length - 1].trim()) keptPreamble.pop();
  const parts = [];
  if (keptPreamble.length) parts.push(keptPreamble.join('\\n'));
  if (sections) parts.push(sections);
  fs.writeFileSync(target, parts.length ? parts.join('\\n\\n') + '\\n' : '', { mode: 0o600 });
} else {
  const cleaned = raw.replace(/# >>> flash-studio >>>[\\s\\S]*?# <<< flash-studio <<<\\n?/g, '').trimEnd();
  fs.writeFileSync(target, cleaned ? cleaned + '\\n' : '', { mode: 0o600 });
}
removeFlashEnvFile();
try { fs.chmodSync(target, 0o600); } catch {}
console.log('✓ 未检测到 .bak 备份，已原地移除 Flash Studio 注入项: ' + target);
`.trim();

  const py = `
import json, os, re, shutil
client = ${JSON.stringify(client)}
home = os.environ.get('HOME') or os.path.expanduser('~')
xdg = os.environ.get('XDG_CONFIG_HOME') or os.path.join(home, '.config')
targets = {
    'claude-code': os.path.join(home, '.claude', 'settings.json'),
    'opencode': os.path.join(xdg, 'opencode', 'opencode.json'),
    'codex': os.path.join(os.environ.get('CODEX_HOME') or os.path.join(home, '.codex'), 'config.toml'),
    'gemini-cli': os.path.join(home, '.gemini', '.env'),
    'aider': os.path.join(home, '.aider.conf.yml'),
    'goose': os.path.join(xdg, 'goose', 'config.yaml'),
}
target = targets[client]
dir_path = os.path.dirname(target)
base = os.path.basename(target)
if not os.path.isdir(dir_path):
    print(f"• 未发现配置目录，无需回滚: {dir_path}")
    raise SystemExit(0)
ENV_FILE_CLIENTS = ('codex', 'gemini-cli', 'goose')
def remove_flash_env_file():
    if client not in ENV_FILE_CLIENTS:
        return
    env_file = os.path.join(dir_path, 'flash-studio.env')
    if os.path.exists(env_file):
        try:
            os.remove(env_file)
        except OSError:
            pass
prefix = base + '.bak.'
baks = [n for n in os.listdir(dir_path) if n.startswith(prefix)]
baks.sort(key=lambda n: int(n[len(prefix):]) if n[len(prefix):].isdigit() else 0, reverse=True)
if baks:
    latest = os.path.join(dir_path, baks[0])
    shutil.copy2(latest, target)
    os.chmod(target, 0o600)
    remove_flash_env_file()
    print(f"✓ 已从最近备份还原 {client} 配置: {latest} -> {target}")
    raise SystemExit(0)
if not os.path.exists(target):
    remove_flash_env_file()
    print("• 未找到配置文件或备份，无需回滚。")
    raise SystemExit(0)
with open(target, 'r', encoding='utf-8') as f:
    raw = f.read()
if client == 'claude-code':
    data = json.loads(raw or '{}')
    if isinstance(data.get('env'), dict):
        for k in ('ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'):
            data['env'].pop(k, None)
    with open(target, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write('\\n')
elif client == 'opencode':
    data = json.loads(raw or '{}')
    if isinstance(data.get('provider'), dict):
        data['provider'].pop('flash-studio', None)
    with open(target, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write('\\n')
elif client == 'codex':
    stripped = re.sub(r'# >>> flash-studio >>>[\\s\\S]*?# <<< flash-studio <<<\\r?\\n?', '', raw).rstrip()
    stripped = re.sub(r'(?ms)^\\s*\\[model_providers\\.flash_studio\\]\\s*(?:\\r?\\n(?!\\s*\\[)[^\\r\\n]*)*\\r?\\n?', '', stripped).rstrip()
    table_match = re.search(r'^\\s*\\[', stripped, flags=re.M)
    raw_preamble = stripped[:table_match.start()] if table_match else stripped
    sections = stripped[table_match.start():].strip() if table_match else ''
    preamble_lines = raw_preamble.splitlines()
    had_flash_provider = any(re.match(r'^\\s*model_provider\\s*=\\s*["\\x27]flash_studio["\\x27]\\s*(?:#.*)?$', ln) for ln in preamble_lines)
    kept_preamble = []
    for ln in preamble_lines:
        if re.match(r'^\\s*model_provider\\s*=\\s*["\\x27]flash_studio["\\x27]\\s*(?:#.*)?$', ln):
            continue
        if had_flash_provider and re.match(r'^\\s*model\\s*=', ln):
            continue
        kept_preamble.append(ln)
    while kept_preamble and not kept_preamble[0].strip():
        kept_preamble.pop(0)
    while kept_preamble and not kept_preamble[-1].strip():
        kept_preamble.pop()
    parts = []
    if kept_preamble:
        parts.append('\\n'.join(kept_preamble))
    if sections:
        parts.append(sections)
    with open(target, 'w', encoding='utf-8') as f:
        f.write(('\\n\\n'.join(parts) + '\\n') if parts else '')
else:
    cleaned = re.sub(r'# >>> flash-studio >>>[\\s\\S]*?# <<< flash-studio <<<\\n?', '', raw).rstrip()
    with open(target, 'w', encoding='utf-8') as f:
        f.write((cleaned + '\\n') if cleaned else '')
remove_flash_env_file()
os.chmod(target, 0o600)
print(f"✓ 未检测到 .bak 备份，已原地移除 Flash Studio 注入项: {target}")
`.trim();

  return `${header}\n${buildNodeOrPythonRunner(js, py)}\n`;
}

function parseSetupOs(
  raw: string | undefined,
): { ok: true; os: 'unix' | 'win' } | { ok: false; message: string } {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (
    !normalized ||
    normalized === 'unix' ||
    normalized === 'sh' ||
    normalized === 'posix' ||
    normalized === 'mac' ||
    normalized === 'macos' ||
    normalized === 'linux'
  ) {
    return { ok: true, os: 'unix' };
  }
  if (normalized === 'win' || normalized === 'windows' || normalized === 'ps1') {
    return { ok: true, os: 'win' };
  }
  return {
    ok: false,
    message: 'Unsupported os parameter. Use os=unix or os=win.\n',
  };
}

export function createSetupRoutes(deps: SetupRouteDeps): Hono {
  const router = new Hono();

  router.get('/:client/rollback', (c) => {
    const client = c.req.param('client')?.trim().toLowerCase() as SetupClientId;
    if (!VALID_SETUP_CLIENTS.has(client)) {
      return c.text(
        'Unsupported client. Use claude-code, opencode, codex, gemini-cli, aider, or goose.\n',
        404,
      );
    }
    const osParsed = parseSetupOs(c.req.query('os'));
    if (!osParsed.ok) {
      return c.text(osParsed.message, 400);
    }
    if (osParsed.os === 'win') {
      return new Response(buildWindowsPowerShellRollbackScript(client), {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }
    return new Response(buildRollbackScript(client), {
      status: 200,
      headers: {
        'content-type': 'text/x-shellscript; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  });

  router.get('/:client', (c) => {
    const client = c.req.param('client')?.trim().toLowerCase() as SetupClientId;
    if (!VALID_SETUP_CLIENTS.has(client)) {
      return c.text(
        'Unsupported client. Use /setup/claude-code, /setup/opencode, /setup/codex, /setup/gemini-cli, /setup/aider, or /setup/goose.\n',
        404,
      );
    }

    const osParsed = parseSetupOs(c.req.query('os'));
    if (!osParsed.ok) {
      return c.text(osParsed.message, 400);
    }

    if (
      c.req.query('action')?.trim().toLowerCase() === 'rollback' ||
      c.req.query('mode')?.trim().toLowerCase() === 'rollback'
    ) {
      if (osParsed.os === 'win') {
        return new Response(buildWindowsPowerShellRollbackScript(client), {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
          },
        });
      }
      return new Response(buildRollbackScript(client), {
        status: 200,
        headers: {
          'content-type': 'text/x-shellscript; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    if (client === 'gemini-cli') {
      const rawHost = c.req.header('host')?.trim() ?? '';
      let urlHost = '';
      try {
        urlHost = new URL(c.req.url).host;
      } catch {
        urlHost = '';
      }
      if (
        (rawHost && !isAllowedSetupHost(rawHost, deps.config)) ||
        (!rawHost && urlHost && !isAllowedSetupHost(urlHost, deps.config))
      ) {
        return c.text('Untrusted or invalid Host header.\n', 400);
      }
    }

    const keyCheck = validateSetupKeyParam(c.req.query('key'));
    if (!keyCheck.ok) {
      return c.text(`${keyCheck.message}\n`, 400);
    }
    const modelCheck = validateSetupModelParam(c.req.query('model'));
    if (!modelCheck.ok) {
      return c.text(`${modelCheck.message}\n`, 400);
    }
    const baseUrlCheck = validateSetupBaseUrlParam(
      c.req.query('baseUrl'),
      (host) => isAllowedSetupHost(host, deps.config),
      deps.config.publicBaseUrl ?? undefined,
    );
    if (!baseUrlCheck.ok) {
      return c.text(`${baseUrlCheck.message}\n`, 400);
    }

    const origin = baseUrlCheck.value ?? resolveSafeOrigin(c, deps.config);
    const rawConfiguredDefault = deps.db.getSystemSettings().publicModelId ?? '';
    const configuredCheck = validateSetupModelParam(
      hasDangerousPowerShellChars(rawConfiguredDefault)
        ? rawConfiguredDefault
        : rawConfiguredDefault.trim(),
    );
    const safeConfiguredDefault = configuredCheck.ok
      ? configuredCheck.value
      : null;
    const defaultModel =
      modelCheck.value ??
      (client === 'gemini-cli'
        ? safeConfiguredDefault || DEFAULT_SAFE_GEMINI_MODEL
        : safeConfiguredDefault || DEFAULT_SAFE_SETUP_MODEL);

    if (osParsed.os === 'win') {
      const script = buildWindowsPowerShellSetupScript({
        client,
        origin,
        defaultModel,
        embeddedKey: keyCheck.value,
      });
      return new Response(script, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    const script = buildSetupScript(client, origin, defaultModel);

    return new Response(script, {
      status: 200,
      headers: {
        'content-type': 'text/x-shellscript; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  });

  return router;
}
