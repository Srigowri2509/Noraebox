param(
    [string]$NoreboxRoot = "C:\Users\chava\React_Projects\Norebox"
)

$ErrorActionPreference = "Stop"
$expectedRoot = [System.IO.Path]::GetFullPath("C:\Users\chava\React_Projects\Norebox")
$resolvedRoot = [System.IO.Path]::GetFullPath($NoreboxRoot)
if ($resolvedRoot -ne $expectedRoot) {
    throw "Refusing to edit unexpected target: $resolvedRoot"
}

$integrationRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$tabletSource = Join-Path $integrationRoot "tablet"
$tabletTarget = Join-Path $resolvedRoot "tablet-app\src\scoring"
$homePath = Join-Path $resolvedRoot "tablet-app\src\screens\Home.jsx"
$manifestPath = Join-Path $resolvedRoot "tablet-app\android\app\src\main\AndroidManifest.xml"

foreach ($required in @(
    (Join-Path $tabletSource "useKaraokeScoring.js"),
    (Join-Path $tabletSource "ScoringPanel.jsx"),
    $homePath,
    $manifestPath
)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Required file does not exist: $required"
    }
}

New-Item -ItemType Directory -Force -Path $tabletTarget | Out-Null
Copy-Item -LiteralPath (Join-Path $tabletSource "useKaraokeScoring.js") -Destination (Join-Path $tabletTarget "useKaraokeScoring.js") -Force
Copy-Item -LiteralPath (Join-Path $tabletSource "ScoringPanel.jsx") -Destination (Join-Path $tabletTarget "ScoringPanel.jsx") -Force

$utf8 = New-Object System.Text.UTF8Encoding($false)
$homeSource = [System.IO.File]::ReadAllText($homePath)
if ($homeSource -notmatch 'import ScoringPanel from "\.\./scoring/ScoringPanel\.jsx";') {
    $anchor = 'import FoodOrderModal from "../components/FoodOrderModal.jsx";'
    if (-not $homeSource.Contains($anchor)) { throw "Home.jsx import anchor not found" }
    $homeSource = $homeSource.Replace($anchor, "$anchor`r`nimport ScoringPanel from `"../scoring/ScoringPanel.jsx`";")
}
if ($homeSource -notmatch '<ScoringPanel roomId=\{currentRoomId\} />') {
    $anchor = '      <Header onOrderFood={openFoodOrder} />'
    if (-not $homeSource.Contains($anchor)) { throw "Home.jsx render anchor not found" }
    $homeSource = $homeSource.Replace($anchor, "$anchor`r`n      <ScoringPanel roomId={currentRoomId} />")
}
[System.IO.File]::WriteAllText($homePath, $homeSource, $utf8)

$manifest = [System.IO.File]::ReadAllText($manifestPath)
$permission = '    <uses-permission android:name="android.permission.RECORD_AUDIO" />'
if (-not $manifest.Contains('android.permission.RECORD_AUDIO')) {
    $anchor = '    <uses-permission android:name="android.permission.INTERNET" />'
    if (-not $manifest.Contains($anchor)) { throw "AndroidManifest.xml permission anchor not found" }
    $manifest = $manifest.Replace($anchor, "$permission`r`n$anchor")
    [System.IO.File]::WriteAllText($manifestPath, $manifest, $utf8)
}

Write-Output "Applied Noraebox tablet scoring integration to $resolvedRoot"
