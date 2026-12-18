param(
    [string]$NoreboxRoot = "C:\Users\chava\React_Projects\Norebox"
)

$ErrorActionPreference = "Stop"
$expectedRoot = [System.IO.Path]::GetFullPath("C:\Users\chava\React_Projects\Norebox")
$resolvedRoot = [System.IO.Path]::GetFullPath($NoreboxRoot)
if ($resolvedRoot -ne $expectedRoot) { throw "Refusing to edit unexpected target: $resolvedRoot" }

$integrationRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$sourceRoot = Join-Path $integrationRoot "display"
$targetRoot = Join-Path $resolvedRoot "display-app\src\scoring"
$displayPath = Join-Path $resolvedRoot "display-app\src\screens\Display.jsx"
$tvBuildPath = Join-Path $resolvedRoot "display-app\build-tv.cjs"

New-Item -ItemType Directory -Path $targetRoot -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $sourceRoot "useChallengeScore.js") -Destination (Join-Path $targetRoot "useChallengeScore.js") -Force
Copy-Item -LiteralPath (Join-Path $sourceRoot "ScoreOverlay.jsx") -Destination (Join-Path $targetRoot "ScoreOverlay.jsx") -Force

$utf8 = New-Object System.Text.UTF8Encoding($false)
$source = [System.IO.File]::ReadAllText($displayPath)

if ($source -notmatch 'import ScoreOverlay from "\.\./scoring/ScoreOverlay";') {
    $anchor = 'import ExtensionPrompt from "../components/ExtensionPrompt";'
    if (-not $source.Contains($anchor)) { throw "Display import anchor not found" }
    $source = $source.Replace($anchor, "$anchor`r`nimport ScoreOverlay from `"../scoring/ScoreOverlay`";`r`nimport useChallengeScore from `"../scoring/useChallengeScore`";")
}

if ($source -notmatch 'const \{ score: challengeScore, waitForScore \} = useChallengeScore\(roomId\);') {
    $anchor = '  const [extensionPrompt, setExtensionPrompt] = useState(null);'
    if (-not $source.Contains($anchor)) { throw "Display state anchor not found" }
    $source = $source.Replace($anchor, "$anchor`r`n  const { score: challengeScore, waitForScore } = useChallengeScore(roomId);")
}

if ($source -notmatch 'void waitForScore\(endedSongId\);') {
    $anchor = '    // Backend advances the queue and returns the authoritative next song.'
    if (-not $source.Contains($anchor)) { throw "Song-ended anchor not found" }
    $insert = "    const endedSongId = currentSongIdRef.current;`r`n    void waitForScore(endedSongId);`r`n`r`n$anchor"
    $source = $source.Replace($anchor, $insert)
}

$oldDependencies = '  }, [cancelPlayCountQualification, postEnded, transitionUrls, enterSong, goToLogo, roomId, showExtensionNotification]);'
$newDependencies = '  }, [cancelPlayCountQualification, postEnded, transitionUrls, enterSong, goToLogo, roomId, showExtensionNotification, waitForScore]);'
if ($source.Contains($oldDependencies)) { $source = $source.Replace($oldDependencies, $newDependencies) }

if ($source -notmatch '<ScoreOverlay score=\{challengeScore\} />') {
    $anchor = '      {finalSummaryVisible && !extensionPrompt ? <SessionHistoryModal roomId={roomId} finalScreen fallbackSongs={playedSongs} /> : null}'
    if (-not $source.Contains($anchor)) { throw "Display render anchor not found" }
    $source = $source.Replace($anchor, "      <ScoreOverlay score={challengeScore} />`r`n$anchor")
}

[System.IO.File]::WriteAllText($displayPath, $source, $utf8)

$tvBuild = [System.IO.File]::ReadAllText($tvBuildPath)
if ($tvBuild -notmatch 'VITE_SCORING_API_URL:') {
    $anchor = '      VITE_API_URL: process.env.VITE_API_URL || "http://16.112.20.5:8000",'
    if (-not $tvBuild.Contains($anchor)) { throw "TV build environment anchor not found" }
    $tvBuild = $tvBuild.Replace(
        $anchor,
        "$anchor`r`n      VITE_SCORING_API_URL: process.env.VITE_SCORING_API_URL || `"http://16.112.20.5:8010`","
    )
    [System.IO.File]::WriteAllText($tvBuildPath, $tvBuild, $utf8)
}
Write-Output "Applied score-only display integration to $resolvedRoot"
