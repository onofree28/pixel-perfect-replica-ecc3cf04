$ErrorActionPreference = 'Stop'

$desktopRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$outputRoot = Join-Path $desktopRoot 'installer-br'
$latestName = 'Lovable-Chat-Assistant-Desktop-Setup.exe'
$latestPath = Join-Path $outputRoot $latestName

if (-not (Test-Path -LiteralPath $outputRoot -PathType Container)) {
  throw "A pasta de saída do instalador não existe: $outputRoot"
}

$versioned = Get-ChildItem -LiteralPath $outputRoot -File -Filter 'Lovable-Chat-Assistant-Desktop-Setup-*.exe' |
  Where-Object { $_.Name -match '^Lovable-Chat-Assistant-Desktop-Setup-\d+(\.\d+)*\.exe$' } |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

if (-not $versioned) {
  throw 'O electron-builder não gerou um novo instalador versionado.'
}

if ($versioned.FullName -ne $latestPath) {
  Move-Item -LiteralPath $versioned.FullName -Destination $latestPath -Force
}

foreach ($item in Get-ChildItem -LiteralPath $outputRoot -Force) {
  if ($item.FullName -ne $latestPath) {
    $resolvedItem = (Resolve-Path -LiteralPath $item.FullName).Path
    if (-not $resolvedItem.StartsWith($outputRoot, [StringComparison]::OrdinalIgnoreCase)) {
      throw "Caminho inesperado ao limpar artefatos: $resolvedItem"
    }
    Remove-Item -LiteralPath $resolvedItem -Recurse -Force
  }
}

# These are legacy electron-builder output folders. The active output is installer-br.
foreach ($legacyName in @('installer', 'installer-output', 'installer-ptbr')) {
  $legacyPath = Join-Path $desktopRoot $legacyName
  if (Test-Path -LiteralPath $legacyPath -PathType Container) {
    $resolvedLegacy = (Resolve-Path -LiteralPath $legacyPath).Path
    if (-not $resolvedLegacy.StartsWith($desktopRoot, [StringComparison]::OrdinalIgnoreCase)) {
      throw "Caminho inesperado ao limpar instaladores antigos: $resolvedLegacy"
    }
    Remove-Item -LiteralPath $resolvedLegacy -Recurse -Force
  }
}

Write-Output "Instalador mais recente preservado em: $latestPath"
