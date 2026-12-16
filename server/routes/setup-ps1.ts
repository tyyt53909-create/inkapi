import type { SetupClientId } from './setup.js';

// Reject control characters, newlines, Unicode line breaks, single quotes
// (ASCII + PowerShell Unicode smart single quotes), backticks, quotes,
// subshell/pipeline/chaining metacharacters for PowerShell injection safety.
const CONTROL_OR_LINE_BREAK_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;
const PS_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g;
const DANGEROUS_PS_CHAR_RE =
  /[\x00-\x1f\x7f\u0085\u2028\u2029'\u2018\u2019\u201a\u201b`"$;&|<>(){}[\]\\]/;
const SAFE_KEY_PARAM_RE = /^[A-Za-z0-9._-]{1,200}$/;
const SAFE_MODEL_PARAM_RE = /^[A-Za-z0-9._:/@+-]{1,160}$/;

export function hasDangerousPowerShellChars(val: string): boolean {
  return DANGEROUS_PS_CHAR_RE.test(val) || val.includes('$(');
}

/**
 * Escapes a validated string as a PowerShell single-quoted literal.
 * In PowerShell, single-quoted strings do NOT expand variables or subexpressions;
 * ASCII single quotes and Unicode smart single-quote delimiters (`\u2018-\u201b`)
 * must all be doubled to prevent string breakout.
 */
export function psSingleQuote(val: string): string {
  if (CONTROL_OR_LINE_BREAK_RE.test(val)) {
    throw new Error('Value contains disallowed control or newline characters');
  }
  return `'${val.replace(PS_SINGLE_QUOTE_RE, '$&$&')}'`;
}

export function validateSetupKeyParam(
  raw: string | undefined,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  if (hasDangerousPowerShellChars(raw) || !SAFE_KEY_PARAM_RE.test(raw)) {
    return {
      ok: false,
      message:
        'Invalid key parameter: only letters, digits, ".", "_", and "-" are allowed (max 200 chars).',
    };
  }
  return { ok: true, value: raw };
}

export function validateSetupModelParam(
  raw: string | undefined,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  if (hasDangerousPowerShellChars(raw) || !SAFE_MODEL_PARAM_RE.test(raw)) {
    return {
      ok: false,
      message:
        'Invalid model parameter: contains disallowed characters or exceeds 160 chars.',
    };
  }
  return { ok: true, value: raw };
}

export function validateSetupBaseUrlParam(
  raw: string | undefined,
  isAllowedHost: (host: string) => boolean,
  configuredPublicBaseUrl?: string,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  if (CONTROL_OR_LINE_BREAK_RE.test(raw)) {
    return {
      ok: false,
      message: 'Invalid baseUrl parameter: contains disallowed control characters.',
    };
  }
  const trimmed = raw.trim();
  if (
    hasDangerousPowerShellChars(trimmed) ||
    /[\s']/.test(trimmed) ||
    trimmed.length > 256
  ) {
    return {
      ok: false,
      message: 'Invalid baseUrl parameter: contains disallowed characters.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'Invalid baseUrl parameter: malformed URL.' };
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return {
      ok: false,
      message:
        'Invalid baseUrl parameter: only clean http/https origin URLs are allowed.',
    };
  }
  if (!isAllowedHost(parsed.host)) {
    return {
      ok: false,
      message: 'Untrusted baseUrl host.',
    };
  }
  if (configuredPublicBaseUrl) {
    try {
      const pubOrigin = new URL(configuredPublicBaseUrl).origin;
      if (parsed.origin !== pubOrigin) {
        return {
          ok: false,
          message: 'baseUrl must match configured PUBLIC_BASE_URL.',
        };
      }
    } catch {
      // ignore malformed publicBaseUrl
    }
  }
  return { ok: true, value: parsed.origin };
}

function buildPsHelpers(): string {
  return `
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Utf8File {
  param([string]$Path, [string]$Content)
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Backup-ConfigFile {
  param([string]$Path)
  if (Test-Path -LiteralPath $Path) {
    $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $bak = "$Path.bak.$ts"
    Copy-Item -LiteralPath $Path -Destination $bak -Force
    Write-Host "• 已备份原配置 -> $bak"
    return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
  }
  return ''
}

function ConvertTo-JsonStringLiteral {
  param([string]$Value)
  return ($Value | ConvertTo-Json -Compress)
}

function Escape-PsSingleQuoted {
  param([string]$Value)
  return "'" + [regex]::Replace($Value, "['\\u2018-\\u201B]", '$0$0') + "'"
}

function ConvertFrom-JsonSafe {
  param([string]$JsonText)
  if ([string]::IsNullOrWhiteSpace($JsonText)) { return @{} }
  $obj = $JsonText | ConvertFrom-Json
  return ,(ConvertTo-DeepHashtable $obj)
}

function ConvertTo-DeepHashtable {
  param($InputObject)
  if ($null -eq $InputObject) { return $null }
  if ($InputObject -is [System.Collections.IDictionary]) {
    $ht = @{}
    foreach ($k in $InputObject.Keys) { $ht[$k] = ConvertTo-DeepHashtable $InputObject[$k] }
    return $ht
  }
  if ($InputObject -is [pscustomobject]) {
    $ht = @{}
    foreach ($prop in $InputObject.PSObject.Properties) {
      $ht[$prop.Name] = ConvertTo-DeepHashtable $prop.Value
    }
    return $ht
  }
  if ($InputObject -is [System.Collections.IEnumerable] -and -not ($InputObject -is [string])) {
    $arr = @()
    foreach ($item in $InputObject) { $arr += ,(ConvertTo-DeepHashtable $item) }
    return ,$arr
  }
  return $InputObject
}
`.trim();
}

export function buildWindowsPowerShellSetupScript(params: {
  client: SetupClientId;
  origin: string;
  defaultModel: string;
  embeddedKey?: string | null;
}): string {
  const { client, origin, defaultModel, embeddedKey } = params;
  const originLit = psSingleQuote(origin);
  const modelLit = psSingleQuote(defaultModel);
  const keyAssignment = embeddedKey
    ? `$FlashKey = ${psSingleQuote(embeddedKey)}`
    : `$FlashKey = $env:FLASH_KEY`;
  const setupUrlLit = psSingleQuote(`${origin}/setup/${client}?os=win`);

  const header = `# Flash Studio Windows PowerShell 一键接入脚本 (${client})
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$FlashOrigin = ${originLit}
$FlashModel = if ([string]::IsNullOrWhiteSpace($env:FLASH_MODEL)) { ${modelLit} } else { $env:FLASH_MODEL }
${keyAssignment}

if ([string]::IsNullOrWhiteSpace($FlashKey)) {
  Write-Error "✗ 缺少 FLASH_KEY 环境变量。请在工作台复制完整 PowerShell 命令，例如：\`n  \$env:FLASH_KEY='fs-sk-your-key'; irm ${setupUrlLit} | iex"
  exit 1
}
if ([regex]::IsMatch($FlashKey, '[\\x00-\\x1f\\x7f\\u0085\\u2028\\u2029]')) {
  throw "✗ FLASH_KEY 包含非法控制字符或换行符，已拒绝执行。"
}
if ([regex]::IsMatch($FlashModel, '[\\x00-\\x1f\\x7f\\u0085\\u2028\\u2029]')) {
  throw "✗ FLASH_MODEL 包含非法控制字符或换行符，已拒绝执行。"
}

$HomeDir = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
$XdgConfigHome = if (-not [string]::IsNullOrWhiteSpace($env:XDG_CONFIG_HOME)) { $env:XDG_CONFIG_HOME } else { Join-Path $HomeDir '.config' }

${buildPsHelpers()}
`;

  let body = '';

  if (client === 'claude-code') {
    body = `
$ConfigDir = Join-Path $HomeDir '.claude'
$ConfigFile = Join-Path $ConfigDir 'settings.json'
$Raw = Backup-ConfigFile -Path $ConfigFile

$Data = @{}
if (-not [string]::IsNullOrWhiteSpace($Raw)) {
  $Parsed = ConvertFrom-JsonSafe -JsonText $Raw
  if ($Parsed -is [System.Collections.IDictionary]) {
    $Data = $Parsed
  }
}
if (-not ($Data.ContainsKey('env') -and ($Data['env'] -is [System.Collections.IDictionary]))) {
  $Data['env'] = @{}
}
$Data['env']['ANTHROPIC_BASE_URL'] = $FlashOrigin
$Data['env']['ANTHROPIC_AUTH_TOKEN'] = $FlashKey
$Data['env']['ANTHROPIC_MODEL'] = $FlashModel

$JsonOut = ($Data | ConvertTo-Json -Depth 20) + "\`n"
Write-Utf8File -Path $ConfigFile -Content $JsonOut
Write-Host "✓ 已写入 Claude Code 配置: $ConfigFile"
`.trim();
  } else if (client === 'opencode') {
    body = `
$ConfigDir = Join-Path $XdgConfigHome 'opencode'
$ConfigFile = Join-Path $ConfigDir 'opencode.json'
$Raw = Backup-ConfigFile -Path $ConfigFile

$Data = @{}
if (-not [string]::IsNullOrWhiteSpace($Raw)) {
  $Parsed = ConvertFrom-JsonSafe -JsonText $Raw
  if ($Parsed -is [System.Collections.IDictionary]) {
    $Data = $Parsed
  }
}
if (-not $Data.ContainsKey('$schema')) {
  $Data['$schema'] = 'https://opencode.ai/config.json'
}
if (-not ($Data.ContainsKey('provider') -and ($Data['provider'] -is [System.Collections.IDictionary]))) {
  $Data['provider'] = @{}
}
$ExistingFs = if ($Data['provider'].ContainsKey('flash-studio') -and ($Data['provider']['flash-studio'] -is [System.Collections.IDictionary])) {
  $Data['provider']['flash-studio']
} else { @{} }
$ExistingOpts = if ($ExistingFs.ContainsKey('options') -and ($ExistingFs['options'] -is [System.Collections.IDictionary])) {
  $ExistingFs['options']
} else { @{} }
$ExistingModels = if ($ExistingFs.ContainsKey('models') -and ($ExistingFs['models'] -is [System.Collections.IDictionary])) {
  $ExistingFs['models']
} else { @{} }

$ExistingOpts['baseURL'] = "$FlashOrigin/v1"
$ExistingOpts['apiKey'] = $FlashKey
if (-not $ExistingModels.ContainsKey($FlashModel)) {
  $ExistingModels[$FlashModel] = @{ name = $FlashModel }
}
$ExistingFs['npm'] = '@ai-sdk/openai-compatible'
$ExistingFs['name'] = 'Flash Studio'
$ExistingFs['options'] = $ExistingOpts
$ExistingFs['models'] = $ExistingModels
$Data['provider']['flash-studio'] = $ExistingFs

$JsonOut = ($Data | ConvertTo-Json -Depth 20) + "\`n"
Write-Utf8File -Path $ConfigFile -Content $JsonOut
Write-Host "✓ 已写入 OpenCode 配置: $ConfigFile"
`.trim();
  } else if (client === 'codex') {
    body = `
$ConfigDir = if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) { $env:CODEX_HOME } else { Join-Path $HomeDir '.codex' }
$ConfigFile = Join-Path $ConfigDir 'config.toml'
$EnvFile = Join-Path $ConfigDir 'flash-studio.ps1'
$Raw = Backup-ConfigFile -Path $ConfigFile

$StartTag = '# >>> flash-studio >>>'
$EndTag = '# <<< flash-studio <<<'
$BlockPattern = '(?s)' + [regex]::Escape($StartTag) + '.*?' + [regex]::Escape($EndTag) + '\\r?\\n?'
$Stripped = [regex]::Replace($Raw, $BlockPattern, '').TrimEnd()

$FirstTable = [regex]::Match($Stripped, '(?m)^\\s*\\[')
$RawPreamble = if ($FirstTable.Success) { $Stripped.Substring(0, $FirstTable.Index) } else { $Stripped }
$Sections = if ($FirstTable.Success) { $Stripped.Substring($FirstTable.Index).Trim() } else { '' }

$KeptPreamble = New-Object System.Collections.Generic.List[string]
foreach ($line in ($RawPreamble -split '\\r?\\n')) {
  if ($line -notmatch '^\\s*(model_provider|model)\\s*=') {
    $KeptPreamble.Add($line)
  }
}
while ($KeptPreamble.Count -gt 0 -and [string]::IsNullOrWhiteSpace($KeptPreamble[0])) { $KeptPreamble.RemoveAt(0) }
while ($KeptPreamble.Count -gt 0 -and [string]::IsNullOrWhiteSpace($KeptPreamble[$KeptPreamble.Count - 1])) { $KeptPreamble.RemoveAt($KeptPreamble.Count - 1) }

$TopLines = @(
  'model_provider = "flash_studio"',
  ('model = ' + (ConvertTo-JsonStringLiteral $FlashModel))
) + $KeptPreamble.ToArray()

$Block = @(
  $StartTag,
  '[model_providers.flash_studio]',
  'name = "Flash Studio"',
  ('base_url = ' + (ConvertTo-JsonStringLiteral "$FlashOrigin/v1")),
  'env_key = "FLASH_STUDIO_API_KEY"',
  'wire_api = "responses"',
  $EndTag
) -join "\`n"

$Parts = @($TopLines -join "\`n")
if (-not [string]::IsNullOrWhiteSpace($Sections)) { $Parts += $Sections }
$Parts += $Block

Write-Utf8File -Path $ConfigFile -Content (($Parts -join "\`n\`n") + "\`n")
$EnvScript = '# Flash Studio Codex 环境变量' + "\`n" + '$env:FLASH_STUDIO_API_KEY = ' + (Escape-PsSingleQuoted $FlashKey) + "\`n"
Write-Utf8File -Path $EnvFile -Content $EnvScript
$env:FLASH_STUDIO_API_KEY = $FlashKey
Write-Host "✓ 已写入 Codex 配置: $ConfigFile"
Write-Host "✓ 已保存 PowerShell 环境变量脚本: $EnvFile (运行: . '$EnvFile'; codex)"
`.trim();
  } else if (client === 'gemini-cli') {
    body = `
$ConfigDir = Join-Path $HomeDir '.gemini'
$DotenvFile = Join-Path $ConfigDir '.env'
$EnvFile = Join-Path $ConfigDir 'flash-studio.ps1'
$Raw = Backup-ConfigFile -Path $DotenvFile

$StartTag = '# >>> flash-studio >>>'
$EndTag = '# <<< flash-studio <<<'
$BlockPattern = '(?s)' + [regex]::Escape($StartTag) + '.*?' + [regex]::Escape($EndTag) + '\\r?\\n?'
$WithoutBlock = [regex]::Replace($Raw, $BlockPattern, '')
$KeptLines = @()
foreach ($line in ($WithoutBlock -split '\\r?\\n')) {
  if ($line -notmatch '^\\s*(?:export\\s+)?(GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|GEMINI_BASE_URL|GEMINI_MODEL)\\s*=') {
    $KeptLines += $line
  }
}
$Stripped = ($KeptLines -join "\`n").TrimEnd()
$Block = @(
  $StartTag,
  '# Gemini CLI / @google/genai 自动在 GOOGLE_GEMINI_BASE_URL 后追加 /v1beta/...',
  ('GEMINI_API_KEY=' + (ConvertTo-JsonStringLiteral $FlashKey)),
  ('GOOGLE_GEMINI_BASE_URL=' + (ConvertTo-JsonStringLiteral $FlashOrigin)),
  ('GEMINI_BASE_URL=' + (ConvertTo-JsonStringLiteral $FlashOrigin)),
  ('GEMINI_MODEL=' + (ConvertTo-JsonStringLiteral $FlashModel)),
  $EndTag
) -join "\`n"

$NextDotenv = if ([string]::IsNullOrWhiteSpace($Stripped)) { $Block + "\`n" } else { $Stripped + "\`n\`n" + $Block + "\`n" }
Write-Utf8File -Path $DotenvFile -Content $NextDotenv

$EnvScript = @(
  '# Flash Studio Gemini CLI 环境变量',
  ('$env:GEMINI_API_KEY = ' + (Escape-PsSingleQuoted $FlashKey)),
  ('$env:GOOGLE_GEMINI_BASE_URL = ' + (Escape-PsSingleQuoted $FlashOrigin)),
  ('$env:GEMINI_BASE_URL = ' + (Escape-PsSingleQuoted $FlashOrigin)),
  ('$env:GEMINI_MODEL = ' + (Escape-PsSingleQuoted $FlashModel))
) -join "\`n"
Write-Utf8File -Path $EnvFile -Content ($EnvScript + "\`n")
Write-Host "✓ 已写入 Gemini CLI 配置: $DotenvFile"
Write-Host "✓ 已保存 PowerShell 环境变量脚本: $EnvFile"
`.trim();
  } else if (client === 'aider') {
    body = `
$ConfigFile = Join-Path $HomeDir '.aider.conf.yml'
$Raw = Backup-ConfigFile -Path $ConfigFile

$StartTag = '# >>> flash-studio >>>'
$EndTag = '# <<< flash-studio <<<'
$BlockPattern = '(?s)' + [regex]::Escape($StartTag) + '.*?' + [regex]::Escape($EndTag) + '\\r?\\n?'
$Stripped = [regex]::Replace($Raw, $BlockPattern, '').TrimEnd()

$Block = @(
  $StartTag,
  ('openai-api-base: ' + (ConvertTo-JsonStringLiteral "$FlashOrigin/v1")),
  ('openai-api-key: ' + (ConvertTo-JsonStringLiteral $FlashKey)),
  ('model: ' + (ConvertTo-JsonStringLiteral "openai/$FlashModel")),
  $EndTag
) -join "\`n"

$NextContent = if ([string]::IsNullOrWhiteSpace($Stripped)) { $Block + "\`n" } else { $Stripped + "\`n\`n" + $Block + "\`n" }
Write-Utf8File -Path $ConfigFile -Content $NextContent
Write-Host "✓ 已外科合并写入 Aider 配置（保留原有注释）: $ConfigFile"
`.trim();
  } else {
    // goose
    body = `
$ConfigDir = Join-Path $XdgConfigHome 'goose'
$ConfigFile = Join-Path $ConfigDir 'config.yaml'
$EnvFile = Join-Path $ConfigDir 'flash-studio.ps1'
$Raw = Backup-ConfigFile -Path $ConfigFile

$StartTag = '# >>> flash-studio >>>'
$EndTag = '# <<< flash-studio <<<'
$BlockPattern = '(?s)' + [regex]::Escape($StartTag) + '.*?' + [regex]::Escape($EndTag) + '\\r?\\n?'
$Stripped = [regex]::Replace($Raw, $BlockPattern, '').TrimEnd()

$Block = @(
  $StartTag,
  'GOOSE_PROVIDER: "openai"',
  ('OPENAI_HOST: ' + (ConvertTo-JsonStringLiteral $FlashOrigin)),
  'OPENAI_BASE_PATH: "v1/chat/completions"',
  ('GOOSE_MODEL: ' + (ConvertTo-JsonStringLiteral $FlashModel)),
  $EndTag
) -join "\`n"

$NextContent = if ([string]::IsNullOrWhiteSpace($Stripped)) { $Block + "\`n" } else { $Stripped + "\`n\`n" + $Block + "\`n" }
Write-Utf8File -Path $ConfigFile -Content $NextContent
$EnvScript = '# Flash Studio Goose 环境变量' + "\`n" + '$env:OPENAI_API_KEY = ' + (Escape-PsSingleQuoted $FlashKey) + "\`n"
Write-Utf8File -Path $EnvFile -Content $EnvScript
$env:OPENAI_API_KEY = $FlashKey
Write-Host "✓ 已外科合并写入 Goose 配置（保留原有注释）: $ConfigFile"
Write-Host "✓ 运行: . '$EnvFile'; goose session"
`.trim();
  }

  const footer = `
try {
  $null = Invoke-RestMethod -Uri "$FlashOrigin/v1/models" -Headers @{ Authorization = "Bearer $FlashKey" } -TimeoutSec 10
  Write-Host "✓ Flash Studio 网关连通性验证通过 ($FlashOrigin)"
} catch {
  Write-Warning "⚠ 配置文件已写入，但调用 $FlashOrigin/v1/models 未通过，请检查 Key 是否启用或网关地址是否可达。"
}
`;

  return `${header}\n${body}\n${footer}`;
}

export function buildWindowsPowerShellRollbackScript(
  client: SetupClientId,
): string {
  const clientLit = psSingleQuote(client);
  return `# Flash Studio Windows PowerShell 一键回滚脚本 (${client})
# 自动恢复最近一次 .bak 备份；若无备份则仅清理 Flash Studio 注入项，保留原有配置。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$Client = ${clientLit}
$HomeDir = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
$XdgConfigHome = if (-not [string]::IsNullOrWhiteSpace($env:XDG_CONFIG_HOME)) { $env:XDG_CONFIG_HOME } else { Join-Path $HomeDir '.config' }
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

switch ($Client) {
  'claude-code' { $Target = Join-Path (Join-Path $HomeDir '.claude') 'settings.json' }
  'opencode'    { $Target = Join-Path (Join-Path $XdgConfigHome 'opencode') 'opencode.json' }
  'codex'       { $Target = Join-Path (if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) { $env:CODEX_HOME } else { Join-Path $HomeDir '.codex' }) 'config.toml' }
  'gemini-cli'  { $Target = Join-Path (Join-Path $HomeDir '.gemini') '.env' }
  'aider'       { $Target = Join-Path $HomeDir '.aider.conf.yml' }
  'goose'       { $Target = Join-Path (Join-Path $XdgConfigHome 'goose') 'config.yaml' }
  default       { throw "Unsupported client: $Client" }
}

$Dir = Split-Path -Parent $Target
$Base = Split-Path -Leaf $Target

if (-not (Test-Path -LiteralPath $Dir)) {
  Write-Host "• 未发现配置目录，无需回滚: $Dir"
  exit 0
}

function Remove-FlashEnvScript {
  if ($Client -in @('codex', 'gemini-cli', 'goose')) {
    $EnvFile = Join-Path $Dir 'flash-studio.ps1'
    if (Test-Path -LiteralPath $EnvFile) {
      Remove-Item -LiteralPath $EnvFile -Force
      Write-Host "✓ 已删除明文密钥脚本: $EnvFile"
    }
  }
}

$Prefix = "$Base.bak."
$Backups = Get-ChildItem -LiteralPath $Dir -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name.StartsWith($Prefix) } |
  Sort-Object {
    $suffix = $_.Name.Substring($Prefix.Length)
    $parsed = 0L
    if ([long]::TryParse($suffix, [ref]$parsed)) { $parsed } else { 0L }
  } -Descending

if ($Backups -and $Backups.Count -gt 0) {
  $Latest = $Backups[0].FullName
  Copy-Item -LiteralPath $Latest -Destination $Target -Force
  Remove-FlashEnvScript
  Write-Host "✓ 已从最近备份还原 $Client 配置: $Latest -> $Target"
  exit 0
}

if (-not (Test-Path -LiteralPath $Target)) {
  Remove-FlashEnvScript
  Write-Host "• 未找到配置文件或备份，无需回滚。"
  exit 0
}

$Raw = [System.IO.File]::ReadAllText($Target, [System.Text.Encoding]::UTF8)

function ConvertTo-DeepHashtable {
  param($InputObject)
  if ($null -eq $InputObject) { return $null }
  if ($InputObject -is [System.Collections.IDictionary]) {
    $ht = @{}
    foreach ($k in $InputObject.Keys) { $ht[$k] = ConvertTo-DeepHashtable $InputObject[$k] }
    return $ht
  }
  if ($InputObject -is [pscustomobject]) {
    $ht = @{}
    foreach ($prop in $InputObject.PSObject.Properties) {
      $ht[$prop.Name] = ConvertTo-DeepHashtable $prop.Value
    }
    return $ht
  }
  if ($InputObject -is [System.Collections.IEnumerable] -and -not ($InputObject -is [string])) {
    $arr = @()
    foreach ($item in $InputObject) { $arr += ,(ConvertTo-DeepHashtable $item) }
    return ,$arr
  }
  return $InputObject
}

if ($Client -eq 'claude-code') {
  $Data = if ([string]::IsNullOrWhiteSpace($Raw)) { @{} } else { ConvertTo-DeepHashtable ($Raw | ConvertFrom-Json) }
  if ($Data -is [System.Collections.IDictionary] -and $Data.ContainsKey('env') -and ($Data['env'] -is [System.Collections.IDictionary])) {
    $null = $Data['env'].Remove('ANTHROPIC_BASE_URL')
    $null = $Data['env'].Remove('ANTHROPIC_AUTH_TOKEN')
    $null = $Data['env'].Remove('ANTHROPIC_MODEL')
  }
  [System.IO.File]::WriteAllText($Target, (($Data | ConvertTo-Json -Depth 20) + "\`n"), $Utf8NoBom)
} elseif ($Client -eq 'opencode') {
  $Data = if ([string]::IsNullOrWhiteSpace($Raw)) { @{} } else { ConvertTo-DeepHashtable ($Raw | ConvertFrom-Json) }
  if ($Data -is [System.Collections.IDictionary] -and $Data.ContainsKey('provider') -and ($Data['provider'] -is [System.Collections.IDictionary])) {
    $null = $Data['provider'].Remove('flash-studio')
  }
  [System.IO.File]::WriteAllText($Target, (($Data | ConvertTo-Json -Depth 20) + "\`n"), $Utf8NoBom)
} elseif ($Client -eq 'codex') {
  $StartTag = '# >>> flash-studio >>>'
  $EndTag = '# <<< flash-studio <<<'
  $BlockPattern = '(?s)' + [regex]::Escape($StartTag) + '.*?' + [regex]::Escape($EndTag) + '\\r?\\n?'
  $Stripped = [regex]::Replace($Raw, $BlockPattern, '').TrimEnd()
  $Stripped = [regex]::Replace($Stripped, '(?ms)^\\s*\\[model_providers\\.flash_studio\\]\\s*(?:\\r?\\n(?!\\s*\\[)[^\\r\\n]*)*\\r?\\n?', '').TrimEnd()
  $FirstTable = [regex]::Match($Stripped, '(?m)^\\s*\\[')
  $RawPreamble = if ($FirstTable.Success) { $Stripped.Substring(0, $FirstTable.Index) } else { $Stripped }
  $Sections = if ($FirstTable.Success) { $Stripped.Substring($FirstTable.Index).Trim() } else { '' }
  $PreambleLines = $RawPreamble -split '\\r?\\n'
  $HadFlashProvider = $false
  foreach ($line in $PreambleLines) {
    if ($line -match '^\\s*model_provider\\s*=\\s*["'']flash_studio["'']\\s*(?:#.*)?$') {
      $HadFlashProvider = $true
      break
    }
  }
  $KeptPreamble = New-Object System.Collections.Generic.List[string]
  foreach ($line in $PreambleLines) {
    if ($line -match '^\\s*model_provider\\s*=\\s*["'']flash_studio["'']\\s*(?:#.*)?$') {
      continue
    }
    if ($HadFlashProvider -and ($line -match '^\\s*model\\s*=')) {
      continue
    }
    $KeptPreamble.Add($line)
  }
  while ($KeptPreamble.Count -gt 0 -and [string]::IsNullOrWhiteSpace($KeptPreamble[0])) { $KeptPreamble.RemoveAt(0) }
  while ($KeptPreamble.Count -gt 0 -and [string]::IsNullOrWhiteSpace($KeptPreamble[$KeptPreamble.Count - 1])) { $KeptPreamble.RemoveAt($KeptPreamble.Count - 1) }
  $Parts = @()
  if ($KeptPreamble.Count -gt 0) { $Parts += ($KeptPreamble.ToArray() -join "\`n") }
  if (-not [string]::IsNullOrWhiteSpace($Sections)) { $Parts += $Sections }
  $FinalContent = if ($Parts.Count -eq 0) { '' } else { ($Parts -join "\`n\`n") + "\`n" }
  [System.IO.File]::WriteAllText($Target, $FinalContent, $Utf8NoBom)
} else {
  $StartTag = '# >>> flash-studio >>>'
  $EndTag = '# <<< flash-studio <<<'
  $BlockPattern = '(?s)' + [regex]::Escape($StartTag) + '.*?' + [regex]::Escape($EndTag) + '\\r?\\n?'
  $Cleaned = [regex]::Replace($Raw, $BlockPattern, '').TrimEnd()
  $FinalContent = if ([string]::IsNullOrWhiteSpace($Cleaned)) { '' } else { $Cleaned + "\`n" }
  [System.IO.File]::WriteAllText($Target, $FinalContent, $Utf8NoBom)
}

Remove-FlashEnvScript
Write-Host "✓ 未检测到 .bak 备份，已原地移除 Flash Studio 注入项: $Target"
`;
}
