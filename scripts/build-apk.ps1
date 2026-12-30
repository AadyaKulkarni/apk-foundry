<#
.SYNOPSIS
Builds a debug APK from an Android/Gradle project inside a locked-down container.
.DESCRIPTION
Exit codes: 0 ok, 2 setup problem, 64 unbuildable input, 65 build failed,
124 timed out, 137 out of memory.
.EXAMPLE
.\scripts\build-apk.ps1 -Project .\samples\hello-java -AcceptAndroidSdkLicense
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Project,
    [string]$Out = "out",
    [int]$TimeoutSeconds = 900,
    [string]$Memory = "4g",
    [int]$Cpus = 2,
    [switch]$AllowNetwork,
    [switch]$AcceptAndroidSdkLicense,
    [switch]$Rebuild,
    [string]$Image = "apk-foundry/android-builder:m1"
)

$ErrorActionPreference = "Stop"

function Stop-Setup([string]$Message) {
    Write-Host "error: $Message"
    exit 2
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Stop-Setup "Docker is not installed." }
docker info --format '{{.ServerVersion}}' | Out-Null
if ($LASTEXITCODE -ne 0) { Stop-Setup "Docker is not running. Start Docker Desktop." }

if (-not (Test-Path -LiteralPath $Project -PathType Container)) { Stop-Setup "Project folder not found: $Project" }
$projectPath = (Resolve-Path -LiteralPath $Project).Path

if ($Rebuild -or -not (docker images -q $Image)) {
    if (-not $AcceptAndroidSdkLicense) {
        Stop-Setup "Building the image needs -AcceptAndroidSdkLicense (terms: https://developer.android.com/studio/terms)."
    }
    Write-Host "Building $Image (first run downloads several GB)..."
    docker build --build-arg ACCEPT_ANDROID_SDK_LICENSE=yes -t $Image (Join-Path $PSScriptRoot "../docker")
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Image build failed." }
}

$outPath = (New-Item -ItemType Directory -Force -Path $Out).FullName
$name = "apkf-" + [guid]::NewGuid().ToString("N").Substring(0, 12)

$dockerArgs = @(
    "create", "--name", $name, "--init",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", $Memory, "--memory-swap", $Memory, "--cpus", "$Cpus", "--pids-limit", "1024",
    "--tmpfs", "/tmp:rw,exec,size=1g",
    "--mount", "type=volume,dst=/work",
    "--mount", "type=volume,dst=/home/builder",
    "--mount", "type=volume,dst=/out",
    "--mount", "type=bind,src=$projectPath,dst=/input,readonly"
)
if ($AllowNetwork) {
    Write-Host "warning: network is ON. Only build code you trust until Milestone 2."
    $dockerArgs += @("-e", "OFFLINE=0")
} else {
    $dockerArgs += @("--network", "none")
}
$dockerArgs += $Image

$timedOut = $false
$code = 2
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    docker @dockerArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not create the build container." }
    docker start $name | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not start the build container." }

    $logs = Start-Process docker -ArgumentList "logs", "-f", $name -NoNewWindow -PassThru

    # The timeout is enforced from the host, where the build cannot interfere with it.
    while ((docker inspect -f '{{.State.Running}}' $name) -eq "true") {
        if ($clock.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
            docker kill $name | Out-Null
            $timedOut = $true
            break
        }
        Start-Sleep -Seconds 1
    }
    $logs.WaitForExit(10000) | Out-Null

    # Keep the full log next to the output, for failed builds too.
    $ErrorActionPreference = "Continue"
    docker logs $name 2>&1 | ForEach-Object { "$_" } | Set-Content -LiteralPath (Join-Path $outPath "build.log")
    $ErrorActionPreference = "Stop"

    if ($timedOut) {
        $code = 124
    } elseif ((docker inspect -f '{{.State.OOMKilled}}' $name) -eq "true") {
        $code = 137
    } else {
        $code = [int](docker inspect -f '{{.State.ExitCode}}' $name)
    }

    if ($code -eq 0) {
        docker cp "${name}:/out/." $outPath
        if ($LASTEXITCODE -ne 0) { $code = 2 }
    }
} finally {
    docker rm -f -v $name | Out-Null
}

$seconds = [int]$clock.Elapsed.TotalSeconds
if ($code -eq 0) {
    Write-Host "OK in ${seconds}s. APK in $outPath"
} else {
    Write-Host "FAILED after ${seconds}s (exit code $code)"
}
exit $code
