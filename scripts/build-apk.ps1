<#
.SYNOPSIS
Builds an APK from an Android/Gradle or Expo project inside a sandboxed container.
.DESCRIPTION
The build has no network unless -UseRegistries is given, which routes it through
a proxy that only reaches package registries. -Runtime runsc adds gVisor.
Expo projects use a second, larger image, need -UseRegistries, and are always release
builds. Their memory, size and time limits are higher unless you pass your own.
Exit codes: 0 ok, 2 setup problem, 64 unbuildable input, 65 build failed,
70 the sandbox itself died, 124 timed out, 130 cancelled, 137 out of memory.
-JobName and -CancelFile let a supervisor find the containers and stop the build.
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
    [int]$Pids = 1024,
    [string]$WorkSize = "1g",
    [string]$HomeSize = "2g",
    [Alias("AllowNetwork")][switch]$UseRegistries,
    [string]$Runtime = "",
    [switch]$Quiet,
    [ValidatePattern('^apkf-[a-z0-9]+$')][string]$JobName,
    [ValidateSet("debug", "release")][string]$Variant = "debug",
    [string]$CancelFile = "",
    [switch]$AcceptAndroidSdkLicense,
    [switch]$Rebuild,
    [string]$Image = "apk-foundry/android-builder:m5",
    [string]$ExpoImage = "apk-foundry/expo-builder:m5",
    [string]$FletImage = "apk-foundry/flet-builder:m5",
    [string]$ProxyImage = "apk-foundry/egress-proxy:m5"
)

$ErrorActionPreference = "Stop"

function Stop-Setup([string]$Message) {
    Write-Host "error: $Message"
    exit 2
}

# Binary-safe copy: PowerShell's own redirection re-encodes the bytes on some hosts.
# The caller validates both names, so neither can contain spaces or quotes.
function Copy-ContainerFile([string]$Container, [string]$Source, [string]$Target) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = (Get-Command docker -CommandType Application | Select-Object -First 1).Source
    $info.Arguments = "exec $Container cat $Source"
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $process = [System.Diagnostics.Process]::Start($info)
    $stream = [System.IO.File]::Create($Target)
    try { $process.StandardOutput.BaseStream.CopyTo($stream) } finally { $stream.Dispose() }
    $process.WaitForExit()
    return $process.ExitCode
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Stop-Setup "Docker is not installed." }
$engine = docker version --format '{{.Server.Version}}'
if ($LASTEXITCODE -ne 0) { Stop-Setup "Docker is not running. Start Docker Desktop." }
if ($UseRegistries -and [int]($engine.Split('.')[0]) -lt 28) {
    Stop-Setup "-UseRegistries needs Docker Engine 28 or newer (found $engine)."
}

if (-not (Test-Path -LiteralPath $Project -PathType Container)) { Stop-Setup "Project folder not found: $Project" }
$projectPath = (Resolve-Path -LiteralPath $Project).Path
if ($projectPath.Contains(",")) { Stop-Setup "The project path must not contain a comma." }

$expo = $false
$tmpSize = "512m"
$packageJson = Join-Path $projectPath "package.json"
if (-not (Test-Path -LiteralPath (Join-Path $projectPath "settings.gradle")) -and
    -not (Test-Path -LiteralPath (Join-Path $projectPath "settings.gradle.kts")) -and
    (Test-Path -LiteralPath $packageJson)) {
    # An unreadable file is left for the build to reject.
    try { $expo = [bool](Get-Content -LiteralPath $packageJson -Raw | ConvertFrom-Json).dependencies.expo } catch { }
}
$flet = $false
if (-not $expo -and
    -not (Test-Path -LiteralPath (Join-Path $projectPath "settings.gradle")) -and
    -not (Test-Path -LiteralPath (Join-Path $projectPath "settings.gradle.kts"))) {
    foreach ($name in "pyproject.toml", "requirements.txt") {
        $file = Join-Path $projectPath $name
        if ((Test-Path -LiteralPath $file) -and
            (Select-String -LiteralPath $file -Pattern '(^|["''\s])flet([^a-z0-9_-]|$)' -Quiet)) { $flet = $true }
    }
}
if ($expo -or $flet) {
    $tmpSize = "1g"
    if (-not $UseRegistries) { Stop-Setup "Expo and Flet projects need -UseRegistries, because packages are downloaded during the build." }
    $limits = docker info --format '{{.NCPU}} {{.MemTotal}}'
    $hostCpus = [int]"$limits".Split(' ')[0]
    $hostGb = [math]::Round([long]"$limits".Split(' ')[1] / 1GB, 1)
    $needGb = if ($flet) { 12 } else { 10 }
    if (-not $PSBoundParameters.ContainsKey("Memory")) { $Memory = "${needGb}g" }
    if (-not $PSBoundParameters.ContainsKey("Cpus")) { $Cpus = [math]::Min(4, $hostCpus) }
    if (-not $PSBoundParameters.ContainsKey("Pids")) { $Pids = 4096 }
    if (-not $PSBoundParameters.ContainsKey("WorkSize")) { $WorkSize = "4g" }
    if (-not $PSBoundParameters.ContainsKey("HomeSize")) { $HomeSize = if ($flet) { "6g" } else { "4g" } }
    if (-not $PSBoundParameters.ContainsKey("TimeoutSeconds")) { $TimeoutSeconds = 2400 }
    if ($hostGb -lt $needGb) {
        Write-Host "warning: Docker has $hostGb GB of memory. This build may run out; give it $needGb GB or more."
    }
}

if ($Rebuild -or -not (docker images -q $Image)) {
    if (-not $AcceptAndroidSdkLicense) {
        Stop-Setup "Building the image needs -AcceptAndroidSdkLicense (terms: https://developer.android.com/studio/terms)."
    }
    Write-Host "Building $Image (first run downloads several GB)..."
    docker build --build-arg ACCEPT_ANDROID_SDK_LICENSE=yes -t $Image (Join-Path $PSScriptRoot "../docker")
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Image build failed." }
}
if ($expo -and ($Rebuild -or -not (docker images -q $ExpoImage))) {
    if (-not $AcceptAndroidSdkLicense) {
        Stop-Setup ("missing image $ExpoImage. Build it once: .\scripts\build-apk.ps1 -Project .\samples\hello-expo " +
            "-UseRegistries -AcceptAndroidSdkLicense")
    }
    Write-Host "Building $ExpoImage (several more GB; this takes a while)..."
    $sample = Join-Path $PSScriptRoot "../samples/hello-expo"
    docker build --build-arg "BASE=$Image" --build-context "sample=$sample" -t $ExpoImage `
        -f (Join-Path $PSScriptRoot "../docker/expo.Dockerfile") (Join-Path $PSScriptRoot "../docker")
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Expo image build failed." }
}
if ($flet -and ($Rebuild -or -not (docker images -q $FletImage))) {
    if (-not $AcceptAndroidSdkLicense) {
        Stop-Setup ("missing image $FletImage. Build it once: .\scripts\build-apk.ps1 -Project .\samples\hello-flet " +
            "-UseRegistries -AcceptAndroidSdkLicense")
    }
    Write-Host "Building $FletImage (many GB; this takes a long while)..."
    $sample = Join-Path $PSScriptRoot "../samples/hello-flet"
    docker build --build-arg "BASE=$Image" --build-context "sample=$sample" -t $FletImage `
        -f (Join-Path $PSScriptRoot "../docker/flet.Dockerfile") (Join-Path $PSScriptRoot "../docker")
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Flet image build failed." }
}
if ($UseRegistries -and ($Rebuild -or -not (docker images -q $ProxyImage))) {
    docker build -t $ProxyImage (Join-Path $PSScriptRoot "../docker/proxy")
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Proxy image build failed." }
}

$outPath = (New-Item -ItemType Directory -Force -Path $Out).FullName
$name = if ($JobName) { $JobName } else { "apkf-" + [guid]::NewGuid().ToString("N").Substring(0, 12) }
$net = "$name-net"
$external = "$name-ext"
$proxy = "$name-proxy"
$owned = "rw,nosuid,nodev,uid=10001,gid=10001,mode=0700"

$dockerArgs = @(
    "create", "--name", $name, "--init",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", $Memory, "--memory-swap", $Memory, "--cpus", "$Cpus", "--pids-limit", "$Pids",
    "--ulimit", "nofile=4096:4096",
    "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=1",
    "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=$tmpSize",
    "--tmpfs", "/work:$owned,exec,size=$WorkSize",
    "--tmpfs", "/home/builder:$owned,exec,size=$HomeSize",
    "--tmpfs", "/out:$owned,noexec,size=512m",
    "--mount", "type=bind,src=$projectPath,dst=/input,readonly",
    "-e", "HOLD=1", "-e", "VARIANT=$Variant", "-e", "CPUS=$Cpus"
)
if ($Runtime) { $dockerArgs += @("--runtime", $Runtime) }
if ($Runtime -ne "runsc") {
    Write-Host "warning: running without gVisor. Only build code you trust."
}

$timedOut = $false
$cancelled = $false
$code = 2
$logs = $null
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    if ($UseRegistries) {
        # One private network and one proxy per build, so builds cannot see each other.
        docker network create --internal -o com.docker.network.bridge.gateway_mode_ipv4=isolated $net | Out-Null
        if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not create the build network." }
        docker network create $external | Out-Null
        # Python and pub registries are only opened for Flet builds.
        $squid = if ($flet) { "/etc/squid/squid-flet.conf" } else { "/etc/squid/squid.conf" }
        docker run -d --name $proxy --network $external --read-only --cap-drop ALL `
            --security-opt no-new-privileges --memory 256m --pids-limit 128 --ulimit nofile=4096:4096 `
            --tmpfs "/tmp:rw,nosuid,nodev,size=64m,mode=1777" $ProxyImage -N -f $squid | Out-Null
        if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not start the proxy." }
        docker network connect $net $proxy
        if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not attach the proxy." }

        $ready = $null
        for ($i = 0; $i -lt 30 -and -not $ready; $i++) {
            Start-Sleep -Milliseconds 500
            $ready = docker exec $proxy bash -c 'exec 2>/dev/null; echo > /dev/tcp/127.0.0.1/3128 && echo ready'
        }
        if (-not $ready) { docker logs $proxy; Stop-Setup "The proxy did not become ready." }

        # By IP address: Docker's DNS does not work inside gVisor.
        $info = docker inspect $proxy | ConvertFrom-Json
        $proxyIp = $info[0].NetworkSettings.Networks.$net.IPAddress
        $dockerArgs += @("--network", $net, "-e", "OFFLINE=0", "-e", "PROXY_HOST=$proxyIp")
    } else {
        $dockerArgs += @("--network", "none")
    }
    $dockerArgs += if ($flet) { $FletImage } elseif ($expo) { $ExpoImage } else { $Image }

    docker @dockerArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not create the build container." }
    docker start $name | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not start the build container." }

    if (-not $Quiet) {
        $logs = Start-Process docker -ArgumentList "logs", "-f", $name -NoNewWindow -PassThru
    }

    # The timeout is enforced from the host, where the build cannot interfere with it.
    $status = $null
    while ((docker inspect -f '{{.State.Running}}' $name) -eq "true") {
        $status = docker exec $name sh -c 'cat /tmp/apkf.status 2>/dev/null || true'
        if ($status) { break }
        if ($CancelFile -and (Test-Path -LiteralPath $CancelFile)) {
            docker kill $name | Out-Null
            $cancelled = $true
            break
        }
        if ($clock.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
            docker kill $name | Out-Null
            $timedOut = $true
            break
        }
        Start-Sleep -Seconds 1
    }
    if ($logs) {
        Start-Sleep -Seconds 2
        if (-not $logs.HasExited) { Stop-Process -Id $logs.Id }
    }

    if ($cancelled) {
        $code = 130
    } elseif ($timedOut) {
        $code = 124
    } elseif ($status) {
        # Written from inside the sandbox, so treat it as untrusted text.
        $code = if ("$status" -match '^\d{1,3}$') { [int]"$status" } else { 65 }
    } elseif ((docker inspect -f '{{.State.OOMKilled}}' $name) -eq "true") {
        $code = 137
    } else {
        # The container ended without reporting a result: the sandbox went down with the build.
        $died = [int](docker inspect -f '{{.State.ExitCode}}' $name)
        Write-Host "error: the sandbox died (container exit code $died)"
        $code = if ($died -eq 137) { 137 } else { 70 }
    }

    # Keep the log next to the output, for failed builds too.
    $ErrorActionPreference = "Continue"
    docker logs $name 2>&1 | ForEach-Object { "$_" } | Set-Content -LiteralPath (Join-Path $outPath "build.log")
    $ErrorActionPreference = "Stop"

    if ($code -eq 0) {
        # Take regular files with plain names only: no links, no path tricks.
        $sums = @()
        foreach ($file in @(docker exec $name find /out -maxdepth 1 -type f -name '*.apk' -size -500M)) {
            $leaf = $file -replace '^/out/', ''
            if ($leaf -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$') { continue }
            $target = Join-Path $outPath $leaf
            $exit = Copy-ContainerFile $name "/out/$leaf" $target
            $hash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLower()
            $expected = "$(docker exec $name sha256sum "/out/$leaf")".Split(' ')[0]
            if ($exit -ne 0 -or $hash -ne $expected) { Stop-Setup "Copying $leaf out failed." }
            $sums += "$hash  $leaf"
        }
        if ($sums.Count -eq 0) {
            $code = 65
        } else {
            $sums | Set-Content -LiteralPath (Join-Path $outPath "SHA256SUMS")
        }
    }

    if ($UseRegistries) {
        # What the build asked the proxy for, including refused requests.
        docker exec $proxy cat /tmp/access.log | Set-Content -LiteralPath (Join-Path $outPath "egress.log")
    }
} finally {
    $ErrorActionPreference = "Continue"
    if (docker ps -aq --filter "name=$name") { docker ps -aq --filter "name=$name" | ForEach-Object { docker rm -f -v $_ | Out-Null } }
    if ($UseRegistries) {
        docker network ls -q --filter "name=$name" | ForEach-Object { docker network rm $_ | Out-Null }
    }
    $ErrorActionPreference = "Stop"
}

$seconds = [int]$clock.Elapsed.TotalSeconds
if ($code -eq 0) {
    Write-Host "OK in ${seconds}s. APK in $outPath"
} else {
    Write-Host "FAILED after ${seconds}s (exit code $code). See $(Join-Path $outPath 'build.log')"
}
exit $code
