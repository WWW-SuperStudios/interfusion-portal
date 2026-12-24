# Tries the script for Windows: `powershell -ExecutionPolicy Bypass -File windows.ps1 <folder of a release> [-Sealed]`.
# Without -Sealed nothing is installed: it reads the script, runs it dry, and looks at its refusals.
param([Parameter(Mandatory = $true)][string]$Release, [switch]$Sealed)
$ErrorActionPreference = 'Stop'
$env:INTERFUSION_PORTAL_RELEASES = (Resolve-Path $Release).Path
$script = Join-Path $env:INTERFUSION_PORTAL_RELEASES 'portal.ps1'
$outside = Join-Path $env:LOCALAPPDATA 'InterfusionPortal'
function Ok([string]$what, [bool]$so) { if ($so) { Write-Host "ok    $what" } else { Write-Host "NOT   $what"; if (Test-Path "$outside\setup.log") { Get-Content "$outside\setup.log" -Tail 60 }; exit 1 } }
# As somebody runs it: in a program of its own, so that its way out ends only that.
function Run([string[]]$words) {
  $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $said = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script @words 2>&1 | ForEach-Object { "$_" }
  $script:Code = $LASTEXITCODE; $ErrorActionPreference = $before
  return ($said -join "`n")
}

# An invitation to nowhere: it reads like a real one, and nobody knows its secret.
$madeUp = 'ip1_WyJtYWRldXAiLCJtYWRldXAiLCJzcGFjZT1zZWFsZWQsYWNjZXNzPWZ1bGwtYWNjZXNzLHdob3NlPW1pbmUiLCJIb21lIiwiQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQSIsIjEyNy4wLjAuMTo5Il0'

$faults = $null
$null = [System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$faults)
$faults | ForEach-Object { Write-Host $_ }
Ok 'Windows PowerShell can read it' ($faults.Count -eq 0)

$said = Run @('--dry-run', '--other', '--hours', '23:00-08:00', '--cpus', '2', '--memory', '4', '--disk', '20', $madeUp)
Write-Host $said
Ok 'a dry run goes through' ($script:Code -eq 0)
Ok 'it shows the virtual machine' ($said -match 'multipass launch [\d.]+ --name interfusion --cpus 2 --memory 4G --disk 20G')
Ok 'it shows what an administrator would run' ($said -match 'VirtualMachinePlatform' -and $said -match 'Register-ScheduledTask')
Ok 'it wakes this computer when its hours begin' ($said -match 'WakeToRun' -and $said -match "-Daily -At '23:00'")
Ok 'what it prints can be typed' ($said -match 'powershell -ExecutionPolicy Bypass -File' -and $said -notmatch 'powershell -File')
Ok 'it says that the owner has to agree' ($said -match 'Only its owner may give a computer away')
Ok 'it broke nowhere' ($said -notmatch 'Something in this script broke')
Ok 'it changed nothing' (-not (Test-Path $outside))

# The way of the one line, where the script is no file.
$block = [scriptblock]::Create((Get-Content $script -Raw))
$line = & $block --dry-run --mine --size little $madeUp 6>&1 | ForEach-Object { "$_" }
Ok 'the one line works the same' (($line -join "`n") -match 'multipass launch' -and ($line -join "`n") -notmatch 'broke')

# What calls home while the space is being made: here nobody answers, and it says so.
$calls = Join-Path $env:TEMP "portal-calls-$PID"
$null = New-Item -ItemType Directory -Force "$calls\knock"
$archive = (Get-ChildItem $env:INTERFUSION_PORTAL_RELEASES -Filter 'interfusion-portal-*-win32-x64.tar.gz' | Select-Object -First 1).FullName
& "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $calls --strip-components 1
Set-Content "$calls\knock\steps" 'look'
$about = @{ invitation = $madeUp; id = [guid]::NewGuid().ToString(); name = 'PC'; platform = 'win32'; space = 'sealed' } | ConvertTo-Json -Compress
$about | & "$calls\node.exe" "$calls\program\main.mjs" knock "$calls\knock" $PID
Ok 'the program that calls home runs here' ($LASTEXITCODE -eq 3 -and (Get-Content "$calls\knock\said" -Raw) -match '^away')
# Windows keeps a program that has just ended for a moment.
$until = (Get-Date).AddSeconds(30)
while ((Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$calls\node.exe" }) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
Remove-Item -Recurse -Force $calls

$said = Run @('--hours', '25:00', '--mine', '--yes')
Ok 'wrong hours are refused in words' ($script:Code -eq 1 -and ($said -match 'are no hours|Here|has to leave|too little'))
Ok 'an unknown option too' ((Run @('--nope')) -match 'There is no option --nope')
Ok 'remove finds nothing to remove' ((Run @('remove', '--yes')) -match 'nothing of Portal here')
Ok 'help stands' ((Run @('help')) -match 'sealed space')
if (-not $Sealed) { Write-Host 'All of it works, up to the virtual machine.'; exit 0 }

$said = Run @('--mine', '--cpus', '2', '--memory', '4', '--disk', '20', '--yes')
Write-Host $said
if ($said -match 'has to restart once') { Write-Host 'This Windows would have to restart first, which a hosted one cannot.'; exit 0 }
Ok 'the space is made' ($script:Code -eq 0)
$multipass = Join-Path $env:ProgramFiles 'Multipass\bin\multipass.exe'
Ok 'Portal runs in it' ((& $multipass exec interfusion -- .interfusion-portal/bin/interfusion-portal status) -match 'neither a home nor a helper')
Ok 'something looks after it' ([bool](Get-ScheduledTask -TaskName 'Interfusion Portal space'))
Ok 'its engine is the one that every edition of Windows has' (("$(& $multipass get local.driver)").Trim() -eq 'hcs')
Ok 'this script is there for later' (Test-Path "$outside\portal.ps1")
Ok 'its look works' ((Run @('tick')) -notmatch 'broke')
$said = Run @('remove', '--yes')
Write-Host $said
Ok 'it is taken away' ($script:Code -eq 0 -and -not (Test-Path $outside) -and -not (Get-ScheduledTask -TaskName 'Interfusion Portal space' -ErrorAction SilentlyContinue))
Write-Host 'All of it works.'
