<#
.SYNOPSIS
"Done when" test for Milestone 1: two good builds and three expected failures.
#>
[CmdletBinding()]
param([switch]$AcceptAndroidSdkLicense)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$build = Join-Path $root "scripts/build-apk.ps1"
$temp = Join-Path ([IO.Path]::GetTempPath()) ("apkf-test-" + [guid]::NewGuid().ToString("N"))
$script:failures = 0

function Test-Build([string]$Label, [int]$Expected, [hashtable]$Params) {
    Write-Host "`n=== $Label (expect exit $Expected)"
    & $build @Params -AcceptAndroidSdkLicense:$AcceptAndroidSdkLicense
    $actual = $LASTEXITCODE
    if ($actual -ne $Expected) {
        Write-Host "FAIL: $Label returned $actual"
        $script:failures++
    }
}

try {
    foreach ($lang in "java", "kotlin") {
        $out = Join-Path $root "out/$lang"
        if (Test-Path $out) { Remove-Item -Recurse -Force $out }
        Test-Build "offline $lang build" 0 @{ Project = (Join-Path $root "samples/hello-$lang"); Out = $out }
        if (-not (Test-Path (Join-Path $out "app-debug.apk"))) {
            Write-Host "FAIL: no APK for $lang"
            $script:failures++
        }
    }

    $empty = (New-Item -ItemType Directory -Force (Join-Path $temp "empty")).FullName
    Test-Build "not a Gradle project" 64 @{ Project = $empty; Out = (Join-Path $temp "o1") }

    $broken = Join-Path $temp "broken"
    Copy-Item -Recurse (Join-Path $root "samples/hello-java") $broken
    Add-Content (Join-Path $broken "app/src/main/java/dev/apkfoundry/hellojava/MainActivity.java") "this is not java"
    Test-Build "compile error" 65 @{ Project = $broken; Out = (Join-Path $temp "o2") }

    Test-Build "timeout" 124 @{ Project = (Join-Path $root "samples/hello-java"); Out = (Join-Path $temp "o3"); TimeoutSeconds = 3 }
} finally {
    if (Test-Path $temp) { Remove-Item -Recurse -Force $temp }
}

if ($script:failures -gt 0) {
    Write-Host "`n$($script:failures) check(s) failed"
    exit 1
}
Write-Host "`nMilestone 1: all checks passed"
exit 0
