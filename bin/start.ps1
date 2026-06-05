# bin/start.ps1 — Windows PowerShell launcher for the AI Design Harness TUI.
#
# Why a wrapper?
# --------------
# OpenCode's documented `{env:VAR}` substitution does NOT reliably run on
# every field across versions (notably observed: `agent.<name>.model` on
# OpenCode 1.15.5 leaks the literal placeholder through to the model
# resolver, producing "Model not found: {env:DESIGN_LLM_BUILDER_MODEL}/.").
# This script:
#   1. Loads .env into the process environment.
#   2. Invokes `bin/resolve-config.mjs` to pre-substitute every `{env:VAR}`
#      and `{file:...}` placeholder in opencode.json against process.env.
#   3. Sets `OPENCODE_CONFIG_CONTENT` to the resolved JSON (OpenCode's
#      highest non-managed config-source priority).
#   4. Exec's opencode.
$ErrorActionPreference = "Stop"

$ProjectRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $ProjectRoot

$EnvFile = Join-Path $ProjectRoot ".env"
if (Test-Path $EnvFile) {
    Get-Content $EnvFile | ForEach-Object {
        $line = $_.Trim()
        if ($line -eq "" -or $line.StartsWith("#")) { return }
        $eq = $line.IndexOf("=")
        if ($eq -lt 1) { return }
        $name = $line.Substring(0, $eq).Trim()
        $value = $line.Substring($eq + 1).Trim().Trim('"').Trim("'")
        [Environment]::SetEnvironmentVariable($name, $value, "Process")
    }
    Write-Host "[start.ps1] Loaded .env from $ProjectRoot"
} else {
    Write-Host "[start.ps1] No .env file found — relying on shell-exported vars."
}

foreach ($var in "DESIGN_LLM_BUILDER_MODEL", "DESIGN_LLM_VERIFIER_MODEL") {
    if (-not [Environment]::GetEnvironmentVariable($var, "Process")) {
        Write-Error "[start.ps1] $var is empty. See .env.example."
        exit 2
    }
}

# Only enforce DESIGN_LLM_BASE_URL when *this* project's opencode.json
# declares the design_harness provider AND a model references it.
$builder = [Environment]::GetEnvironmentVariable("DESIGN_LLM_BUILDER_MODEL", "Process")
$verifier = [Environment]::GetEnvironmentVariable("DESIGN_LLM_VERIFIER_MODEL", "Process")
if ($builder.StartsWith("design_harness/") -or $verifier.StartsWith("design_harness/")) {
    $opencodeJson = Join-Path $ProjectRoot "opencode.json"
    if ((Test-Path $opencodeJson) -and ((Get-Content -Raw $opencodeJson) -match '"design_harness"')) {
        if (-not [Environment]::GetEnvironmentVariable("DESIGN_LLM_BASE_URL", "Process")) {
            Write-Error "[start.ps1] a model is set to design_harness/* and opencode.json declares the provider, but DESIGN_LLM_BASE_URL is empty. See .env.example Setup A/C."
            exit 2
        }
    }
}

# Pre-resolve opencode.json placeholders via the Node helper.
$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) {
    Write-Error "[start.ps1] 'node' not found on PATH. Install Node 20+ and retry."
    exit 2
}

$resolverPath = Join-Path $ProjectRoot "bin/resolve-config.mjs"
$resolved = & node $resolverPath
if (-not $resolved) {
    Write-Error "[start.ps1] resolve-config.mjs produced empty output. Aborting."
    exit 2
}
[Environment]::SetEnvironmentVariable("OPENCODE_CONFIG_CONTENT", $resolved, "Process")
Write-Host "[start.ps1] Pre-resolved opencode.json → OPENCODE_CONFIG_CONTENT ($($resolved.Length) bytes)"

& opencode @args
