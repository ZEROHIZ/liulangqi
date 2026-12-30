<#
Pure ASCII PowerShell script: run read-only desktop vision smoke test (test-computer.mjs).
All localized Chinese messages live in scripts\i18n.json and are loaded explicitly as UTF-8.
#>
$ErrorActionPreference = 'Stop'

$i18nPath = Join-Path $PSScriptRoot 'i18n.json'
$L = ([System.IO.File]::ReadAllText($i18nPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).smoke

try {
    $RootDir = Split-Path -Parent $PSScriptRoot
    Set-Location -LiteralPath $RootDir

    $pkgDir = Join-Path $RootDir 'node_modules\@midscene\computer'
    if (-not (Test-Path -LiteralPath $pkgDir)) {
        Write-Host $L.noPkg -ForegroundColor Red
        Write-Host $L.noPkgHint -ForegroundColor Yellow
        exit 1
    }

    $envFile = Join-Path $RootDir '.env'
    if (-not (Test-Path -LiteralPath $envFile)) {
        Write-Host $L.noEnv -ForegroundColor Red
        Write-Host $L.noEnvHint -ForegroundColor Yellow
        exit 1
    }

    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ("  {0}" -f $L.title) -ForegroundColor Cyan
    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ''

    & node test-computer.mjs
    exit $LASTEXITCODE
} catch {
    Write-Host ''
    Write-Host ($L.unexpectedError -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}
