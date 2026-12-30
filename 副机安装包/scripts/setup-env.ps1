<#
Pure ASCII PowerShell script: one-click environment setup for the Windows LAN worker machine.
1. Disables AC monitor sleep, standby, and hibernate.
2. Creates/updates Windows Firewall inbound rule for TCP 3390.
3. Prints local IPv4 addresses and static-IP / HDMI dummy-plug reminders.
All localized Chinese messages live in scripts\i18n.json and are loaded explicitly as UTF-8.
#>
$ErrorActionPreference = 'Stop'

$i18nPath = Join-Path $PSScriptRoot 'i18n.json'
$L = ([System.IO.File]::ReadAllText($i18nPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).setupEnv

try {
    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ("  {0}" -f $L.banner) -ForegroundColor Cyan
    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ''

    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        Write-Host $L.notAdmin -ForegroundColor Yellow
        Write-Host ''
    }

    # [1/3] Power settings: never turn off screen or sleep on AC
    Write-Host $L.step1Start
    try {
        & powercfg /change monitor-timeout-ac 0 | Out-Null
        & powercfg /change standby-timeout-ac 0 | Out-Null
        & powercfg /change hibernate-timeout-ac 0 | Out-Null
        & powercfg /change disk-timeout-ac 0 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host $L.step1Ok -ForegroundColor Green
        } else {
            Write-Host $L.step1Fail -ForegroundColor Yellow
        }
    } catch {
        Write-Host $L.step1Fail -ForegroundColor Yellow
    }
    Write-Host ''

    # [2/3] Firewall inbound rule for TCP 3390
    Write-Host $L.step2Start
    try {
        $ruleName = 'Midscene-LAN-Daemon-3390'
        & netsh advfirewall firewall delete rule name="$ruleName" | Out-Null
        & netsh advfirewall firewall add rule name="$ruleName" dir=in action=allow protocol=TCP localport=3390 profile=private,domain | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host $L.step2Ok -ForegroundColor Green
        } else {
            Write-Host $L.step2Fail -ForegroundColor Yellow
        }
    } catch {
        Write-Host $L.step2Fail -ForegroundColor Yellow
    }
    Write-Host ''

    # [3/3] Display local IPv4 addresses
    Write-Host $L.step3Start
    try {
        $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } |
            Select-Object InterfaceAlias, IPAddress
        foreach ($item in $ips) {
            Write-Host ("  - {0}: {1}" -f $item.InterfaceAlias, $item.IPAddress) -ForegroundColor Cyan
        }
    } catch {
        & ipconfig | Select-String 'IPv4'
    }
    Write-Host $L.step3TipStatic -ForegroundColor Yellow
    Write-Host ''

    Write-Host '========================================================' -ForegroundColor Green
    Write-Host ("  {0}" -f $L.doneTitle) -ForegroundColor Green
    Write-Host ("  {0}" -f $L.tip1)
    Write-Host ("  {0}" -f $L.tip2)
    Write-Host ("  {0}" -f $L.tip3)
    Write-Host '========================================================' -ForegroundColor Green
    Write-Host ''
    exit 0
} catch {
    Write-Host ''
    Write-Host ($L.unexpectedError -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}

