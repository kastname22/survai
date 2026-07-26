$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "[1/4] Installing root dependencies..."
npm.cmd install
Write-Host "[2/4] Installing server dependencies..."
npm.cmd --prefix server install
Write-Host "[3/4] Installing client dependencies..."
npm.cmd --prefix client install
Write-Host "[4/4] Building server and client..."
npm.cmd --prefix server run build
npm.cmd --prefix client run build
Write-Host "Build completed."
