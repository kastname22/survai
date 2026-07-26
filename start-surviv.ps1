param(
    [switch]$NoBrowser,
    [switch]$ExitAfterReady
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverJob = $null
$clientJob = $null
$exitCode = 0

function Test-Port {
    param([Parameter(Mandatory = $true)][int]$Port)

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $connection = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        if (-not $connection.AsyncWaitHandle.WaitOne(200)) {
            return $false
        }
        $client.EndConnect($connection)
        return $client.Connected
    }
    catch {
        return $false
    }
    finally {
        $client.Dispose()
    }
}

function Install-DependenciesIfMissing {
    param(
        [Parameter(Mandatory = $true)][string]$Directory,
        [Parameter(Mandatory = $true)][string]$Label
    )

    if (Test-Path -LiteralPath (Join-Path $Directory "node_modules")) {
        return
    }

    Write-Host "Installing $Label dependencies. This may take a few minutes..." -ForegroundColor Yellow
    Push-Location $Directory
    try {
        & npm.cmd install
        if ($LASTEXITCODE -ne 0) {
            throw "$Label dependency installation failed."
        }
    }
    finally {
        Pop-Location
    }
}

function Show-JobOutput {
    param($Job, [string]$Prefix)

    if ($null -eq $Job) {
        return
    }
    Receive-Job -Job $Job -ErrorAction SilentlyContinue | ForEach-Object {
        Write-Host "[$Prefix] $_"
    }
}

function Stop-OwnedJob {
    param($Job)

    if ($null -eq $Job) {
        return
    }
    Stop-Job -Job $Job -ErrorAction SilentlyContinue
    Remove-Job -Job $Job -Force -ErrorAction SilentlyContinue
}

try {
    $Host.UI.RawUI.WindowTitle = "Surviv.io Web Admin Launcher"
    Write-Host ""
    Write-Host "  SURVIV.IO WEB ADMIN LAUNCHER" -ForegroundColor Green
    Write-Host "  ----------------------------" -ForegroundColor DarkGray

    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
        throw "Node.js was not found. Install Node.js 20 or newer first."
    }
    if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
        throw "npm.cmd was not found. Check the Node.js installation."
    }

    $nodeMajor = [int](& node.exe -p "process.versions.node.split('.')[0]")
    if ($nodeMajor -lt 20) {
        throw "Node.js 20 or newer is required."
    }

    $serverDirectory = Join-Path $projectRoot "server"
    $clientDirectory = Join-Path $projectRoot "client"
    Install-DependenciesIfMissing -Directory $serverDirectory -Label "server"
    Install-DependenciesIfMissing -Directory $clientDirectory -Label "client"

    if (Test-Port -Port 8001) {
        Write-Host "[OK] Server port 8001 is already running." -ForegroundColor DarkGreen
    }
    else {
        Write-Host "[1/2] Starting the game server..."
        $serverJob = Start-Job -Name "SurvivServer" -ArgumentList $serverDirectory -ScriptBlock {
            param($Directory)
            Set-Location -LiteralPath $Directory
            & npm.cmd run dev
            if ($LASTEXITCODE -ne 0) {
                throw "Server exited with code $LASTEXITCODE"
            }
        }
    }

    if (Test-Port -Port 3000) {
        Write-Host "[OK] Client port 3000 is already running." -ForegroundColor DarkGreen
    }
    else {
        Write-Host "[2/2] Starting the web client..."
        $clientJob = Start-Job -Name "SurvivClient" -ArgumentList $clientDirectory -ScriptBlock {
            param($Directory)
            Set-Location -LiteralPath $Directory
            & npm.cmd run dev
            if ($LASTEXITCODE -ne 0) {
                throw "Client exited with code $LASTEXITCODE"
            }
        }
    }

    Write-Host "Waiting for both services..."
    $serverReady = $false
    $clientReady = $false
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        Show-JobOutput -Job $serverJob -Prefix "server"
        Show-JobOutput -Job $clientJob -Prefix "client"

        if ($serverJob -and $serverJob.State -in @("Completed", "Failed", "Stopped")) {
            throw "The server stopped before port 8001 became ready."
        }
        if ($clientJob -and $clientJob.State -in @("Completed", "Failed", "Stopped")) {
            throw "The client stopped before port 3000 became ready."
        }

        $serverReady = Test-Port -Port 8001
        $clientReady = Test-Port -Port 3000
        if ($serverReady -and $clientReady) {
            break
        }
        Start-Sleep -Milliseconds 500
    }

    if (-not $serverReady -or -not $clientReady) {
        throw "Startup timed out. Server 8001: $serverReady; Client 3000: $clientReady"
    }

    Write-Host ""
    Write-Host "[OK] Web admin is ready." -ForegroundColor Green
    Write-Host "     http://localhost:3000/admin/"
    Write-Host ""
    Write-Host "Keep this window open. Close it or press Ctrl+C to stop owned services." -ForegroundColor Cyan
    if (-not $NoBrowser) {
        Start-Process "http://localhost:3000/admin/"
    }

    if ($ExitAfterReady) {
        $apiCheck = Invoke-WebRequest -Uri "http://127.0.0.1:8001/admin-api/status" -UseBasicParsing -TimeoutSec 5
        $webCheck = Invoke-WebRequest -Uri "http://127.0.0.1:3000/admin/" -UseBasicParsing -TimeoutSec 5
        if ($apiCheck.StatusCode -ne 200 -or $webCheck.StatusCode -ne 200) {
            throw "Launcher self-test received an unexpected HTTP status."
        }
        Write-Host "[OK] Launcher self-test passed." -ForegroundColor Green
    }
    else {
        Write-Host ""
        $null = Read-Host "SUCCESS - Web admin is running. Press Enter to stop all owned services"
    }
}
catch {
    $exitCode = 1
    Write-Host ""
    Write-Host "STARTUP ERROR: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Check the messages above for details." -ForegroundColor Yellow
}
finally {
    Stop-OwnedJob -Job $clientJob
    Stop-OwnedJob -Job $serverJob
}

if ($exitCode -ne 0 -and -not $ExitAfterReady) {
    Write-Host ""
    $null = Read-Host "Press Enter to close"
}
if ($ExitAfterReady) {
    exit $exitCode
}
