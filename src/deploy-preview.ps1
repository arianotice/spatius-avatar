$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
  npm.cmd --prefix client run build
  if ($LASTEXITCODE -ne 0) { throw 'Client build failed' }
  node scripts/copy-public.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Static asset copy failed' }
  node scripts/check-public.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Static asset verification failed' }
  vercel.cmd deploy --target preview --scope vibecoding-b10c --yes --no-wait
  if ($LASTEXITCODE -ne 0) { throw 'Vercel deployment failed' }
} finally { Pop-Location }
