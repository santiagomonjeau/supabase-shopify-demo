<#
.SYNOPSIS
  The scheduled morning sync. Runs a FULL sync and logs the result.

.DESCRIPTION
  Registered as the Windows scheduled task "acentecom-daily-sync" — see
  bin/install-daily-sync.ps1. Nothing else should call this; to sync by hand,
  run `node bin/sync.js` and read the output.

  Full rather than incremental on purpose: this is the run the morning report
  is built on, and an incremental run only sees what Shopify says has changed,
  so it cannot repair a gap it never hears about. It is also the only run that
  soft-deletes records Shopify has dropped.

  Two things this has to solve that an interactive shell does not:

  1. A scheduled task gets a bare, non-interactive environment. The version
     manager shim (fnm) may not be on PATH, so we resolve a real Node 22 binary
     ourselves and hand it over in NODE22, which src/node22.js honours first.
  2. Nobody is watching. Every run appends to logs/daily-sync.log with a
     timestamp and the exit code, so a failure three weeks ago is still
     recoverable.

.NOTES
  Exit codes are the sync's own, passed straight through:
    0  clean
    2  finished, but some records could not be cleaned and were skipped
    1  failed — the database still holds the previous sync's data
#>

[CmdletBinding()]
param(
    # Escape hatch for testing the wrapper without touching the database.
    [switch] $DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# The sync's output contains em-dashes. A scheduled task inherits the system
# ANSI codepage rather than a console's, which turns them into mojibake on the
# way into the log ("ÔÇö"). Decode the child's stdout as what it actually is.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = Split-Path -Parent $PSScriptRoot
$LogDir   = Join-Path $RepoRoot 'logs'
$LogFile  = Join-Path $LogDir 'daily-sync.log'
$MaxLogLines = 5000

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }

function Write-Log {
    param([string] $Message)
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $LogFile -Value $line -Encoding utf8
    Write-Output $line
}

<#
  Find a Node 22+ binary, most explicit first. Mirrors src/node22.js, except it
  must end at a concrete path: the task's environment cannot be trusted to
  resolve a shim.
#>
function Resolve-Node22 {
    if ($env:NODE22 -and (Test-Path $env:NODE22)) { return $env:NODE22 }

    $fnm = Get-Command fnm -ErrorAction SilentlyContinue
    if ($fnm) {
        try {
            $resolved = & $fnm.Source exec --using=22 -- node -e "process.stdout.write(process.execPath)"
            if ($LASTEXITCODE -eq 0 -and $resolved -and (Test-Path $resolved)) { return $resolved }
        } catch {
            # fnm present but could not supply 22 — fall through to the directory scan.
        }
    }

    # fnm's on-disk layout, in case its shim is missing from this environment.
    $fnmVersions = Join-Path $env:APPDATA 'fnm\node-versions'
    if (Test-Path $fnmVersions) {
        $newest = Get-ChildItem $fnmVersions -Directory |
            Where-Object { $_.Name -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22 } |
            Sort-Object { [version]($_.Name.TrimStart('v')) } -Descending |
            Select-Object -First 1
        if ($newest) {
            $candidate = Join-Path $newest.FullName 'installation\node.exe'
            if (Test-Path $candidate) { return $candidate }
        }
    }

    # Last resort: whatever `node` means here, but only if it is new enough.
    $onPath = Get-Command node -ErrorAction SilentlyContinue
    if ($onPath) {
        $version = & $onPath.Source --version
        if ($version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22) { return $onPath.Source }
    }

    return $null
}

Write-Log '--- daily sync starting ---'

$node = Resolve-Node22
if (-not $node) {
    Write-Log 'FAILED: no Node 22+ runtime found. Nothing was synced; the database still holds the previous data.'
    Write-Log 'Fix: install Node 22 (see .node-version) or set the NODE22 environment variable to a Node 22+ binary.'
    exit 1
}
Write-Log "node: $node"

# Handed to the child so src/require-node-22.js never needs to search again.
$env:NODE22 = $node

$syncArgs = @((Join-Path $RepoRoot 'bin\sync.js'))
if ($DryRun) { $syncArgs += '--dry-run' }

# --allow-mass-delete is deliberately absent and must stay that way. If a full
# sync comes back nearly empty the sync refuses to soft-delete and exits 1 --
# that is the guard working. Unattended is exactly when a wrong call is worst,
# so it stops and waits for a person.

Push-Location $RepoRoot
try {
    $output = & $node @syncArgs 2>&1
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}

foreach ($line in $output) { Write-Log "  $line" }

switch ($code) {
    0       { Write-Log 'OK: sync complete.' }
    2       { Write-Log 'PARTIAL (exit 2): some records could not be cleaned and were skipped. They are NOT in the database, so reports are missing them.' }
    default { Write-Log "FAILED (exit $code): the database still holds the previous sync's data, which is now stale." }
}

# Keep the log readable by hand rather than letting it grow without bound.
$lines = @(Get-Content $LogFile)
if ($lines.Count -gt $MaxLogLines) {
    $lines | Select-Object -Last $MaxLogLines | Set-Content -Path $LogFile -Encoding utf8
}

exit $code
