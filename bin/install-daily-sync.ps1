<#
.SYNOPSIS
  Register (or update) the daily Shopify -> Supabase sync as a scheduled task.

.DESCRIPTION
  Creates a Windows scheduled task that runs bin/sync-daily.ps1 every morning.
  Re-running this replaces the existing task, so it is the one place the
  schedule is defined -- change it here, not in the Task Scheduler UI, or the
  next run of this script will overwrite the change.

  Runs as the current user, in that user's session. No elevation needed, and no
  stored password: the task simply waits for you to be logged in.

.EXAMPLE
  .\bin\install-daily-sync.ps1
  .\bin\install-daily-sync.ps1 -At 07:30
  .\bin\install-daily-sync.ps1 -Uninstall
#>

[CmdletBinding()]
param(
    # Local time. The machine's timezone is what Task Scheduler uses -- confirm
    # it matches the store's REPORT_TIMEZONE, or "first thing" drifts.
    [datetime] $At = '06:00',

    [string] $TaskName = 'acentecom-daily-sync',

    [switch] $Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Script   = Join-Path $PSScriptRoot 'sync-daily.ps1'

if (-not (Test-Path $Script)) { throw "Cannot find $Script." }

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

if ($Uninstall) {
    if ($existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Output "Removed the scheduled task '$TaskName'. Nothing else was changed -- logs/ and the database are untouched."
    } else {
        Write-Output "No scheduled task named '$TaskName'. Nothing to remove."
    }
    return
}

$action = New-ScheduledTaskAction `
    -Execute 'powershell.exe' `
    -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f $Script) `
    -WorkingDirectory $RepoRoot

$trigger = New-ScheduledTaskTrigger -Daily -At $At

# StartWhenAvailable is the important one: a desktop that was off at 06:00 runs
# the sync as soon as it comes back, instead of silently skipping a day and
# leaving the morning report on stale data.
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -DontStopIfGoingOnBatteries `
    -AllowStartIfOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
    -MultipleInstances IgnoreNew

if ($existing) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }

Register-ScheduledTask `
    -TaskName $TaskName `
    -Description 'Full Shopify -> Supabase sync, so the morning report is built on same-day data. Defined by bin/install-daily-sync.ps1.' `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings | Out-Null

$info = Get-ScheduledTask -TaskName $TaskName | Get-ScheduledTaskInfo
Write-Output "Registered '$TaskName' -- daily at $($At.ToString('HH:mm')) $((Get-TimeZone).Id)."
Write-Output "Next run: $($info.NextRunTime)"
Write-Output ''
Write-Output 'Useful afterwards:'
Write-Output "  Start-ScheduledTask -TaskName $TaskName      # run it now"
Write-Output "  Get-ScheduledTaskInfo -TaskName $TaskName    # last result, next run"
Write-Output "  Get-Content logs\daily-sync.log -Tail 40     # what it did"
Write-Output "  .\bin\install-daily-sync.ps1 -Uninstall      # remove it"
