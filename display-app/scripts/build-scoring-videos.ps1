param(
  [string]$Ffmpeg = "ffmpeg"
)

$ErrorActionPreference = "Stop"

$displayRoot = Split-Path -Parent $PSScriptRoot
$transitionRoot = Join-Path $displayRoot "public/transcitions"
$outputRoot = Join-Path $displayRoot "public/scoring"
$background = Join-Path $outputRoot "background.jpg"
New-Item -ItemType Directory -Force $outputRoot | Out-Null

if (-not (Test-Path $background)) {
  throw "Missing scoring background: $background"
}

$variants = @(
  @{ Name = "rookie"; Source = "b.mp4"; Accent = "0x94A3B8" },
  @{ Name = "rising"; Source = "c.mp4"; Accent = "0xA855F7" },
  @{ Name = "performer"; Source = "e.mp4"; Accent = "0x22D3EE" },
  @{ Name = "superstar"; Source = "a.mp4"; Accent = "0xF97316" },
  @{ Name = "elite"; Source = "f.mp4"; Accent = "0xFACC15" },
  @{ Name = "grandmaster"; Source = "h.mp4"; Accent = "0xEC4899" },
  @{ Name = "legend"; Source = "i.mp4"; Accent = "0xFB7185" }
)

foreach ($variant in $variants) {
  $source = Join-Path $transitionRoot $variant.Source
  $target = Join-Path $outputRoot "$($variant.Name).mp4"
  $accent = $variant.Accent

  if (-not (Test-Path $source)) {
    throw "Missing transition source: $source"
  }

  # Reuse the animated Noraebox character from the transition clip, but replace
  # the quote-oriented layout with a clean, centered score stage. 720p keeps the
  # local clips fast to decode on the Android TV display.
  $filter = @(
    "[0:v]scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720[bg]",
    "[1:v]crop=660:1080:0:0,scale=440:720[character]",
    "[bg][character]overlay=36:0,drawbox=x=500:y=92:w=730:h=536:color=0x080311@0.38:t=fill,drawbox=x=500:y=92:w=8:h=536:color=$accent@0.88:t=fill,format=yuv420p[out]"
  ) -join ";"

  & $Ffmpeg -y -loglevel error -loop 1 -i $background -stream_loop 1 -i $source -t 5 `
    -filter_complex $filter -map "[out]" -an -r 30 `
    -c:v libx264 -preset medium -crf 27 -profile:v main -level 4.0 `
    -movflags +faststart $target

  if ($LASTEXITCODE -ne 0) {
    throw "Failed to create $target"
  }
}

Write-Output "Created scoring videos in $outputRoot"
