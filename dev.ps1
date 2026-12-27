# Start the desktop client using the current user's Rust toolchain.
$ErrorActionPreference = 'Stop'
if (-not (Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path "$HOME\.cargo\bin\cargo.exe")) {
    $env:Path = "$HOME\.cargo\bin;$env:Path"
}
Push-Location (Join-Path $PSScriptRoot 'apps/desktop')
try {
    pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw 'Failed to install desktop dependencies.' }
    pnpm desktop
    if ($LASTEXITCODE -ne 0) { throw 'Failed to start termium.' }
} finally {
    Pop-Location
}
