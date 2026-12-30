<#
.SYNOPSIS
"Done when" test for Milestone 1: offline builds, a networked build and expected failures.
#>
[CmdletBinding()]
param(
    [switch]$AcceptAndroidSdkLicense,
    [string]$Runtime = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$build = Join-Path $root "scripts/build-apk.ps1"
$temp = Join-Path ([IO.Path]::GetTempPath()) ("apkf-test-" + [guid]::NewGuid().ToString("N"))
$script:failures = 0

function Test-Build([string]$Label, [int]$Expected, [hashtable]$Params) {
    Write-Host "`n=== $Label (expect exit $Expected)"
    & $build @Params -Runtime $Runtime -AcceptAndroidSdkLicense:$AcceptAndroidSdkLicense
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
    $o2 = Join-Path $temp "o2"
    Test-Build "compile error" 65 @{ Project = $broken; Out = $o2 }
    if (-not (Select-String -Path (Join-Path $o2 "build.log") -SimpleMatch "compileDebugJavaWithJavac FAILED" -Quiet)) {
        Write-Host "FAIL: the build failed, but not at Java compilation"
        $script:failures++
    }

    $extra = Join-Path $temp "extra"
    Copy-Item -Recurse (Join-Path $root "samples/hello-java") $extra
    Add-Content (Join-Path $extra "app/build.gradle.kts") 'dependencies { implementation("com.google.code.gson:gson:2.13.1") }'
    Test-Build "uncached dependency, no network" 65 @{ Project = $extra; Out = (Join-Path $temp "o4") }
    Test-Build "uncached dependency, registries only" 0 @{ Project = $extra; Out = (Join-Path $temp "o5"); UseRegistries = $true }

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
