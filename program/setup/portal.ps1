# Portal: lets Claude and Codex work on this Windows computer, sent from another one of yours.
#   portal.ps1 <invitation>   add this computer to the one that made the invitation
#   portal.ps1 remove         take away everything this script made
#   portal.ps1 help           all of it
# From a file, Windows runs it only like this: powershell -ExecutionPolicy Bypass -File portal.ps1 help
# Read it before you run it: it says each thing it does, and --dry-run does none of them.
# Written for Windows PowerShell 5.1, which every Windows 10 and 11 has. Nothing runs before the last line.
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Words)

& {
  param([string[]]$Words, [string]$Self)
  Set-StrictMode -Version 3
  $ErrorActionPreference = 'Stop'
  $OutputEncoding = New-Object System.Text.UTF8Encoding $false

  $Version = '@VERSION@'
  $From = if ($env:INTERFUSION_PORTAL_RELEASES) { $env:INTERFUSION_PORTAL_RELEASES } else { '@FROM@' }
  $Sums = @{ 'linux-x64' = '@SUM_linux_x64@'; 'win32-x64' = '@SUM_win32_x64@' }

  # Canonical's own release of the program that makes the virtual machine, and its checksum.
  $MultipassVersion = '@MULTIPASS_VERSION@'
  $MultipassUrl = '@MULTIPASS_windows_URL@'
  $MultipassSum = '@MULTIPASS_windows_SUM@'
  $MultipassMb = '@MULTIPASS_windows_MB@'
  $Ubuntu = '@UBUNTU@'
  $UbuntuMb = '@UBUNTU_MB@'

  $Space = 'interfusion'
  # When its hours here are over, what works may finish. After this many seconds it is shut down
  # anyway, whatever the space says: whoever owns this computer said when it works, and nobody else.
  # Long enough for most work, and short enough that an hour set here means that.
  $Grace = 3600
  # A last resort: a space, or Multipass itself, that does not answer for so many seconds says nothing
  # about it. The second is for a change of the space, as long as Multipass itself waits for a start.
  $Answers = 60
  $Changes = 300
  $LeastMemory = 4
  $LeastDisk = 20
  $Outside = Join-Path $env:LOCALAPPDATA 'InterfusionPortal'
  $StateFile = Join-Path $Outside 'state.json'
  $Log = Join-Path $Outside 'setup.log'
  $Kept = Join-Path $Outside 'portal.ps1'
  # The program that calls home while the space is still being made, and what the two say to each other.
  $Calls = Join-Path $Outside 'calls'
  $Knock = Join-Path $Outside 'knock'
  $Inside = '.interfusion-portal/bin/interfusion-portal'
  # What looks after the space: one task each minute, and one that wakes this computer for its hours.
  $Task = 'Interfusion Portal space'
  $WakeTask = 'Interfusion Portal wake'
  $User = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  # Windows PowerShell speaks an older TLS by itself, which hardly anybody answers any more.
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $script:Step = 'look'
  $script:StepWords = ''
  $script:Knocker = $null
  $script:Asked = @{}
  $script:FromHome = ''
  $o = @{ Dry = $false; Yes = $false; Whose = ''; Size = ''; Cpus = 0; Memory = 0; Disk = 0; Hours = $null; Invitation = ''; Tailscale = $false; Until = ''; Now = $false; Verb = ''; Word = '' }

  # ---- Words -----------------------------------------------------------------------------------

  # The tasks and a person may run this at the same time, so what they share has one holder at a time.
  # With 0 to wait, work that somebody does already is left to them.
  function With-Lock([string]$name, [int]$wait, [scriptblock]$work) {
    $lock = New-Object System.Threading.Mutex $false, "Global\InterfusionPortal-$name-$($User -replace '\W', '-')"
    $held = $false
    try {
      # One that was ended while it held it leaves it to the next.
      try { $held = $lock.WaitOne($wait) } catch [System.Threading.AbandonedMutexException] { $held = $true }
      if ($held) { & $work } elseif ($wait -gt 0) { throw 'Another run of this script holds its files. Run it again.' }
    } finally {
      if ($held) { $lock.ReleaseMutex() }
      $lock.Dispose()
    }
  }
  function Write-Log([string]$text) {
    if ($o.Dry -or -not (Test-Path $Outside)) { return }
    With-Lock 'files' 10000 { Add-Content -Path $Log -Encoding UTF8 -Value "$(Get-Date -Format s) $text" }
  }
  function Say([string]$text) { Write-Host $text; Write-Log $text }
  function Note([string]$text) { Write-Host "  $text"; Write-Log $text }
  function Step([string]$name, [string]$text) {
    if ($script:Knocker) {
      Tell-Home $script:Step 'done' $script:StepWords
      if ((Heard) -eq 'refused') { Turned-Away }
    }
    $script:Step = $name
    $script:StepWords = $text
    Say ''
    Say $text
    Tell-Home $name 'works' $text
  }
  # Once this computer has called home, home hears each step too.
  function Tell-Home([string]$name, [string]$state, [string]$text, [string]$next = '') {
    if (-not $script:Knocker) { return }
    $line = (@($name, $state, $text, $next) | ForEach-Object { $_ -replace '\s+', ' ' }) -join "`t"
    [IO.File]::AppendAllText((Join-Path $Knock 'steps'), "$line`n")
  }
  function Stop-Here([string]$what, [string]$next) {
    # A dry run says where it would end, and goes on to show the rest.
    if ($o.Dry -and $script:Step -eq 'look') { Write-Host "  Here it would stop: $what Next: $next"; return }
    Write-Host ''
    Write-Host "Stopped: $what" -ForegroundColor Red
    Write-Host "Next: $next"
    Write-Log "stopped at $($script:Step): $what / $next"
    Tell-Home $script:Step 'stopped' $what $next
    if (-not $o.Dry -and (Test-Path $Log)) { Write-Host "What was done stands in $Log" }
    throw 'portal-stopped'
  }

  # Windows PowerShell takes every word a program writes to its error output for a fault. It is none.
  function Invoke-Quiet([scriptblock]$work) {
    $before = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $work 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $before }
  }
  # Says what is done, keeps what it prints in the log, and answers whether it worked.
  function Do-It([string]$text, [string]$shown, [scriptblock]$work) {
    Note $text
    if ($o.Dry) { Write-Host "    + $shown"; return $true }
    Write-Log "+ $shown"
    $global:LASTEXITCODE = 0
    try { Invoke-Quiet $work | ForEach-Object { Write-Log $_ } } catch { Write-Log "$_"; return $false }
    return ($global:LASTEXITCODE -eq 0)
  }
  function Last-Words { if (Test-Path $Log) { (Get-Content $Log -Tail 1) } else { '' } }

  function Ask([string]$question, [string]$usual) {
    if ($o.Yes -or $o.Dry) { return $usual }
    $answer = Read-Host $question
    if ([string]::IsNullOrWhiteSpace($answer)) { return $usual }
    return $answer.Trim()
  }
  function Agrees([string]$question, [string]$usual) { return (Ask $question $usual) -match '^(y|yes)$' }
  function Ask-Hidden([string]$question) {
    $secret = Read-Host $question -AsSecureString
    $at = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($at).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($at) }
  }

  # What this script remembers. Only what was written here is read.
  function Recall([string]$what) {
    if (-not (Test-Path $StateFile)) { return $null }
    $all = With-Lock 'files' 10000 { Get-Content $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json }
    if ($all.PSObject.Properties.Name -contains $what) { return $all.$what }
    return $null
  }
  # How to run this script again. Windows runs no script from a file unless that is said with it.
  function Again([string]$verb) { return "powershell -ExecutionPolicy Bypass -File `"$Kept`" $verb" }
  function Remember([hashtable]$more) {
    if ($o.Dry) { return }
    With-Lock 'files' 10000 {
      $all = @{}
      if (Test-Path $StateFile) { (Get-Content $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $all[$_.Name] = $_.Value } }
      foreach ($one in $more.Keys) { $all[$one] = $more[$one] }
      $all | ConvertTo-Json -Compress | Set-Content "$StateFile.part" -Encoding UTF8
      Move-Item "$StateFile.part" $StateFile -Force
    }
  }
  # Whose computers may work here is said by a person, not by an agent that runs this script for somebody.
  function Only-Person {
    if (-not $o.Dry -and ($env:CLAUDECODE -or $env:CODEX_THREAD_ID)) { Stop-Here 'Only the person adds this computer to another one, and an agent runs this.' 'Run the same line yourself, in a window of your own.' }
  }
  function Hours-Ok([string]$text) { return $text -match '^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$' }

  # ---- This computer ---------------------------------------------------------------------------

  $script:Here = $null
  function Look {
    $system = Get-CimInstance Win32_ComputerSystem
    $processors = @(Get-CimInstance Win32_Processor)
    $drive = Get-PSDrive -Name $env:SystemDrive.TrimEnd(':')
    $script:Here = @{
      Name = ($env:COMPUTERNAME -replace '["\\]', '')
      Cores = [int]$system.NumberOfLogicalProcessors
      Memory = [int][math]::Floor($system.TotalPhysicalMemory / 1GB + 0.5)
      Disk = [int][math]::Floor($drive.Free / 1GB)
      Build = [Environment]::OSVersion.Version.Build
      Virtual = [bool]$system.HypervisorPresent -or [bool]($processors | Where-Object { $_.VirtualizationFirmwareEnabled })
      Managed = [bool]$system.PartOfDomain
    }
  }
  function Can-Seal {
    $h = $script:Here
    if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { Stop-Here 'Multipass has no release for Windows on ARM.' 'Use a computer with an Intel or AMD processor.' }
    if ($h.Build -lt 17763) { Stop-Here "The space needs Windows 10 version 1809 or newer, and this is build $($h.Build)." 'Update Windows, then run the same line again.' }
    if (-not $h.Virtual) { Stop-Here 'This computer does not let virtual machines run. The switch for it is off in its firmware (UEFI).' 'Switch on virtualization there (Intel VT-x or AMD-V, often called SVM), then run the same line again. If a company manages it, ask there: there is no other sealed way.' }
    if ($h.Managed) { Note 'A company or school manages this computer. It may forbid what follows, and can look into it.' }
    foreach ($other in 'VirtualBox', 'VMware Workstation') {
      if (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.PSObject.Properties.Name -contains 'DisplayName' -and $_.DisplayName -like "*$other*" }) {
        Note "$other is here. It goes on working, and its machines may run slower once Windows' own virtual machines are on."
      }
    }
  }
  function Find-Multipass {
    $found = Get-Command multipass.exe -ErrorAction SilentlyContinue
    if ($found) { return $found.Source }
    $usual = Join-Path $env:ProgramFiles 'Multipass\bin\multipass.exe'
    if (Test-Path $usual) { return $usual }
    return $null
  }
  $script:Multipass = Find-Multipass
  function Run-Multipass { & $script:Multipass @args }
  # Runs in the space as its own person. Nothing after the dashes is read as an option.
  function In-Space { & $script:Multipass exec $Space -n -- @args }
  function Portal { & $script:Multipass exec $Space -n -- $Inside @args }
  # Multipass with an end: after so many seconds nobody waits for it any more, and its exit code is 124.
  # Answers with the lines it printed. No word of $words has a space in it. What Multipass reads here is
  # empty: on Windows nothing that is piped into it arrives in the space, so Give-Portal hands files over.
  function Ask-Multipass([int]$seconds, [string[]]$words) {
    $at = Join-Path $env:TEMP "interfusion-portal-$([guid]::NewGuid())"
    try {
      [IO.File]::WriteAllText("$at.in", '')
      $run = Start-Process -FilePath $script:Multipass -ArgumentList $words -NoNewWindow -PassThru -RedirectStandardInput "$at.in" -RedirectStandardOutput "$at.out" -RedirectStandardError "$at.err"
      # Windows PowerShell knows the exit code later only when it was asked for this now.
      $null = $run.Handle
      $global:LASTEXITCODE = 124
      if ($run.WaitForExit($seconds * 1000)) { $global:LASTEXITCODE = $run.ExitCode } else {
        # It may have ended by itself in this very moment.
        if (-not $run.HasExited) { $run.Kill() }
        $run.WaitForExit()
      }
      Get-Content -LiteralPath "$at.out", "$at.err" -Encoding UTF8
    } finally {
      Remove-Item -LiteralPath "$at.in", "$at.out", "$at.err" -Force -ErrorAction SilentlyContinue
    }
  }
  # How the space is, in Multipass' own word. Nothing when there is none, and Silent when Multipass does
  # not answer: then nobody knows, so it is taken for one that runs, and never for one that is gone.
  function Space-State {
    if (-not $script:Multipass) { return '' }
    $said = @(Ask-Multipass $Answers @('info', $Space, '--format', 'csv'))
    if ($global:LASTEXITCODE -eq 0 -and $said.Count -ge 2) { return ($said[1] -split ',')[1] }
    $said = @(Ask-Multipass $Answers @('list', '--format', 'csv'))
    if ($global:LASTEXITCODE -ne 0) { return 'Silent' }
    foreach ($line in $said) { if ($line -like "$Space,*") { return ($line -split ',')[1] } }
    return ''
  }
  # The same for whatever may not go on without knowing.
  function Known-State {
    $state = Space-State
    if ($state -eq 'Silent') { Stop-Here 'Multipass does not answer, so nobody knows how the space is.' 'Restart this computer, then run the same again.' }
    return $state
  }
  # Machines that somebody made in Multipass beside the space.
  function Own-Machines {
    $said = @(Ask-Multipass $Answers @('list', '--format', 'csv'))
    if ($global:LASTEXITCODE -ne 0) { return }
    foreach ($line in ($said | Select-Object -Skip 1)) {
      $called = ($line -split ',')[0]
      if ($called -and $called -ne $Space) { $called }
    }
  }

  # ---- The space -------------------------------------------------------------------------------

  # Most is three quarters of the processors and the memory, and half of the free disk. Half is two
  # of three parts of that, little one. The app shows a space by the same three.
  function Size-Of([string]$name) {
    $h = $script:Here
    $most = @([math]::Floor($h.Cores * 3 / 4), [math]::Min([math]::Floor($h.Memory * 3 / 4), $h.Memory - 3), [math]::Min(200, [math]::Floor($h.Disk / 2)))
    switch ($name) {
      'little' { $s = $most | ForEach-Object { [math]::Floor((2 * $_ + 3) / 6) } }
      'half' { $s = $most | ForEach-Object { [math]::Floor((4 * $_ + 3) / 6) } }
      'most' { $s = $most }
      default { Stop-Here "--size is little, half or most, not $name." 'Run it again with one of these.' }
    }
    return @{ Cpus = [int][math]::Max(1, $s[0]); Memory = [int][math]::Max($LeastMemory, $s[1]); Disk = [int][math]::Max($LeastDisk, $s[2]) }
  }
  function Check-Size([int]$had) {
    $h = $script:Here
    if ($o.Cpus -lt 1 -or $o.Cpus -gt $h.Cores) { Stop-Here "This computer has $($h.Cores) processors, not $($o.Cpus)." 'Say how many with --cpus.' }
    if ($o.Memory -lt $LeastMemory) { Stop-Here "The space needs $LeastMemory GB of memory at least." 'Give it more with --memory.' }
    if ($h.Memory - $o.Memory -lt 3) { Stop-Here "This computer has $($h.Memory) GB of memory, which is too little for a space of $($o.Memory) GB beside its own programs." 'Use a computer with 8 GB or more, or ask for less with --memory.' }
    if ($o.Disk -lt $LeastDisk) { Stop-Here "The space needs $LeastDisk GB of disk at least." 'Give it more with --disk.' }
    if ($h.Disk + $had - $o.Disk -lt 10) { Stop-Here "$($h.Disk) GB of disk are free, and a space of $($o.Disk) GB has to leave 10 GB." 'Free some disk, or ask for less with --disk.' }
  }

  $CloudInit = @'
@CLOUD_INIT@
'@

  function Sum-Of([string]$file) { return (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() }
  function Download([string]$text, [string]$url, [string]$to, [string]$sum) {
    if (-not $o.Dry -and (Test-Path $to) -and (Sum-Of $to) -eq $sum) { Note "${text}: not needed, it is here."; return }
    $ok = Do-It $text "download $url and check that its SHA-256 is $sum" {
      if (Test-Path -LiteralPath $url) { Copy-Item -LiteralPath $url "$to.part" -Force } else {
        # Its own bar makes a download many times slower.
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile "$to.part"
      }
    }
    if (-not $ok) { Stop-Here "$text did not work." 'Look whether this computer has internet, then run the same line again.' }
    if ($o.Dry) { return }
    if ((Sum-Of "$to.part") -ne $sum) {
      Remove-Item "$to.part" -Force
      Stop-Here "What came from $url is not what this script expects, so it was thrown away." 'Run the same line again. If it stays so, do not go on, and tell us: github.com/WWW-SuperStudios/interfusion-portal/issues'
    }
    Move-Item "$to.part" $to -Force
  }

  # Runs these lines as administrator, and answers with their exit code; -1 when Windows did not allow
  # it. They are written out for whoever wants to read them, but any program of this account can write
  # there while Windows asks: so what is started carries their checksum in its own words, reads them
  # once, and runs what it checked.
  function Quoted([string]$text) { return "'" + ($text -replace "'", "''") + "'" }
  function Run-Elevated([string]$name, [string[]]$lines) {
    $file = Join-Path $Outside $name
    $bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join "`r`n"))
    [IO.File]::WriteAllBytes($file, $bytes)
    $sum = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes))
    $start = @(
      # Nor does it load anything from a folder that this account chose.
      "`$env:PSModulePath = [Environment]::SystemDirectory + '\WindowsPowerShell\v1.0\Modules'",
      "`$b = [IO.File]::ReadAllBytes($(Quoted $file))",
      "if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash(`$b)) -ne '$sum') { exit 2 }",
      "& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString(`$b)))"
    ) -join '; '
    $packed = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($start))
    Note "Windows asks once whether this may change the computer. What it does then stands in $file"
    $shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    try { $done = Start-Process $shell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $packed } catch { return -1 }
    return $done.ExitCode
  }

  # Multipass 1.17 and newer runs on Windows' own Host Compute System (its driver is called `hcs`), and so
  # the same way on Home, Pro and Enterprise. All it needs is the feature Virtual Machine Platform, and not
  # Hyper-V or VirtualBox, which it calls deprecated. Said by Canonical, for 1.17.0 and not changed by 1.17.2:
  #   canonical.com/multipass/docs/stable/reference/release-notes/1.17.0
  #   canonical.com/multipass/docs/stable/how-to-guides/install-multipass
  #   canonical.com/multipass/docs/stable/explanation/driver
  # Win32_OptionalFeature says it to every account; 1 is on.
  function Platform-On {
    $feature = Get-CimInstance Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform'"
    return [bool]($feature -and $feature.InstallState -eq 1)
  }
  # When its hours begin: those that were set here, or else those that home asked for with its line.
  # Nothing for a computer that always works. It goes into what an administrator runs, so only a time does.
  function Wake-At {
    $hours = $o.Hours
    if (-not $hours) { $hours = [string]$script:Asked['hours'] }
    if (-not $hours) { $hours = [string](Recall 'asked_hours') }
    if ($hours -and (Hours-Ok $hours)) { return $hours.Substring(0, 5) }
    return ''
  }
  # What the tasks were made for, so that they are made again only when that changes.
  function Task-Word([string]$wake) { if ($wake) { return $wake } else { return 'always' } }
  function Say-Wake([string]$wake) {
    if ($wake) { Note "When this computer sleeps, Windows wakes it at $wake. For that it has to be plugged in, and a laptop open: with its lid closed it goes on sleeping, or falls asleep again." }
  }

  # All that needs an administrator, in one piece, so that Windows asks once. How it went is its exit
  # code: it writes nothing where this account could lead it somewhere else.
  function As-Administrator([bool]$feature, [bool]$install, [bool]$timer, [string]$wake) {
    $lines = @("`$ErrorActionPreference = 'Stop'", "`$restart = `$false")
    if ($feature) {
      $lines += 'try {'
      $lines += "  `$feature = Get-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform"
      $lines += "  if (`$feature.State -ne 'Enabled') { `$restart = (Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -All -NoRestart).RestartNeeded }"
      $lines += '} catch { exit 3 }'
    }
    if ($install) {
      $msi = Join-Path $Outside 'multipass.msi'
      # A folder that only administrators can write: the installer is checked there, and run from there.
      $lines += "`$safe = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ('InterfusionPortal-' + [guid]::NewGuid())"
      $lines += "`$code = 4"
      $lines += 'try {'
      $lines += "  `$null = New-Item -ItemType Directory `$safe"
      $lines += "  `$copy = Join-Path `$safe 'multipass.msi'"
      $lines += "  Copy-Item -LiteralPath $(Quoted $msi) `$copy"
      $lines += "  `$installer = Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'"
      $lines += "  if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$copy).Hash -eq '$MultipassSum') {"
      $lines += "    `$code = (Start-Process `$installer -Wait -PassThru -ArgumentList '/i', ('`"' + `$copy + '`"'), '/qn', '/norestart').ExitCode"
      $lines += "    if (`$code -eq 3010) { `$restart = `$true; `$code = 0 } elseif (`$code -ne 0) { `$code = 5 }"
      $lines += '  }'
      $lines += '} catch { $code = 5 } finally { if (Test-Path -LiteralPath $safe) { Remove-Item -LiteralPath $safe -Recurse -Force } }'
      $lines += 'if ($code -ne 0) { exit $code }'
    }
    if ($timer) {
      $lines += 'try {'
      $lines += "  `$shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'"
      $lines += "  `$run = New-ScheduledTaskAction -Execute `$shell -Argument $(Quoted "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Kept`" tick")"
      $lines += "  `$who = New-ScheduledTaskPrincipal -UserId $(Quoted $User) -LogonType S4U -RunLevel Limited"
      $lines += "  `$each = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)"
      $lines += "  `$start = New-ScheduledTaskTrigger -AtStartup"
      $lines += "  `$how = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)"
      $lines += "  Register-ScheduledTask -TaskName '$Task' -Action `$run -Trigger @(`$each, `$start) -Principal `$who -Settings `$how -Force | Out-Null"
      # The one of each minute never wakes it, or it would never sleep.
      if ($wake) {
        $lines += "  `$begin = New-ScheduledTaskTrigger -Daily -At '$wake'"
        $lines += "  `$how = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)"
        $lines += "  Register-ScheduledTask -TaskName '$WakeTask' -Action `$run -Trigger `$begin -Principal `$who -Settings `$how -Force | Out-Null"
      } else {
        $lines += "  Get-ScheduledTask -TaskName '$WakeTask' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:`$false"
      }
      $lines += '} catch { exit 6 }'
    }
    $lines += 'if ($restart) { exit 3010 }'
    $lines += 'exit 0'
    if ($o.Dry) {
      Note 'Windows asks once whether this may change the computer. It would run, as administrator:'
      $lines | ForEach-Object { Write-Host "    + $_" }
      return 'done'
    }
    $code = Run-Elevated 'administrator.ps1' $lines
    switch ($code) {
      0 { return 'done' }
      3010 { return 'restart' }
      (-1) { return 'failed It was not allowed.' }
      2 { return "failed Another program changed what was to run ($(Join-Path $Outside 'administrator.ps1')), so nothing was done. Look for what did that." }
      3 { return 'failed Windows could not switch on Virtual Machine Platform.' }
      4 { return 'failed The installer changed after it was checked, so it was not run.' }
      5 { return 'failed The installer of Multipass did not go through.' }
      6 { return 'failed Windows did not take the tasks that look after the space.' }
      default { return "failed It ended with $code." }
    }
  }

  # When Windows started, in seconds. Its answer may differ by a second or two from time to time.
  function Started-At { return ([DateTimeOffset](Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToUnixTimeSeconds() }
  # Multipass, what it needs of Windows, and the tasks: each only when it is not so yet.
  function Ready-Windows {
    $install = -not $script:Multipass
    $feature = $true
    if (-not $install) {
      $have = ((Invoke-Quiet { Run-Multipass version } | Select-Object -First 1) -split '\s+')[1] -replace '\+.*$', ''
      $clean = $have -replace '[^\d.].*$', ''
      if (-not $clean -or [version]$clean -lt [version]'1.17') { Stop-Here "Multipass $have is here, and the space needs $MultipassVersion." 'Update Multipass from canonical.com/multipass, then run the same line again. Your own virtual machines stay.' }
      # Whoever chose one of the older two runs machines of their own with it, and it has what it needs.
      $driver = ([string](Invoke-Quiet { Run-Multipass get local.driver } | Select-Object -First 1)).Trim()
      $feature = $driver -notin 'hyperv', 'virtualbox'
      Note "Multipass $have is here already. It stays as you set it, with its driver $driver."
    }
    if ($feature -and -not $o.Dry) { $feature = -not (Platform-On) }
    $wake = Wake-At
    $timer = $o.Dry -or (Recall 'task') -ne (Task-Word $wake) -or -not (Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue)
    if ($install) { Download "Downloading Multipass $MultipassVersion from Canonical ($MultipassMb MB)" $MultipassUrl (Join-Path $Outside 'multipass.msi') $MultipassSum }
    if ($feature -or $install -or $timer) {
      Note 'A task of Windows looks after the space each minute: it starts and stops it by its hours.'
      $said = As-Administrator $feature $install $timer $wake
      if ($said -like 'failed*') { Stop-Here "Windows was not made ready. $($said.Substring(6).Trim())" 'Run the same line again, and say yes when Windows asks. When this account is no administrator, one of this computer has to type their password there: also when Multipass is installed already.' }
      if ($install) {
        Remember @{ multipass = 'ours' }
        if (-not $o.Dry) { Remove-Item (Join-Path $Outside 'multipass.msi') -Force -ErrorAction SilentlyContinue }
      }
      Remember @{ task = (Task-Word $wake) }
      if ($said -eq 'restart') {
        Remember @{ restart = (Started-At) }
        Stop-Here 'Windows has to restart once before it can run a virtual machine.' 'Restart this computer, and do not only shut it down, then run the same line again. It goes on from here.'
      }
    }
    if ($o.Dry -or -not $install) { return }
    $script:Multipass = Find-Multipass
    if (-not $script:Multipass) { Stop-Here 'Multipass was installed and cannot be found.' 'Restart this computer, then run the same line again.' }
    $tries = 0
    do {
      $null = Ask-Multipass $Answers @('list')
      if ($global:LASTEXITCODE -eq 0) { break }
      $tries += 1
      if ($tries -ge 60) { Stop-Here 'Multipass was installed and does not answer.' 'Restart this computer, then run the same line again.' }
      Start-Sleep -Seconds 1
    } while ($true)
  }

  function Start-Space {
    if ((Known-State) -eq 'Running') { return }
    if (-not (Do-It 'Starting the space' "multipass start $Space" { Run-Multipass start $Space })) { Stop-Here "The space does not start: $(Last-Words)" 'Restart this computer, then run the same line again.' }
  }
  function Make-Space {
    if (-not $o.Dry -and (Known-State)) {
      Note 'The space is here already.'
      Start-Space
    } else {
      $yaml = Join-Path $Outside 'cloud-init.yaml'
      if (-not $o.Dry) { [IO.File]::WriteAllText($yaml, ($CloudInit -replace "`r`n", "`n")) }
      $ok = Do-It "Downloading Ubuntu $Ubuntu from Canonical (about $UbuntuMb MB) and starting it with $($o.Cpus) processors, $($o.Memory) GB memory and $($o.Disk) GB disk. This takes some minutes." "multipass launch $Ubuntu --name $Space --cpus $($o.Cpus) --memory $($o.Memory)G --disk $($o.Disk)G --cloud-init $yaml --timeout 1800" {
        Run-Multipass launch $Ubuntu --name $Space --cpus $o.Cpus --memory "$($o.Memory)G" --disk "$($o.Disk)G" --cloud-init $yaml --timeout 1800
      }
      if (-not $ok) { Stop-Here "The space was not made: $(Last-Words)" 'Run the same line again. It goes on where it was. If a company manages this computer, it may forbid virtual machines: ask there.' }
    }
    if ($o.Dry) { Write-Host "    + check that nothing of this computer is shared with it: multipass info $Space"; return }
    Remember @{ made = 1 }
    $null = Invoke-Quiet { In-Space cloud-init status --wait }
    $null = Invoke-Quiet { In-Space git --version }
    if ($global:LASTEXITCODE -ne 0) { Stop-Here 'The system inside the space is not whole.' "Run: $(Again 'remove'), then the same line again." }
    $mounts = @(Invoke-Quiet { Run-Multipass info $Space }) | Where-Object { $_ -match '^Mounts:' -and $_ -notmatch '--' }
    if ($mounts) { Stop-Here 'A folder of this computer is shared with the space, so it is not sealed.' "Take it out: multipass umount $Space, then run the same line again." }
  }

  # ---- Portal itself ---------------------------------------------------------------------------

  $Unpack = 'set -e; mkdir -p "$HOME/.interfusion-portal" "$HOME/.local/bin"; chmod 700 "$HOME/.interfusion-portal"; tar -xzf /home/ubuntu/portal.tar.gz -C "$HOME/.interfusion-portal" --strip-components 1; ln -sfn "$HOME/.interfusion-portal/bin/interfusion-portal" "$HOME/.local/bin/interfusion-portal"; rm -f /home/ubuntu/portal.tar.gz; "$HOME/.interfusion-portal/bin/interfusion-portal" check'
  $Agents = 'set -e; [ -x "$HOME/.local/bin/claude" ] || curl -fsSL https://claude.ai/install.sh | bash; [ -x "$HOME/.local/bin/codex" ] || curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh'
  $Serve = 'export XDG_RUNTIME_DIR=/run/user/$(id -u); .interfusion-portal/bin/interfusion-portal service on; systemctl --user is-active interfusion-portal'

  # Quotes do not survive the way through Windows into a program, so a longer command goes as one word.
  function In-Bash([string]$text) {
    $packed = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))
    In-Space bash -c "echo $packed|base64 -d|bash"
  }
  # What Portal in the space is to read goes there as a file, which is gone afterwards on both sides.
  function Put-Given([string]$text) {
    $file = Join-Path $Outside 'given'
    try {
      [IO.File]::WriteAllText($file, $text)
      # The name of an account may hold a space, so this one word has quotes of its own.
      Ask-Multipass $Answers @('transfer', "`"$file`"", "${Space}:/home/ubuntu/given")
    } finally { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
  }
  function Reads-Given([string]$words) { "$Inside $words </home/ubuntu/given; code=`$?; rm -f /home/ubuntu/given; exit `$code" }
  # The same with an end. Answers with what Portal says.
  function Give-Portal([string]$words, [string]$text) {
    Put-Given $text
    if ($global:LASTEXITCODE -ne 0) { return }
    $packed = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Reads-Given $words)))
    # bash reads `${IFS} as a space, and the way there takes none.
    Ask-Multipass $Answers @('exec', $Space, '-n', '--', 'bash', '-c', "echo`${IFS}$packed|base64`${IFS}-d|bash")
  }
  function Install-Portal {
    $sum = $Sums['linux-x64']
    if ($sum -like '@*') { Stop-Here 'This script was not made by a release, so it cannot check what it downloads.' 'Take portal.ps1 from a release, or set INTERFUSION_PORTAL_RELEASES to a folder with one.' }
    $archive = "interfusion-portal-$Version-linux-x64.tar.gz"
    $file = Join-Path $Outside $archive
    Download "Downloading Portal $Version" "$From/$archive" $file $sum
    if (-not (Do-It 'Putting it into the space' "multipass transfer $file ${Space}:/home/ubuntu/portal.tar.gz" { Run-Multipass transfer $file "${Space}:/home/ubuntu/portal.tar.gz" })) { Stop-Here 'Portal could not be put into the space.' 'Run the same line again.' }
    if (-not (Do-It 'Unpacking it there' "in the space: $Unpack" { In-Bash $Unpack })) { Stop-Here "Portal does not start in the space: $(Last-Words)" 'Run the same line again.' }
  }
  function This-Id {
    if (-not (Recall 'id')) { Remember @{ id = [guid]::NewGuid().ToString() } }
    if (Recall 'id') { return Recall 'id' }
    return [guid]::NewGuid().ToString()
  }
  # How many minutes the clock of this computer is ahead of UTC. The space keeps the zone it was made in,
  # and the hours go by the clock out here.
  function Ahead { return [int][TimeZoneInfo]::Local.GetUtcOffset([DateTime]::Now).TotalMinutes }
  function Write-Here {
    if (-not $script:Here) { Look }
    $offset = Ahead
    $about = [ordered]@{
      id = This-Id
      name = $script:Here.Name; platform = 'win32'; space = 'sealed'
      hours = $(if ($o.Hours) { $o.Hours } else { $null })
      offset = $offset
      size = [ordered]@{ cpus = $o.Cpus; memoryMb = $o.Memory * 1024; diskMb = $o.Disk * 1024 }
      most = [ordered]@{ cpus = [int](Recall 'most_cpus'); memoryMb = [int](Recall 'most_memory') * 1024; diskMb = [int](Recall 'most_disk') * 1024 }
    } | ConvertTo-Json -Compress
    if ($o.Dry) { Write-Host "    + tell Portal: $about"; return }
    Give-Portal 'here' $about | ForEach-Object { Write-Log $_ }
    if ($global:LASTEXITCODE -ne 0) { Stop-Here "Portal did not take what this computer is: $(Last-Words)" 'Run the same line again.' }
    Remember @{ offset = $offset }
  }

  # ---- Calling home ----------------------------------------------------------------------------

  # What home said last, in one word, and the words that came with it.
  function Said-Last([int]$part) {
    $file = Join-Path $Knock 'said'
    if (-not (Test-Path $file)) { return '' }
    # It is made before its first line stands in it.
    $all = @(Get-Content $file -Encoding UTF8 -ErrorAction SilentlyContinue)
    if ($all.Count -eq 0) { return '' }
    $parts = @([string]$all[$all.Count - 1] -split "`t")
    if ($parts.Count -le $part) { return '' }
    return $parts[$part]
  }
  function Heard { Said-Last 0 }
  function Heard-Words { Said-Last 1 }
  function Turned-Away { Stop-Here (Heard-Words) 'Make a new invitation at home, then run the line it gives.' }

  # Calls home at once and goes on without waiting: the yes there is needed only at the end.
  function Call-Home {
    if (-not $o.Invitation) { return }
    $archive = "interfusion-portal-$Version-win32-x64.tar.gz"
    $file = Join-Path $Outside $archive
    if ($Sums['win32-x64'] -like '@*') { Stop-Here 'This script was not made by a release, so it cannot check what it downloads.' 'Take portal.ps1 from a release, or set INTERFUSION_PORTAL_RELEASES to a folder with one.' }
    Download "Downloading Portal $Version, to call home with" "$From/$archive" $file $Sums['win32-x64']
    if (-not (Do-It "Unpacking it into $Calls" "tar -xzf $file -C $Calls --strip-components 1" { $null = New-Item -ItemType Directory -Force $Calls; & "$env:SystemRoot\System32\tar.exe" -xzf $file -C $Calls --strip-components 1 })) { Stop-Here "Portal could not be unpacked: $(Last-Words)" 'Run the same line again.' }
    if ($o.Dry) {
      Note 'Calling home, so that you can say yes there while this goes on'
      Write-Host "    + interfusion-portal knock $Knock, with the invitation through its input"
      return
    }
    $null = New-Item -ItemType Directory -Force $Knock
    Remove-Item (Join-Path $Knock 'said') -Force -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText((Join-Path $Knock 'steps'), "look`tdone`tLooked at this computer`n")
    $about = [ordered]@{ invitation = $o.Invitation; id = This-Id; name = $script:Here.Name; platform = 'win32'; space = 'sealed' } | ConvertTo-Json -Compress
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = Join-Path $Calls 'node.exe'
    $start.Arguments = "`"$(Join-Path $Calls 'program\main.mjs')`" knock `"$Knock`" $PID"
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $script:Knocker = [Diagnostics.Process]::Start($start)
    # Through its input, so that no list of programs shows the invitation.
    $bytes = [Text.Encoding]::UTF8.GetBytes($about)
    $script:Knocker.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $script:Knocker.StandardInput.Close()
    while (-not (Heard)) {
      if ($script:Knocker.HasExited -and -not (Heard)) { Stop-Here 'It could not call home.' 'Run the same line again.' }
      Start-Sleep -Seconds 1
    }
    switch (Heard) {
      'waits' { Say "It knocks at $(Heard-Words) now. Press Add there, or type interfusion-portal accept `"$($script:Here.Name)`". It goes on here meanwhile." }
      'refused' { Turned-Away }
      'broke' { Stop-Here "It could not call home: $(Heard-Words)" 'Run the same line again.' }
      'away' {
        $script:Knocker = $null
        Say (Heard-Words)
        $usual = $(if ($o.Yes -and -not $o.Tailscale) { 'n' } else { 'y' })
        if (-not (Agrees 'Is home in another network? Then Tailscale is turned on inside the space at the end. Go on? [y]' $usual)) { Stop-Here 'This computer cannot reach home.' 'Do what stands above, then run the same line again.' }
        $o.Tailscale = $true
      }
    }
  }
  function Use-Tailscale {
    $usual = $(if ($o.Yes -and -not $o.Tailscale) { 'n' } else { 'y' })
    if (-not (Agrees 'Turn on Tailscale inside the space, to reach home from here? [y]' $usual)) { return $false }
    Remember @{ tailscale = 'ours' }
    Note 'Turning on Tailscale inside the space. Open the page it shows, or scan the code, and sign in to the account your home uses.'
    # The code to scan is drawn with letters that a window of Windows reads only like this.
    $before = [Console]::OutputEncoding
    try {
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      Portal tailscale | Out-Host
    } finally { [Console]::OutputEncoding = $before }
    return $global:LASTEXITCODE -eq 0
  }
  # Signs the space out of Tailscale before it goes, so that its key ends with it.
  function Tailscale-Out {
    if ((Recall 'tailscale') -ne 'ours' -or (Space-State) -ne 'Running') { return }
    Ask-Multipass $Answers @('exec', $Space, '-n', '--', 'sudo', 'tailscale', 'logout') | ForEach-Object { Write-Log $_ }
  }
  # Home was called before the space was there: what it gave goes in, once the person said yes.
  function Arrive {
    if ((Heard) -eq 'waits') { Say "Everything is ready. It waits for the yes at $(Heard-Words): press Add there." }
    while ((Heard) -in 'waits', 'calls') {
      if ($script:Knocker.HasExited) { Stop-Here 'It lost the line to home.' 'Run the same line again. It goes on from here.' }
      Start-Sleep -Seconds 1
    }
    if ((Heard) -in 'away', 'broke') { Stop-Here (Heard-Words) 'Do what stands above, then run the same line again. It goes on from here.' }
    if ((Heard) -ne 'added') { Turned-Away }
    $welcome = Join-Path $Knock 'welcome'
    if (Test-Path $welcome) {
      Give-Portal 'take' ([IO.File]::ReadAllText($welcome)) | ForEach-Object { Write-Log $_ }
      if ($global:LASTEXITCODE -ne 0) { Stop-Here "Portal did not take what home gave: $(Last-Words)" 'Run the same line again.' }
      Remove-Item $welcome -Force
    }
    foreach ($try in 1, 2) {
      Portal reach | Out-Host
      $code = $global:LASTEXITCODE
      if ($code -eq 0) { return }
      if ($code -ne 3) { Stop-Here 'The space knows no home.' 'Make a new invitation at home, then run the line it gives.' }
      # This computer reaches home and the space does not, as with a VPN that keeps to the computer.
      if ($try -eq 2 -or -not (Use-Tailscale)) { break }
    }
    Stop-Here 'The space cannot reach home.' 'Bring both into one network, or use Tailscale on both, then run the same line again.'
  }
  # From inside the space itself: for one more home, or when this computer could not call before.
  function Join-Home {
    Only-Person
    if ($o.Dry) { Write-Host '    + hand what home gave to Portal, and wait until home answers there'; return }
    if (-not $o.Invitation) { Note "No invitation was given. When you have one: $(Again 'join')"; return }
    if ($o.Tailscale) { $null = Use-Tailscale }
    foreach ($try in 1, 2) {
      # As a file, so that no list of programs shows it. It says what it waits for while it waits.
      Put-Given $o.Invitation | ForEach-Object { Write-Log $_ }
      if ($global:LASTEXITCODE -ne 0) { Stop-Here "The space did not take the invitation: $(Last-Words)" 'Run the same line again.' }
      In-Bash (Reads-Given 'join --yes -') | Out-Host
      $code = $global:LASTEXITCODE
      if ($code -eq 0) { return }
      # 3: no way led home.
      if ($code -ne 3) { Stop-Here 'It did not join. What home said stands above.' 'Make a new invitation at home if it says so, then run the line it gives.' }
      if ($try -eq 2 -or -not (Use-Tailscale)) { break }
    }
    Stop-Here 'This computer cannot reach home.' 'Bring both into one network, or use Tailscale on both, then run the same line again.'
  }

  # ---- What looks after the space ----------------------------------------------------------------

  function Keep-Script {
    if ($o.Dry) { Write-Host "    + keep this script as $Kept"; return }
    if ($Self -and (Test-Path -LiteralPath $Self)) { if ($Self -ne $Kept) { Copy-Item -LiteralPath $Self $Kept -Force } } else {
      # Through a pipe there is no file of this script, so the same one is taken from the release.
      if (-not (Do-It 'Keeping this script for later' "download $From/portal.ps1" { if (Test-Path -LiteralPath "$From/portal.ps1") { Copy-Item -LiteralPath "$From/portal.ps1" $Kept -Force } else { $ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri "$From/portal.ps1" -OutFile $Kept } })) { Stop-Here 'This script could not be kept for later.' 'Look whether this computer has internet, then run the same line again.' }
    }
  }
  function In-Hours([string]$hours) {
    if (-not $hours) { return $true }
    $now = (Get-Date).Hour * 60 + (Get-Date).Minute
    $from = [int]$hours.Substring(0, 2) * 60 + [int]$hours.Substring(3, 2)
    $to = [int]$hours.Substring(6, 2) * 60 + [int]$hours.Substring(9, 2)
    if ($from -lt $to) { return ($now -ge $from -and $now -lt $to) }
    return ($now -ge $from -or $now -lt $to)
  }
  function Now-Second { return [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
  # Whether whoever owns this computer lets the space run now. Nothing the space or home says counts here.
  function Allowed-Now {
    $now = Now-Second
    $own = Recall 'own_rest'
    if ($own -eq 1 -or ($own -and $now -lt $own)) { return $false }
    $lift = Recall 'lift'
    if ($lift -and $now -lt $lift) { return $true }
    return In-Hours (Recall 'hours')
  }
  # The second at which the clock here shows that time the next time.
  function Next-At([string]$time) {
    $at = (Get-Date).Date.AddHours([int]$time.Substring(0, 2)).AddMinutes([int]$time.Substring(3, 2))
    if ($at -le (Get-Date)) { $at = $at.AddDays(1) }
    return ([DateTimeOffset]$at).ToUnixTimeSeconds()
  }
  function Shut-Down([string]$why) {
    Write-Log "$why, so the space is shut down"
    Ask-Multipass $Changes @('stop', $Space) | ForEach-Object { Write-Log $_ }
    if ($global:LASTEXITCODE -eq 0) { return }
    Ask-Multipass $Changes @('stop', '--force', $Space) | ForEach-Object { Write-Log $_ }
    if ($global:LASTEXITCODE -ne 0) { Write-Log 'the space does not stop' }
  }
  # A plain number from what the space said, or nothing. Nothing else of it is ever used.
  function Wish([string]$name, [string[]]$said) {
    foreach ($line in $said) { if ($line -match "^$name=(\d{1,12})$") { return [long]$Matches[1] } }
    return $null
  }
  # Tells Windows that this computer is in use, so its time until it sleeps begins anew. The task says it
  # again the next minute, and nothing has to go on running for it. 1 is ES_SYSTEM_REQUIRED.
  function Stay-Awake {
    $power = Add-Type -Name Power -Namespace Portal -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
    $null = $power::SetThreadExecutionState([uint32]1)
  }
  function Read-State {
    $o.Whose = Recall 'whose'; $o.Hours = Recall 'hours'
    $o.Cpus = [int](Recall 'cpus'); $o.Memory = [int](Recall 'memory'); $o.Disk = [int](Recall 'disk')
  }
  function Apply-Size([int]$cpus, [int]$memory, [int]$disk) {
    Write-Log "new size: $cpus processors, $memory GB memory, $disk GB disk"
    $steps = @(@('stop', $Space), @('set', "local.$Space.cpus=$cpus"), @('set', "local.$Space.memory=${memory}G"))
    if ($disk -ne [int](Recall 'disk')) { $steps += , @('set', "local.$Space.disk=${disk}G") }
    foreach ($one in $steps) {
      Ask-Multipass $Changes $one | ForEach-Object { Write-Log $_ }
      if ($global:LASTEXITCODE -ne 0) { return $false }
    }
    Remember @{ cpus = $cpus; memory = $memory; disk = $disk }
    Ask-Multipass $Changes @('start', $Space) | ForEach-Object { Write-Log $_ }
    if ($global:LASTEXITCODE -ne 0) { return $false }
    Read-State
    Write-Here
    return $true
  }

  # Once a minute, and when its hours begin. The space cannot do anything out here: it is only asked, and
  # its numbers are kept within what was allowed on this computer.
  function Tick { if ($script:Multipass) { With-Lock 'tick' 0 { Look-After } } }
  function Look-After {
    $state = Space-State
    if ($state -in 'Stopped', 'Suspended') {
      if (-not (Allowed-Now)) { return }
      if (Recall 'over') { Remember @{ over = 0 } }
      $back = Recall 'back'
      # 1: somebody has to start it. Else the second at which it wants to be back, two minutes early.
      if ($back -eq 1 -or ($back -and (Now-Second) -lt ($back - 120))) { return }
      Write-Log 'it starts'
      # Windows may have woken only for this, and would sleep again before the space is there.
      Stay-Awake
      Ask-Multipass $Changes @('start', $Space) | ForEach-Object { Write-Log $_ }
      if ($global:LASTEXITCODE -ne 0) { return }
      Stay-Awake
      # What was changed here while it was shut down, such as its hours, it does not know yet.
      Read-State
      Write-Here
      return
    }
    # Whether it may run now follows from the hours alone, also when nothing answers.
    if ($state -notin 'Running', 'Silent') { return }
    $over = $null
    if (-not (Allowed-Now)) {
      # Kept before the space is asked, so that it cannot hold this up.
      $over = Recall 'over'
      if (-not $over) { $over = Now-Second; Remember @{ over = $over } }
      if ((Now-Second) - $over -ge $Grace) { Shut-Down 'its time on this computer was over an hour ago'; return }
    } elseif (Recall 'over') { Remember @{ over = 0 } }
    $said = @(Ask-Multipass $Answers @('exec', $Space, '-n', '--', $Inside, 'wish') | Select-Object -First 40)
    if ($global:LASTEXITCODE -ne 0) { return }
    $rest = Wish 'rest_until' $said
    $busy = Wish 'busy' $said
    if ((Wish 'gone' $said) -eq 1) {
      Write-Log 'removed at home, so the space goes'
      Tailscale-Out
      Ask-Multipass $Changes @('delete', '--purge', $Space) | ForEach-Object { Write-Log $_ }
      if ($global:LASTEXITCODE -eq 0) { Remember @{ kind = ''; made = 0 } }
      return
    }
    if ($busy -eq 1 -or (-not $over -and (Wish 'hours' $said) -eq 1 -and $rest -eq 0)) { Stay-Awake }
    # The clock was changed: summer time began, or this computer is in another country.
    if ((Recall 'offset') -ne (Ahead)) { Read-State; Write-Here }
    if ($busy -ne 0) { return }
    if ($over) { Shut-Down 'its time on this computer is over'; return }
    if ($null -ne $rest -and $rest -ne 0) {
      Remember @{ back = $rest }
      Write-Log "it rests until $rest"
      Ask-Multipass $Changes @('stop', $Space) | ForEach-Object { Write-Log $_ }
      return
    }
    $cpus = Wish 'cpus' $said
    $memory = Wish 'memory_mb' $said
    $disk = Wish 'disk_mb' $said
    if (-not $cpus -or -not $memory -or -not $disk) { return }
    $memory = [math]::Floor($memory / 1024)
    $disk = [math]::Floor($disk / 1024)
    $within = $cpus -le [int](Recall 'most_cpus') -and $memory -le [int](Recall 'most_memory') -and $disk -le [int](Recall 'most_disk') -and $disk -ge [int](Recall 'disk') -and $memory -ge $LeastMemory
    $same = $cpus -eq [int](Recall 'cpus') -and $memory -eq [int](Recall 'memory') -and $disk -eq [int](Recall 'disk')
    if ($within -and -not $same) { $null = Apply-Size ([int]$cpus) ([int]$memory) ([int]$disk) }
  }

  # ---- What a person asks for --------------------------------------------------------------------

  # What was chosen at home stands in the invitation, so it is not asked again. A word on the line here wins.
  function Read-Invitation {
    if (-not $o.Invitation) { return }
    $text = $o.Invitation.Trim() -replace '^ip1_', '' -replace '-', '+' -replace '_', '/'
    $text = $text.PadRight($text.Length + (4 - $text.Length % 4) % 4, '=')
    try { $all = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($text)) | ConvertFrom-Json) } catch { Stop-Here 'This invitation is not whole.' 'Copy it again on the home computer, all of it.'; return }
    # Windows PowerShell gives the whole list as one thing.
    if ($all.Count -eq 1) { $all = @($all[0]) }
    if ($all.Count -lt 6) { Stop-Here 'This invitation is not whole.' 'Copy it again on the home computer, all of it.'; return }
    $script:FromHome = ([string]$all[3]) -replace '\p{Cc}', ''
    foreach ($pair in ([string]$all[2] -split ',')) { if ($pair -match '^([a-z_]+)=([\w:-]+)$') { $script:Asked[$Matches[1]] = $Matches[2] } }
    $asked = $script:Asked
    if (-not $asked['access'] -or -not $script:FromHome) { Stop-Here 'This invitation is not whole.' 'Copy it again on the home computer, all of it.'; return }
    if ($asked['space'] -ne 'sealed') { Stop-Here 'The invitation asks for a whole computer, and that is given only on Linux.' 'Make one for a sealed space on the home computer.' }
    if (-not $o.Whose -and $asked['whose']) { $o.Whose = $asked['whose'] }
    if ($o.Size -or $o.Cpus -or $o.Memory -or $o.Disk) { return }
    if ($asked['much']) { $o.Size = $asked['much'] }
    if ($asked['cpus']) { $o.Cpus = [int]$asked['cpus'] }
    if ($asked['memory_mb']) { $o.Memory = [int][math]::Floor([int]$asked['memory_mb'] / 1024) }
    if ($asked['disk_mb']) { $o.Disk = [int][math]::Floor([int]$asked['disk_mb'] / 1024) }
  }
  # Home may change the size later, up to this. On a computer of your own that is most of it; on
  # somebody else's, what was agreed now. Only somebody here can allow more.
  function Allowed {
    $most = @{ Cpus = $o.Cpus; Memory = $o.Memory; Disk = $o.Disk }
    if ($o.Whose -eq 'mine') {
      $all = Size-Of 'most'
      foreach ($name in 'Cpus', 'Memory', 'Disk') { if ($all[$name] -gt $most[$name]) { $most[$name] = $all[$name] } }
    }
    return $most
  }

  function Choose {
    if (-not $o.Whose) { $o.Whose = Recall 'whose' }
    # Whoever invites says it, and nobody here is asked. Without an invitation nothing is given away
    # beyond what is said here.
    if (-not $o.Whose) { $o.Whose = 'other' }
    if ($o.Whose -eq 'other') {
      Say ''
      Say "Only its owner may give a computer away for this. The space keeps agents away from what is theirs. It does not hide the work from them: an administrator of this computer can look into the running space, at the code and at the sign-ins that are used there."
    }
    $named = $o.Cpus -or $o.Memory -or $o.Disk
    if (-not $o.Dry -and (Recall 'made') -eq 1) {
      # It has its size, whatever is free now or stands in the line.
      $o.Cpus = [int](Recall 'cpus'); $o.Memory = [int](Recall 'memory'); $o.Disk = [int](Recall 'disk')
      Note "The space that is here keeps its size. Change it with: $(Again 'space')"
    } elseif (-not $named -and -not $o.Size -and (Recall 'cpus')) { $o.Cpus = [int](Recall 'cpus'); $o.Memory = [int](Recall 'memory'); $o.Disk = [int](Recall 'disk') } else {
      if (-not $named -and -not $o.Size) {
        $h = $script:Here
        Say ''
        Say "How much of this computer may the space use? ($($h.Cores) processors, $($h.Memory) GB memory, $($h.Disk) GB disk free)"
        foreach ($one in 'little', 'half', 'most') { $s = Size-Of $one; Note "${one}: $($s.Cpus) processors, $($s.Memory) GB memory, $($s.Disk) GB disk" }
        $o.Size = Ask 'little, half or most? [half]' 'half'
      }
      $s = Size-Of $(if ($o.Size) { $o.Size } else { 'half' })
      if (-not $o.Cpus) { $o.Cpus = $s.Cpus }
      if (-not $o.Memory) { $o.Memory = $s.Memory }
      if (-not $o.Disk) { $o.Disk = $s.Disk }
    }
    # What the space that is here takes already does not have to be free once more.
    Check-Size $(if ((Recall 'made') -eq 1) { [int](Recall 'disk') } else { 0 })
    if ($null -eq $o.Hours) { $o.Hours = Recall 'hours' }
    if ($null -eq $o.Hours -and $o.Whose -eq 'other') {
      Say ''
      $usual = $(if ($script:Asked['hours']) { $script:Asked['hours'] } else { 'always' })
      $o.Hours = Ask "In which hours may it work? Like 23:00-08:00, or always [$usual]" $usual
    }
    if (-not $o.Hours -or $o.Hours -eq 'always') { $o.Hours = '' }
    if ($o.Hours -and -not (Hours-Ok $o.Hours)) { Stop-Here "$($o.Hours) are no hours." 'Write them like 23:00-08:00.' }
  }

  # What a home gets here, for whoever owns this computer. They may never have seen Interfusion.
  function Show-Terms($most) {
    $from = $script:FromHome
    Say ''
    if (-not $o.Invitation) { Say 'Who may work here is said by an invitation, which you did not give yet.' } else {
      Say "You let another computer work on this one: $from"
      Note 'It sends tasks to Claude and Codex, two AI agents, which do them on this computer.'
    }
    Note 'They get a sealed space: a small Linux of its own inside this computer. They reach none of your files and programs.'
    switch ([string]$script:Asked['access']) {
      'full-access' {
        Note 'Nobody is asked before they do something in that space. They may do everything there.'
        Note "$from itself may also run commands in that space, bring and take files, and replace this program, at any time."
      }
      'auto' { Note "They go on by themselves, and $from is asked before a risky step." }
      'auto-accept-edits' { Note "They change files in that space by themselves, and $from is asked before they run a command." }
      'approval-required' { Note "$from is asked before they change or run anything." }
      '' { }
      default { Stop-Here "This invitation says something this script does not know ($_)." 'Take the newest line from the home computer.' }
    }
    Note "The space takes $($o.Cpus) processors, $($o.Memory) GB memory and up to $($o.Disk) GB disk. Home may later ask for up to $($most.Cpus), $($most.Memory) GB and $($most.Disk) GB. More than that only you allow, here."
    if ($o.Hours) { Note "They work from $($o.Hours -replace '-', ' to '). Home can make that shorter, never longer." } elseif ($script:Asked['hours']) { Note "Home sends work from $($script:Asked['hours'] -replace '-', ' to '), and can change that. Hours that nobody there can make longer you set here: --hours" } else { Note 'They may work at any hour. You can set hours here whenever you like.' }
    Note 'Whoever administers this computer can look into all of it.'
  }

  function Setup {
    Only-Person
    Look
    $h = $script:Here
    Step 'look' 'Looking at this computer'
    Note "$($h.Name): Windows build $($h.Build), $($h.Cores) processors, $($h.Memory) GB memory, $($h.Disk) GB disk free"
    $restart = Recall 'restart'
    if ($restart) {
      # Shutting down is no restart here: Windows then keeps its core as it was.
      if ([math]::Abs((Started-At) - $restart) -lt 60) { Stop-Here 'Windows did not restart yet, and it has to before it can run a virtual machine.' 'Choose Restart, and not Shut down, then run the same line again. It goes on from here.' }
      Remember @{ restart = 0 }
    }
    if (-not $o.Invitation -and -not $o.Dry -and -not $o.Yes) {
      Say ''
      $o.Invitation = Ask-Hidden 'Paste the invitation from your other computer. It is not shown'
    }
    Read-Invitation
    Choose
    Can-Seal
    $most = Allowed
    Show-Terms $most
    Say ''
    Say 'This will happen now:'
    if (-not $script:Multipass) { Note "Multipass $MultipassVersion is installed, from Canonical ($MultipassMb MB). It makes virtual machines. Windows may have to restart once." }
    Note "It makes one with Ubuntu $Ubuntu (about $UbuntuMb MB): $($o.Cpus) processors, $($o.Memory) GB memory, up to $($o.Disk) GB disk. No folder of this computer is in it."
    Note 'Portal, Claude Code and Codex are installed inside it (about 400 MB).'
    Note "A task here starts and stops it by its hours$(if ($o.Hours) { " ($($o.Hours))" }), and keeps this computer awake while agents work and within hours that you or home set."
    Say-Wake (Wake-At)
    Note 'Windows asks once whether this may change the computer. An account that is no administrator needs one who types their password there.'
    if ($o.Invitation) { Note 'It calls the computer that made your invitation, and nobody else.' }
    Note "To take all of it away again: $(Again 'remove')"
    if (-not (Agrees 'Go on? [y]' 'y')) { Say 'Nothing was changed.'; return }
    if (-not $o.Dry) {
      $null = New-Item -ItemType Directory -Force $Outside
      Say "Everything that is done stands in $Log"
    }
    # First, so that what is said from here on about running it again is true.
    Keep-Script
    Remember @{ kind = 'sealed'; whose = $o.Whose; hours = $o.Hours; asked_hours = $(if ($script:Asked['hours']) { $script:Asked['hours'] } else { [string](Recall 'asked_hours') }); cpus = $o.Cpus; memory = $o.Memory; disk = $o.Disk; most_cpus = $most.Cpus; most_memory = $most.Memory; most_disk = $most.Disk }
    Call-Home
    Step 'space' 'Making its sealed space'
    Ready-Windows
    Make-Space
    Step 'install' 'Installing Portal, Claude and Codex'
    Install-Portal
    if (-not (Do-It "Installing Claude Code and Codex in the space, with their makers' own installers" "in the space: $Agents" { In-Bash $Agents })) { Stop-Here "Claude Code or Codex was not installed: $(Last-Words)" 'Run the same line again.' }
    Write-Here
    if (-not (Do-It 'Starting Portal with the space' "in the space: $Serve" { In-Bash $Serve })) { Stop-Here "Portal does not start in the space: $(Last-Words)" "Look at: $(Again 'log')" }
    Step 'check' 'Checking that it can work'
    if ($script:Knocker) { Arrive } else { Join-Home }
    if (-not $o.Dry) {
      # A home of another version brings its own Portal right after the yes, and this one starts again with it.
      $tries = 0
      while ($true) {
        $said = @(Ask-Multipass $Answers @('exec', $Space, '-n', '--', $Inside, 'status'))
        if ($global:LASTEXITCODE -eq 0) { break }
        $tries += 1
        if ($tries -ge 30) { Stop-Here "Portal does not say how it stands: $($said -join ' ')" "Look at: $(Again 'log')" }
        Start-Sleep -Seconds 2
      }
      $said | ForEach-Object { Write-Host $_ }
    }
    Tell-Home 'check' 'done' 'Ready'
    # What only the setup needed goes once home heard the last of it.
    if (-not $o.Dry) {
      if ($script:Knocker) { $null = $script:Knocker.WaitForExit(10000) }
      Remove-Item $Calls, $Knock, (Join-Path $Outside 'interfusion-portal-*.tar.gz') -Recurse -Force -ErrorAction SilentlyContinue
    }
    Say ''
    Say 'Done. The rest is on your other computer: sign in to Claude and Codex for this one there.'
    Note "Here: $(Again 'help')"
  }

  function Remove-All {
    # Asked before anything goes, so that no space stays behind that nobody looks after any more.
    $there = -not $o.Dry -and [bool](Known-State)
    if (-not $o.Dry -and -not (Test-Path $Outside) -and -not $there) { Say 'There is nothing of Portal here.'; return }
    Say 'This takes away the sealed space, with all code and sign-ins in it, and the task that looks after it.'
    Note 'Remove this computer at home first when home can be reached: then your work comes back, and sign-ins end.'
    if (-not $o.Yes -and -not $o.Dry -and -not (Agrees 'Take it away? [n]' 'n')) { Say 'Nothing was changed.'; return }
    if (-not $o.Dry) { $null = New-Item -ItemType Directory -Force $Outside }
    $left = @()
    if ((Recall 'tailscale') -eq 'ours') {
      Tailscale-Out
      $left += 'Its space is still in the list of your Tailscale account, signed out: login.tailscale.com, Machines, Remove.'
    }
    if ($there -or $o.Dry) {
      if (-not (Do-It 'Deleting the space and everything in it' "multipass delete --purge $Space" { Run-Multipass delete --purge $Space })) { Stop-Here "The space could not be deleted: $(Last-Words)" "Run: multipass delete --purge $Space" }
    }
    # An account that is no administrator may not see them, so what was made counts too.
    $timer = $o.Dry -or [bool](Recall 'task') -or [bool](Get-ScheduledTask -TaskName $Task, $WakeTask -ErrorAction SilentlyContinue)
    $ours = $false
    if ((Recall 'multipass') -eq 'ours') {
      $own = @(Own-Machines)
      if ($own.Count -gt 0) { $ours = Agrees "This script installed Multipass, and you made machines of your own in it since: $($own -join ', '). Take Multipass away with them? [n]" 'n' } else { $ours = Agrees 'This script installed Multipass. Take that away too? [y]' 'y' }
    }
    if ($timer -or $ours) {
      $lines = @()
      if ($timer) { $lines += "Get-ScheduledTask -TaskName '$Task', '$WakeTask' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:`$false" }
      if ($ours) { $lines += "`$installer = Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'; Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { `$_.PSObject.Properties.Name -contains 'DisplayName' -and `$_.DisplayName -like 'multipass*' } | ForEach-Object { Start-Process `$installer -Wait -ArgumentList '/x', `$_.PSChildName, '/qn', '/norestart' }" }
      if ($o.Dry) {
        Note 'Windows asks once whether this may change the computer. It would run, as administrator:'
        $lines | ForEach-Object { Write-Host "    + $_" }
      } else {
        $code = Run-Elevated 'remove.ps1' $lines
        if ($code -eq -1) { Stop-Here 'It was not allowed, so the task and Multipass are still here.' "Run it again, and say yes: $(Again 'remove')" }
        if ($code -eq 2) { Stop-Here "Another program changed what was to run ($(Join-Path $Outside 'remove.ps1')), so the task and Multipass are still here." 'Look for what did that, then run it again.' }
        if (Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue) { Stop-Here 'The task that looks after the space is still here.' "Take it out in Windows' Task Scheduler: $Task" }
      }
    }
    if ($o.Dry) { Write-Host "    + Remove-Item -Recurse -Force $Outside" } else { Remove-Item -Recurse -Force $Outside }
    if (-not $o.Dry -and (Find-Multipass)) { $left += 'Multipass. Windows takes it away in Settings, Apps, if nothing else of yours uses it.' }
    $left += 'Virtual Machine Platform stays on in Windows: other programs may use it by now. It is switched off in Turn Windows features on or off.'
    $left += 'A sign-in or token that home made for this computer and did not end counts until it is ended at its maker: claude.ai, Settings, Claude Code, and chatgpt.com, Settings, Security.'
    Write-Host 'Portal and what it made here are gone. What stays, and how to end it:'
    $left | ForEach-Object { Write-Host "  - $_" }
  }

  function Need-Space {
    if ((Recall 'kind') -ne 'sealed') { Stop-Here 'This computer is no helper.' 'Add it first, with the line from home.' }
    if (-not $script:Multipass) { Stop-Here 'Multipass is gone, and the space with it.' 'Run the line from home again.' }
  }
  function Set-Hours {
    Need-Space; Look; Read-State
    if (-not $o.Word) { Say "It works $(if ($o.Hours) { $o.Hours } else { 'always' })."; return }
    if ($o.Word -ne 'always' -and -not (Hours-Ok $o.Word)) { Stop-Here "$($o.Word) are no hours." 'Write them like 23:00-08:00, or always.' }
    $o.Hours = $(if ($o.Word -eq 'always') { '' } else { $o.Word })
    # A start outside the old hours is over with them. A rest that somebody asked for here stays.
    Remember @{ hours = $o.Hours; lift = 0 }
    # When it was to be back follows from the hours before. One that rests until it is started stays so.
    if ((Recall 'back') -ne 1) { Remember @{ back = 0 } }
    if ((Space-State) -eq 'Running') { Write-Here }
    Say "It works $(if ($o.Hours) { $o.Hours } else { 'always' }) from now on. Home can only ask for less."
    $wake = Wake-At
    if ((Recall 'task') -eq (Task-Word $wake)) { return }
    $said = As-Administrator $false $false $true $wake
    if ($said -like 'failed*') { Stop-Here "Its hours are changed, and when Windows wakes it is not. $($said.Substring(6).Trim())" "Run it again, and say yes when Windows asks: $(Again "hours $($o.Word)")" }
    Remember @{ task = (Task-Word $wake) }
    Say-Wake $wake
  }
  function Rest-Space {
    Need-Space
    if ($o.Until -notin '', 'hours', 'start') { Stop-Here "--until is hours or start, not $($o.Until)." 'Run it again with one of these.' }
    $hours = Recall 'hours'
    if (-not $o.Until) { $o.Until = $(if ($hours) { 'hours' } else { 'start' }) }
    if ($o.Until -eq 'hours' -and -not $hours) { Stop-Here 'This computer has no hours of its own that could begin.' "Leave out --until, and start it yourself: $(Again 'start')" }
    # Kept out here, where neither the space nor home can end it.
    Remember @{ lift = 0; own_rest = $(if ($o.Until -eq 'start') { 1 } else { Next-At $hours.Substring(0, 5) }) }
    $state = Space-State
    if ($state -eq 'Silent') {
      Say "Multipass does not answer now. What works in the space may go on for an hour, then it is shut down. It rests until $(if ($o.Until -eq 'start') { 'you start it' } else { 'its hours begin' })."
      return
    }
    if ($state -ne 'Running') {
      Say "Its space is shut down already. It rests until $(if ($o.Until -eq 'start') { 'you start it' } else { 'its hours begin' })."
      return
    }
    Portal rest --until $o.Until | Out-Host
    if ($global:LASTEXITCODE -ne 0) { Stop-Here 'Portal did not hear it.' "Look at: $(Again 'log')" }
    if (-not $o.Now) { Note 'What works there may finish, for an hour at most. Then the space is shut down.'; return }
    if (-not (Do-It 'Shutting the space down. What works in it is cut off, and goes on once it is started.' "multipass stop $Space" { Run-Multipass stop $Space })) { Stop-Here "It does not stop: $(Last-Words)" "Run: multipass stop --force $Space" }
  }
  function Set-Space {
    Need-Space; Look
    $new = @{ Cpus = $o.Cpus; Memory = $o.Memory; Disk = $o.Disk }
    Read-State
    if (-not ($new.Cpus -or $new.Memory -or $new.Disk)) {
      Say "Its space has $($o.Cpus) processors, $($o.Memory) GB memory and $($o.Disk) GB disk."
      Note "Home may ask for up to $(Recall 'most_cpus') processors, $(Recall 'most_memory') GB memory and $(Recall 'most_disk') GB disk."
      Note 'Change it here: --cpus 4 --memory 8 --disk 60'
      return
    }
    $was = $o.Disk
    foreach ($name in 'Cpus', 'Memory', 'Disk') { if ($new[$name]) { $o[$name] = $new[$name] } }
    Check-Size $was
    if ($o.Disk -lt $was) { Stop-Here "A disk only grows, and it has $was GB now." "Ask for $was or more." }
    if (-not (Agrees 'What works in it now is cut off and goes on afterwards. Go on? [y]' 'y')) { return }
    Remember @{ most_cpus = $o.Cpus; most_memory = $o.Memory; most_disk = $o.Disk }
    if (-not (Apply-Size $o.Cpus $o.Memory $o.Disk)) { Stop-Here "It was not changed: $(Last-Words)" "Run it again, or start the space: $(Again 'start')" }
    Say "Its space has $($o.Cpus) processors, $($o.Memory) GB memory and $($o.Disk) GB disk now."
  }

  function Show-Help {
    Write-Host "Type it like this: $(Again '<words>')"
    Write-Host ''
    Write-Host @'
Portal lets Claude and Codex work on this computer, sent from another one of yours.

  portal.ps1 [invitation]     Add this computer to the one that made the invitation.
                              Left out, the invitation is asked for and not shown.

Options, so that nothing has to be asked:
  --mine | --other            Whose computer it is. The invitation says it. With --other, home may
                              later take no more of it than what is said now.
  --size little|half|most     How much of it the sealed space may use. Or exactly:
  --cpus N --memory GB --disk GB
  --hours 23:00-08:00         When it works, by its own clock. Nobody at home can widen this.
  --tailscale                 Turn on Tailscale inside the space when home is in another network.
  --yes                       Ask nothing. What is left out takes the usual answer.
  --dry-run                   Say every step and do none.

Afterwards, on this computer:
  status | log                Look at it.
  rest [--until hours|start] [--now]
                              Take no work until its hours, or until you start it. What runs has
                              an hour to finish, or with --now it is cut off and goes on later.
                              Nobody at home can end this.
  start                       Take work again, also outside its hours. Only you can, here.
  hours [23:00-08:00|always]  When it may work at all. What runs then has an hour to finish.
  space [--cpus N] [--memory GB] [--disk GB]
  join [invitation]           Add it to one more home.
  update                      Take the newest release.
  remove                      Take away everything this script made, whatever state it is in.
'@
  }

  try {
    $n = 0
    while ($n -lt $Words.Count) {
      $word = $Words[$n]
      if ($word -in '--cpus', '--memory', '--disk', '--size', '--hours', '--until') {
        $n += 1
        if ($n -ge $Words.Count) { Stop-Here "$word needs a value." 'portal.ps1 help' }
        $value = $Words[$n]
        switch ($word) {
          '--size' { $o.Size = $value }
          '--hours' { $o.Hours = $value }
          '--until' { $o.Until = $value }
          default {
            if ($value -notmatch '^[1-9]\d{0,5}$') { Stop-Here "$word is a whole number." 'Run it again, for example with --cpus 4 --memory 8 --disk 60.' }
            $o[(Get-Culture).TextInfo.ToTitleCase($word.Substring(2))] = [int]$value
          }
        }
      } elseif ($word -eq '--dry-run') { $o.Dry = $true }
      elseif ($word -eq '--yes') { $o.Yes = $true }
      elseif ($word -eq '--now') { $o.Now = $true }
      elseif ($word -eq '--tailscale') { $o.Tailscale = $true }
      elseif ($word -eq '--mine') { $o.Whose = 'mine' }
      elseif ($word -eq '--other') { $o.Whose = 'other' }
      elseif ($word -like 'ip1_*') { $o.Invitation = $word }
      elseif ($word -in '-h', '--help') { $o.Verb = 'help' }
      elseif ($word -like '-*') { Stop-Here "There is no option $word." 'portal.ps1 help' }
      elseif (-not $o.Verb) { $o.Verb = $word } else { $o.Word = $word }
      $n += 1
    }
    switch ($o.Verb) {
      { $_ -in '', 'setup' } { Setup }
      'tick' { Tick }
      'help' { Show-Help }
      'remove' { Remove-All }
      'hours' { Set-Hours }
      'space' { Set-Space }
      'status' {
        Need-Space
        $now = Known-State
        if ($now -eq 'Running') { Portal status | Out-Host } else { Say "Its space is $(if ($now) { $now } else { 'gone' }).$(if ((Recall 'back') -eq 1 -or (Recall 'own_rest') -eq 1) { ' It rests until somebody starts it.' })$(if (Recall 'hours') { " It works from $(Recall 'hours')." })" }
      }
      'start' {
        Need-Space
        Look; Read-State
        # Outside its hours it works from now on until they end the next time. Only this lifts them.
        $lift = $(if (In-Hours $o.Hours) { 0 } else { Next-At $o.Hours.Substring(6, 5) })
        Remember @{ back = 0; own_rest = 0; over = 0; lift = $lift }
        Start-Space
        Write-Here
        Portal rest --end | Out-Host
      }
      'rest' { Rest-Space }
      'join' {
        if ((Recall 'kind') -ne 'sealed') { Setup } else {
          Need-Space
          if (-not $o.Invitation) { $o.Invitation = Ask-Hidden 'Paste the invitation. It is not shown' }
          Read-Invitation; Read-State
          Show-Terms @{ Cpus = Recall 'most_cpus'; Memory = Recall 'most_memory'; Disk = Recall 'most_disk' }
          if (-not (Agrees 'Go on? [y]' 'y')) { Say 'Nothing was changed.'; return }
          Start-Space
          Join-Home
        }
      }
      'update' {
        Need-Space; Start-Space
        Say "Taking Portal $Version. Home brings it to its own version afterwards."
        Install-Portal
        if (-not (Do-It 'Starting it again' 'in the space: systemctl --user restart interfusion-portal' { In-Bash 'export XDG_RUNTIME_DIR=/run/user/$(id -u); systemctl --user restart interfusion-portal' })) { Stop-Here "The new Portal does not start: $(Last-Words)" "Look at: $(Again 'log')" }
        Say 'Updated.'
      }
      'log' {
        if (Test-Path $Log) { Get-Content $Log -Tail 40 }
        if ($script:Multipass -and (Space-State) -eq 'Running') { Portal log | Out-Host }
      }
      default { Stop-Here "There is no $($o.Verb)." 'portal.ps1 help. A home, which sends work, runs on macOS or Linux, or in the Interfusion app.' }
    }
  } catch {
    if ("$_" -ne 'portal-stopped') { Write-Host "Something in this script broke: $_" -ForegroundColor Red; Write-Log "broke: $_ $($_.ScriptStackTrace)" }
    # In a window that somebody typed in, `exit` would close it.
    if ($Self) { exit 1 }
    $global:LASTEXITCODE = 1
  }
} @($Words | Where-Object { $_ }) $PSCommandPath
