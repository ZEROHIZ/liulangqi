<#
Pure ASCII PowerShell script: supervisor launcher for daemon\server.mjs.
Verifies Node.js, @midscene/computer, and .env, then runs the daemon in an auto-restart loop.
All localized Chinese messages live in scripts\i18n.json and are loaded explicitly as UTF-8.
#>
$ErrorActionPreference = 'Stop'

$i18nPath = Join-Path $PSScriptRoot 'i18n.json'
$L = ([System.IO.File]::ReadAllText($i18nPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).daemon

try {
    $RootDir = Split-Path -Parent $PSScriptRoot
    Set-Location -LiteralPath $RootDir

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host $L.noNode -ForegroundColor Red
        exit 1
    }

    $pkgDir = Join-Path $RootDir 'node_modules\@midscene\computer'
    if (-not (Test-Path -LiteralPath $pkgDir)) {
        Write-Host $L.noPkg -ForegroundColor Red
        exit 1
    }

    $envFile = Join-Path $RootDir '.env'
    if (-not (Test-Path -LiteralPath $envFile)) {
        Write-Host $L.noEnv -ForegroundColor Red
        exit 1
    }

    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ("  {0}" -f $L.banner) -ForegroundColor Cyan
    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host $L.hintBit -ForegroundColor Yellow
    Write-Host $L.starting -ForegroundColor Green
    Write-Host ''

    while ($true) {
        & node daemon/server.mjs
        $code = $LASTEXITCODE
        if ($code -eq 0) {
            Write-Host $L.exitedClean -ForegroundColor Green
            exit 0
        }
        Write-Host ($L.restarting -f $code) -ForegroundColor Yellow
        Start-Sleep -Seconds 3
    }
} catch {
    Write-Host ''
    Write-Host ($L.unexpectedError -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}

