param(
  [Parameter(Mandatory = $true)]
  [string]$RemoteUrl,

  [string]$Branch = "main"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Push-Location $RepoRoot

try {
  if (-not (Test-Path (Join-Path $RepoRoot ".git"))) {
    throw "Repositorio Git nao inicializado em $RepoRoot."
  }

  $existing = git remote 2>$null
  if ($existing -contains "origin") {
    git remote set-url origin $RemoteUrl
  } else {
    git remote add origin $RemoteUrl
  }

  git branch -M $Branch
  git push -u origin $Branch
  if ($LASTEXITCODE -ne 0) {
    throw "git push falhou com codigo $LASTEXITCODE"
  }

  Write-Host "Repositorio publicado com sucesso em $RemoteUrl (branch $Branch)."
} finally {
  Pop-Location
}
