# Sculta Live: a tiny local server for the live 3D viewer.
#
#   pwsh -NoProfile -ExecutionPolicy Bypass -File serve.ps1 [-Port 8765] [-Models <folder>]
#
# Serves the viewer from .\web and every .glb under the models folder (default .\models).
# GET /api/steps lists the .glb files (oldest first) so the viewer can follow the newest one.
# A .txt file next to a .glb (same name) is shown in the viewer as that step's log.
# Listens on localhost only.
param(
  [int]$Port = 8765,
  [string]$Models = (Join-Path $PSScriptRoot "models")
)
$ErrorActionPreference = "Stop"

New-Item -ItemType Directory -Force -Path $Models | Out-Null
$Models = (Resolve-Path $Models).Path.TrimEnd('\')
$Web = (Resolve-Path (Join-Path $PSScriptRoot "web")).Path.TrimEnd('\')

$Mime = @{
  ".html" = "text/html; charset=utf-8"; ".js" = "text/javascript; charset=utf-8"
  ".css" = "text/css; charset=utf-8"; ".json" = "application/json; charset=utf-8"
  ".glb" = "model/gltf-binary"; ".png" = "image/png"; ".svg" = "image/svg+xml"
  ".txt" = "text/plain; charset=utf-8"
}

function Send-Bytes($Ctx, [int]$Status, [byte[]]$Body, [string]$Type) {
  $res = $Ctx.Response
  $res.StatusCode = $Status
  $res.ContentType = $Type
  $res.Headers["Cache-Control"] = "no-store"
  $res.ContentLength64 = $Body.Length
  if ($Ctx.Request.HttpMethod -ne "HEAD") { $res.OutputStream.Write($Body, 0, $Body.Length) }
  $res.OutputStream.Close()
}

function Send-Text($Ctx, [int]$Status, [string]$Text, [string]$Type = "text/plain; charset=utf-8") {
  Send-Bytes $Ctx $Status ([Text.Encoding]::UTF8.GetBytes($Text)) $Type
}

# Resolve a request path inside $Base; $null if it would escape it.
function Resolve-Inside([string]$Base, [string]$Rel) {
  $full = [IO.Path]::GetFullPath((Join-Path $Base $Rel))
  if ($full.StartsWith($Base + '\', [StringComparison]::OrdinalIgnoreCase)) { return $full }
  return $null
}

# Read a file even while another process still has it open for writing.
function Read-Shared([string]$Path) {
  $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try {
    $ms = [IO.MemoryStream]::new()
    $fs.CopyTo($ms)
    return , $ms.ToArray()
  } finally { $fs.Dispose() }
}

function Get-Steps {
  Get-ChildItem -LiteralPath $Models -Recurse -File -Filter *.glb |
    Sort-Object LastWriteTimeUtc |
    ForEach-Object {
      $rel = [IO.Path]::GetRelativePath($Models, $_.FullName) -replace '\\', '/'
      $txt = [IO.Path]::ChangeExtension($_.FullName, ".txt")
      $log = $null
      if (Test-Path -LiteralPath $txt) {
        try { $log = [Text.Encoding]::UTF8.GetString((Read-Shared $txt)) } catch { }
      }
      $group = ""
      if ($rel.Contains('/')) { $group = $rel.Substring(0, $rel.LastIndexOf('/')) }
      [ordered]@{
        path  = $rel
        name  = $_.BaseName
        group = $group
        mtime = [DateTimeOffset]::new($_.LastWriteTimeUtc).ToUnixTimeMilliseconds()
        size  = $_.Length
        log   = $log
      }
    }
}

$listener = [Net.HttpListener]::new()
$listener.Prefixes.Add("http://localhost:$Port/")
try { $listener.Start() }
catch { Write-Error "sculta-live: could not listen on port $Port ($($_.Exception.Message)). Is it already running?"; exit 1 }

Write-Host "sculta-live: viewer at http://localhost:$Port/"
Write-Host "sculta-live: watching $Models"

try {
  while ($listener.IsListening) {
    $pending = $listener.GetContextAsync()
    while (-not $pending.Wait(250)) { }   # short waits keep Ctrl+C responsive
    $ctx = $pending.Result
    try {
      $path = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath)
      if ($ctx.Request.HttpMethod -notin @("GET", "HEAD")) {
        Send-Text $ctx 405 "Method not allowed"
        continue
      }
      if ($path -eq "/api/steps") {
        $payload = [ordered]@{ modelsDir = $Models; steps = @(Get-Steps) }
        Send-Text $ctx 200 (ConvertTo-Json -InputObject $payload -Depth 5 -Compress) "application/json; charset=utf-8"
        continue
      }
      if ($path.StartsWith("/models/")) {
        $file = Resolve-Inside $Models $path.Substring(8)
      } else {
        if ($path -eq "/") { $path = "/index.html" }
        $file = Resolve-Inside $Web $path.TrimStart('/')
      }
      if (-not $file -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
        Send-Text $ctx 404 "Not found"
        continue
      }
      $type = $Mime[[IO.Path]::GetExtension($file).ToLowerInvariant()]
      if (-not $type) { $type = "application/octet-stream" }
      if ($path.StartsWith("/models/")) { Write-Host "sculta-live: served $path" }
      Send-Bytes $ctx 200 (Read-Shared $file) $type
    } catch {
      try { Send-Text $ctx 500 $_.Exception.Message } catch { }
    }
  }
} finally {
  $listener.Stop()
  $listener.Close()
}
