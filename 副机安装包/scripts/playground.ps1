<#
Pure ASCII PowerShell script: launch Midscene Desktop Playground via npx using npmmirror.
All localized Chinese messages live in scripts\i18n.json and are loaded explicitly as UTF-8.
#>
$ErrorActionPreference = 'Stop'

$i18nPath = Join-Path $PSScriptRoot 'i18n.json'
$L = ([System.IO.File]::ReadAllText($i18nPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).playground

try {
    $RootDir = Split-Path -Parent $PSScriptRoot
    Set-Location -LiteralPath $RootDir

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host $L.noNode -ForegroundColor Red
        exit 1
    }

    $env:npm_config_registry = 'https://registry.npmmirror.com'

    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ("  {0}" -f $L.title) -ForegroundColor Cyan
    Write-Host ("  {0}" -f $L.hint1)
    Write-Host ("  {0}" -f $L.hint2)
    Write-Host '========================================================' -ForegroundColor Cyan
    Write-Host ''

    & npx -y @midscene/computer-playground
    exit $LASTEXITCODE
} catch {
    Write-Host ''
    Write-Host ($L.unexpectedError -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}
