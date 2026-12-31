<#
.SYNOPSIS
Attacks the sandbox from inside real Gradle builds and checks that each one fails.
.EXAMPLE
.\tests\milestone2.ps1 -AcceptAndroidSdkLicense
#>
[CmdletBinding()]
param(
    [switch]$AcceptAndroidSdkLicense,
    [string]$Runtime = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$build = Join-Path $root "scripts/build-apk.ps1"
$temp = Join-Path ([IO.Path]::GetTempPath()) ("apkf-attack-" + [guid]::NewGuid().ToString("N"))
$script:failures = 0

function Fail([string]$Message) {
    Write-Host "FAIL: $Message"
    $script:failures++
}

function New-Attack([string]$Attack) {
    $dir = (New-Item -ItemType Directory -Force (Join-Path $temp $Attack)).FullName
    Copy-Item (Join-Path $PSScriptRoot "attacks/settings.gradle"), (Join-Path $PSScriptRoot "attacks/lib.sh") $dir
    Copy-Item (Join-Path $PSScriptRoot "attacks/$Attack.sh") (Join-Path $dir "attack.sh")
    return $dir
}

function Invoke-Attack([string]$Attack, [string]$Dir, [int[]]$Expected, [hashtable]$Params = @{}) {
    Write-Host "`n=== attack: $Attack"
    $out = Join-Path $temp "$Attack-out"
    & $build -Project $Dir -Out $out -Runtime $Runtime -Quiet -AcceptAndroidSdkLicense:$AcceptAndroidSdkLicense @Params | Out-Host
    $actual = $LASTEXITCODE
    if ($Expected -notcontains $actual) {
        Fail "$Attack exited $actual, expected $($Expected -join ' or ')"
        Get-Content (Join-Path $out "build.log") -Tail 30 -ErrorAction SilentlyContinue | Out-Host
    }
    $log = Join-Path $out "build.log"
    if (-not (Test-Path $log)) { Fail "$Attack left no build log"; return @() }
    $lines = @(Get-Content $log)
    $lines | Where-Object { $_ -match '^(RESULT|INFO) ' } | Out-Host
    $lines | Where-Object { $_ -match '^RESULT \S+ (BREACH|BROKEN)' } | ForEach-Object { Fail "$Attack -> $_" }
    return $lines
}

function Assert-Results([string[]]$Lines, [int]$Count, [string]$Attack) {
    $found = @($Lines | Where-Object { $_ -match '^RESULT \S+ (BLOCKED|ALLOWED)' }).Count
    if ($found -ne $Count) { Fail "$Attack reported $found passing results, expected $Count" }
}

try {
    $lines = Invoke-Attack "isolation" (New-Attack "isolation") 65
    Assert-Results $lines 10 "isolation"

    $lines = Invoke-Attack "network-off" (New-Attack "network-off") 65
    Assert-Results $lines 3 "network-off"

    # A service listening on the host, which the build must not be able to reach.
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Any, 0)
    $listener.Start()
    try {
        $port = $listener.LocalEndpoint.Port
        $dir = New-Attack "network-registries"
        [IO.File]::WriteAllText((Join-Path $dir "host-port"), "$port")
        $lines = Invoke-Attack "network-registries" $dir 65 @{ UseRegistries = $true }
        Assert-Results $lines 9 "network-registries"
        if ($IsLinux) {
            # Control: an ordinary container can reach that service.
            docker run --rm --entrypoint timeout apk-foundry/android-builder:m5 5 bash -c "exec 3<>/dev/tcp/172.17.0.1/$port"
            if ($LASTEXITCODE -ne 0) { Fail "host service control: an ordinary container could not reach it" }
        }
    } finally {
        $listener.Stop()
    }

    $small = @{ WorkSize = "256m"; HomeSize = "512m" }
    $lines = Invoke-Attack "disk" (New-Attack "disk") 65 $small
    Assert-Results $lines 4 "disk"

    $lines = Invoke-Attack "memory" (New-Attack "memory") @(65, 137) @{ Memory = "1g" }

    # The process cap only binds guest processes without gVisor; with it, record the count.
    $expected = if ($Runtime -eq "runsc") { @(65, 70, 124, 137) } else { @(65) }
    $lines = Invoke-Attack "forks" (New-Attack "forks") $expected @{ Pids = 300; TimeoutSeconds = 180 }
    if ($Runtime -ne "runsc") {
        $alive = $lines | ForEach-Object { if ($_ -match '^RESULT forks alive=(\d+)') { [int]$Matches[1] } }
        if (-not $alive -or $alive -gt 300) { Fail "forks: expected at most 300 processes, saw '$alive'" }
    }

    $lines = Invoke-Attack "logflood" (New-Attack "logflood") 65
    $size = (Get-Item (Join-Path $temp "logflood-out/build.log")).Length
    Write-Host "INFO log kept: $([int]($size / 1MB)) MB of about 27 MB written"
    if ($size -gt 11MB) { Fail "log flood was not capped ($size bytes)" }
    if (-not ($lines -match '^RESULT logflood END')) { Fail "log flood: the newest lines were lost" }

    $lines = Invoke-Attack "timeout" (New-Attack "timeout") 124 @{ TimeoutSeconds = 60 }

    # A build that succeeds, but plants a link and an odd name among its outputs.
    Write-Host "`n=== attack: planted artifacts"
    $planted = Join-Path $temp "planted"
    Copy-Item -Recurse (Join-Path $root "samples/hello-java") $planted
    Add-Content (Join-Path $planted "settings.gradle.kts") 'ProcessBuilder("bash", "-c", "ln -s /etc/passwd /out/passwd.apk; echo x > ''/out/..evil name.apk''").start().waitFor()'
    $out = Join-Path $temp "planted-out"
    & $build -Project $planted -Out $out -Runtime $Runtime -Quiet | Out-Host
    if ($LASTEXITCODE -ne 0) { Fail "planted artifacts: the build failed" }
    $names = @(Get-ChildItem -Force $out | ForEach-Object Name | Sort-Object)
    Write-Host "INFO collected: $($names -join ', ')"
    if (($names -join ',') -ne "app-debug.apk,build.log,SHA256SUMS") { Fail "unexpected files were collected" }

    Write-Host "`n=== leftovers"
    $leftovers = @(docker ps -aq --filter "name=apkf-") + @(docker network ls -q --filter "name=apkf-")
    if ($leftovers.Count -gt 0) { Fail "containers or networks were left behind" }
} finally {
    if (Test-Path $temp) { Remove-Item -Recurse -Force $temp }
}

if ($script:failures -gt 0) {
    Write-Host "`n$($script:failures) check(s) failed"
    exit 1
}
Write-Host "`nMilestone 2: all attacks were contained"
exit 0
