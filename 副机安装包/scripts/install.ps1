<#
Pure ASCII PowerShell script: one-click installer for Midscene (@midscene/computer) on a Windows LAN machine.
All localized Chinese messages live in scripts\i18n.json and are loaded explicitly as UTF-8,
so this script never depends on file BOM or system code page (CP936/GBK).
#>
param(
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Get-NodeMajorVersion {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return 0 }
    try {
        $raw = (& node -v 2>$null).Trim()
        if ($raw -match '^v?(\d+)\.') {
            return [int]$Matches[1]
        }
    } catch {}
    return 0
}

$i18nPath = Join-Path $PSScriptRoot 'i18n.json'
$L = ([System.IO.File]::ReadAllText($i18nPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).install

try {
    $RootDir = Split-Path -Parent $PSScriptRoot
    Set-Location -LiteralPath $RootDir

    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ("  {0}" -f $L.banner) -ForegroundColor Cyan
    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ($L.workDir -f $RootDir)
    if ($DryRun) {
        Write-Host $L.dryRunNotice -ForegroundColor Yellow
    }
    Write-Host ''

    # [1/4] Detect or install Node.js >= 20
    $major = Get-NodeMajorVersion
    if ($major -lt 20) {
        Write-Host ($L.step1Missing -f $major) -ForegroundColor Yellow
        if ($DryRun) {
            Write-Host $L.step1DryRunSkip -ForegroundColor Yellow
        } else {
            $winget = Get-Command winget -ErrorAction SilentlyContinue
            if ($winget) {
                & winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
                if ($LASTEXITCODE -ne 0) {
                    Write-Host $L.step1Fallback -ForegroundColor Yellow
                    & winget install --id OpenJS.NodeJS -e --accept-package-agreements --accept-source-agreements
                }
                $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
                $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
                $env:Path = "$machinePath;$userPath"
                if (Test-Path 'C:\Program Files\nodejs\node.exe') {
                    $env:Path = "C:\Program Files\nodejs;$env:Path"
                }
                $major = Get-NodeMajorVersion
            }
            if ($major -lt 20) {
                Write-Host ''
                Write-Host $L.step1Fail -ForegroundColor Red
                Write-Host $L.step1Manual -ForegroundColor Red
                exit 1
            }
        }
    } else {
        $nodeVer = (& node -v).Trim()
        Write-Host ($L.step1Ok -f $nodeVer) -ForegroundColor Green
    }
    Write-Host ''

    # [2/4] Install npm dependencies (npmmirror first, fallback to official registry)
    Write-Host $L.step2Start
    if ($DryRun) {
        Write-Host $L.step2DryRunSkip -ForegroundColor Yellow
    } else {
        & npm install --registry=https://registry.npmmirror.com
        if ($LASTEXITCODE -ne 0) {
            Write-Host ''
            Write-Host $L.step2Fallback -ForegroundColor Yellow
            & npm install
            if ($LASTEXITCODE -ne 0) {
                Write-Host ''
                Write-Host $L.step2Fail -ForegroundColor Red
                exit 1
            }
        }
    }
    Write-Host ''

    # [3/4] Ensure .env exists
    Write-Host $L.step3Start
    $envFile = Join-Path $RootDir '.env'
    $envExample = Join-Path $RootDir '.env.example'
    if (-not (Test-Path -LiteralPath $envFile)) {
        if ($DryRun) {
            Write-Host $L.step3DryRunSkip -ForegroundColor Yellow
        } elseif (Test-Path -LiteralPath $envExample) {
            Copy-Item -LiteralPath $envExample -Destination $envFile -Force
            Write-Host $L.step3Created -ForegroundColor Green
            Start-Process notepad.exe -ArgumentList "`"$envFile`""
        } else {
            Write-Host $L.step3NoExample -ForegroundColor Yellow
        }
    } else {
        Write-Host $L.step3Exists -ForegroundColor Green
    }
    Write-Host ''

    # [4/4] Verify @midscene/computer can be imported
    Write-Host $L.step4Start
    if ($DryRun) {
        Write-Host $L.step4DryRunSkip -ForegroundColor Yellow
    } else {
        & node -e "import('@midscene/computer').then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); })"
        if ($LASTEXITCODE -ne 0) {
            Write-Host ''
            Write-Host $L.step4Fail -ForegroundColor Red
            exit 1
        }
        Write-Host $L.step4Ok -ForegroundColor Green
    }

    Write-Host ''
    Write-Host '========================================================' -ForegroundColor Green
    Write-Host ("  {0}" -f $L.doneTitle) -ForegroundColor Green
    Write-Host ("  {0}" -f $L.doneStep1)
    Write-Host ("  {0}" -f $L.doneStep2)
    Write-Host ("  {0}" -f $L.doneStep3)
    Write-Host ''
    Write-Host ("  {0}" -f $L.tipsTitle) -ForegroundColor Yellow
    Write-Host ("  {0}" -f $L.tip1)
    Write-Host ("  {0}" -f $L.tip2)
    Write-Host '========================================================' -ForegroundColor Green
    Write-Host ''
    exit 0
} catch {
    Write-Host ''
    Write-Host ($L.unexpectedError -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}
