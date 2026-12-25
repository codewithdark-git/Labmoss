# Installs the latest Labmoss release for the current user (no administrator rights needed):
#   irm https://raw.githubusercontent.com/codewithdark-git/Labmoss/main/install.ps1 | iex
# It downloads the installer from the GitHub release and runs it only if its SHA-256 is the one GitHub lists.
param([switch]$DownloadOnly)

function Install-Labmoss([bool]$DownloadOnly) {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $release = Invoke-RestMethod 'https://api.github.com/repos/codewithdark-git/Labmoss/releases/latest' -Headers @{ 'User-Agent' = 'labmoss-install' }
    $asset = $release.assets | Where-Object { $_.name -like 'Labmoss_*_x64-setup.exe' } | Select-Object -First 1
    if (-not $asset) { throw 'The latest release has no Windows installer yet. Try again in a few minutes.' }
    if ($asset.digest -notmatch '^sha256:([0-9a-f]{64})$') { throw 'GitHub lists no checksum for the installer, so it was not downloaded.' }
    $expected = $Matches[1]

    $dir = Join-Path ([IO.Path]::GetTempPath()) ('labmoss-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory $dir | Out-Null
    $file = Join-Path $dir 'Labmoss-setup.exe'
    try {
        Write-Host "Downloading Labmoss $($release.tag_name) ($([math]::Round($asset.size / 1MB, 1)) MB)..."
        Invoke-WebRequest $asset.browser_download_url -OutFile $file -UseBasicParsing
        $actual = (Get-FileHash $file -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) { throw "The download does not match GitHub's checksum, so it was not run." }
        Write-Host 'Checksum matches.'
        if ($DownloadOnly) { return }
        $setup = Start-Process $file -PassThru -Wait
        if ($setup.ExitCode -ne 0) { throw "The installer was cancelled or failed (code $($setup.ExitCode))." }
        Write-Host 'Labmoss is installed. Open it from the Start menu.'
    } finally {
        Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Install-Labmoss $DownloadOnly.IsPresent
