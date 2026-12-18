$ErrorActionPreference = "Stop"
$project = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $project
python -m uvicorn app.main:app --host 0.0.0.0 --port 8010
