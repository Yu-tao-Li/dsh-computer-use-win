param(
  [Parameter(Mandatory = $true)]
  [string]$PipePath,
  [Parameter(Mandatory = $true)]
  [uint32]$ExpectedPid
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Write-Result {
  param([bool]$Ok, [string]$Status, [string]$Code = '', [object]$Elevated = $null)
  $obj = [ordered]@{ ok = $Ok; status = $Status }
  if ($Code) { $obj.code = $Code }
  if ($Elevated -is [bool]) { $obj.elevated = $Elevated }
  Write-Output ($obj | ConvertTo-Json -Compress)
}

if ($PipePath -cnotmatch '^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,128}$' -or $PipePath.Contains('..')) {
  Write-Result -Ok $false -Status 'degraded' -Code 'invalid_pipe'
  exit 0
}
if ($ExpectedPid -eq 0) {
  Write-Result -Ok $false -Status 'degraded' -Code 'invalid_pid'
  exit 0
}

$serverElevated = $null
try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdminRole = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $ownerMatchesUser = ($null -ne $identity.Owner -and $null -ne $identity.User -and $identity.Owner.Value -ceq $identity.User.Value)
  } finally {
    $identity.Dispose()
  }
  $serverElevated = [bool]($isAdminRole -or (-not $ownerMatchesUser))
  if (-not $serverElevated) {
    Write-Result -Ok $true -Status 'already_standard' -Elevated $false
    exit 0
  }

  . (Join-Path $PSScriptRoot 'native-loader.ps1')
  $uiaPath = Join-Path $PSScriptRoot 'windows-uia.ps1'
  $source = [IO.File]::ReadAllText($uiaPath, [Text.Encoding]::UTF8)
  $tokens = $null
  $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
  if ($errors.Count) {
    Write-Result -Ok $false -Status 'degraded' -Code 'uia_parse_failed' -Elevated $serverElevated
    exit 0
  }
  $definition = $ast.Find({
    param($node)
    $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.VariablePath.UserPath -eq 'script:WcuCs'
  }, $true)
  $literal = if ($null -ne $definition) { $definition.Right.Expression } else { $null }
  if ($literal -isnot [Management.Automation.Language.StringConstantExpressionAst] -or [string]::IsNullOrWhiteSpace($literal.Value)) {
    Write-Result -Ok $false -Status 'degraded' -Code 'wcu_source_missing' -Elevated $serverElevated
    exit 0
  }

  # Zero runtime compilation: load ONLY the integrity-verified precompiled native helper.
  if (-not (Import-PackagedHelper -Name 'native' -Source $literal.Value -Root $PSScriptRoot)) {
    Write-Result -Ok $false -Status 'degraded' -Code 'precompiled_native_unavailable' -Elevated $serverElevated
    exit 0
  }

  $raw = [string][WindowsComputerUseNative]::EnsureCurrentUserNamedPipeAccess($PipePath, $ExpectedPid)
  if ($raw -ceq 'updated' -or $raw -ceq 'already_allowed') {
    Write-Result -Ok $true -Status $raw -Elevated $serverElevated
    exit 0
  }
  $safeCode = if ($raw -cmatch '^[a-z_]+(?::\d{1,5})?$') { $raw } else { 'unknown_error' }
  Write-Result -Ok $false -Status 'degraded' -Code $safeCode -Elevated $serverElevated
  exit 0
} catch {
  Write-Result -Ok $false -Status 'degraded' -Code 'helper_exception' -Elevated $serverElevated
  exit 0
}
