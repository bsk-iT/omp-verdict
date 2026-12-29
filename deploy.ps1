param(
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

$src = $PSScriptRoot
$dst = Join-Path (Join-Path $HOME '.omp') 'agent'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not (Test-Path $dst)) { Write-Error "Destino nao encontrado: $dst (rode o omp uma vez)"; exit 1 }

$extDir = Join-Path $dst 'extensions'
$agentDir = Join-Path $dst 'agents'

if ($DryRun) {
    Write-Host '[dry-run] copiaria: extensions\verdict.ts -> extensions\'
    Write-Host '[dry-run] copiaria: extensions\lib\project.ts -> extensions\lib\'
    Write-Host '[dry-run] copiaria: extensions\lib\authorship.ts -> extensions\lib\'
    Write-Host '[dry-run] copiaria: agents\verifier.md -> agents\'
} else {
    New-Item -ItemType Directory -Force -Path $extDir | Out-Null
    New-Item -ItemType Directory -Force -Path $agentDir | Out-Null

    $libDir = Join-Path $extDir 'lib'
    New-Item -ItemType Directory -Force -Path $libDir | Out-Null
    foreach ($module in @('project.ts', 'authorship.ts')) {
        $target = Join-Path $libDir $module
        if (Test-Path $target) { Copy-Item $target "$target.bak-$stamp" }
        Copy-Item (Join-Path $src "extensions\lib\$module") $target -Force
        Write-Host "ok: extensions\lib\$module"
    }

    $extTarget = Join-Path $extDir 'verdict.ts'
    if (Test-Path $extTarget) { Copy-Item $extTarget "$extTarget.bak-$stamp" }
    Copy-Item (Join-Path $src 'extensions\verdict.ts') $extTarget -Force
    Write-Host 'ok: extensions\verdict.ts'

    $agentTarget = Join-Path $agentDir 'verifier.md'
    if (Test-Path $agentTarget) { Copy-Item $agentTarget "$agentTarget.bak-$stamp" }
    Copy-Item (Join-Path $src 'agents\verifier.md') $agentTarget -Force
    Write-Host 'ok: agents\verifier.md'
}

# Papel do verificador precisa existir em config.yml e vir de outra familia de modelo.
$config = Join-Path $dst 'config.yml'
if (-not (Test-Path $config)) {
    Write-Warning "config.yml nao encontrado em $dst"
} elseif (-not (Select-String -Path $config -Pattern '^\s+verifier:' -Quiet)) {
    Write-Warning 'modelRoles.verifier ausente em config.yml — adicione:'
    Write-Warning '  modelRoles:'
    Write-Warning '    verifier: anthropic/claude-opus-5:high'
} else {
    Write-Host 'ok: modelRoles.verifier presente'
}

if ($DryRun) {
    Write-Host '[dry-run] nada foi copiado'
} else {
    Write-Host "Deploy concluido. Backups: *.bak-$stamp"
    Write-Host 'Reinicie o omp e rode /verdict status.'
}
