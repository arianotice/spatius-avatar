$ErrorActionPreference = 'Stop'
$taskAppRoot = $PSScriptRoot
$taskServerPath = Join-Path $taskAppRoot 'server'
$taskRunPath = Join-Path $taskAppRoot '.run'
New-Item -ItemType Directory -Force -Path $taskRunPath | Out-Null
$taskClient = [System.Net.Http.HttpClient]::new([System.Net.Http.HttpClientHandler]@{UseProxy=$false})
$taskClient.Timeout = [TimeSpan]::FromSeconds(3)
try {
    $taskResponse = $taskClient.GetAsync('http://127.0.0.1:8791/health').GetAwaiter().GetResult()
    if ($taskResponse.IsSuccessStatusCode) { Write-Host 'Demo: http://127.0.0.1:8791/'; exit 0 }
} catch { }
$taskPython = Join-Path $taskAppRoot '../qa/tools/python/python.exe'
if (-not (Test-Path -LiteralPath $taskPython)) { $taskPython = (Get-Command python).Source }
$taskProcess = Start-Process -FilePath $taskPython -ArgumentList 'spectrum_server.py' -WorkingDirectory $taskServerPath -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $taskRunPath 'server.out.log') -RedirectStandardError (Join-Path $taskRunPath 'server.err.log')
[System.IO.File]::WriteAllText((Join-Path $taskRunPath 'server.pid'), [string]$taskProcess.Id)
Write-Host 'Demo is starting: http://127.0.0.1:8791/'
