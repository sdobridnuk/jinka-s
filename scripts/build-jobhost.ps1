param([switch]$TestBuild)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'Locally available x64 .NET Framework compiler required' }
$out = Join-Path $repo 'runtime\bin'
if ($TestBuild) { $out = Join-Path $out 'test' }
New-Item -ItemType Directory -Path $out -Force | Out-Null
$arguments = @('/nologo', '/optimize+', '/platform:x64', '/target:exe', '/reference:System.Web.Extensions.dll', ('/out:' + (Join-Path $out 'JinkaJobHost.exe')))
if ($TestBuild) { $arguments += '/define:JOBHOST_TESTING' }
& $compiler @arguments (Join-Path $repo 'native\JinkaJobHost.cs')
if ($LASTEXITCODE -ne 0) { throw 'JobHost compilation failed' }
& (Join-Path $out 'JinkaJobHost.exe') probe
if ($LASTEXITCODE -ne 0) { throw 'JobHost probe failed' }

function Get-JobHostHash([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $hash = [System.Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $hash.Dispose() }
  } finally { $stream.Dispose() }
}

$receipt = @{
  ProtocolVersion = 1
  Architecture = 'x64'
  TestBuild = [bool]$TestBuild
  SourceSHA256 = Get-JobHostHash (Join-Path $repo 'native\JinkaJobHost.cs')
  ExecutableSHA256 = Get-JobHostHash (Join-Path $out 'JinkaJobHost.exe')
  CompilerSHA256 = Get-JobHostHash $compiler
}
$receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out 'JinkaJobHost.exe.build.json') -Encoding UTF8
