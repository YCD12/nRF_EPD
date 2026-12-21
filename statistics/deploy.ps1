# Default mode is offline and read-only. Cloud operations require -Deploy.
param([switch]$Deploy)
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    $client = (Resolve-Path '../html/js/site_statistics.js').Path
    $source = [IO.File]::ReadAllText($client)
    $pattern = "(?m)^  const endpoint = '[^']*';"
    if ([regex]::Matches($source, $pattern).Count -ne 1) { throw 'Cannot locate statistics endpoint.' }
    $configPath = if (Test-Path -LiteralPath 'wrangler.json') { 'wrangler.json' } else { 'wrangler.template.json' }
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $database = $config.d1_databases | Where-Object { $_.binding -ceq 'DB' }
    if ($config.name -cne 'nrf-epd-stats' -or $config.main -cne 'worker.mjs' -or !$config.workers_dev -or
        $database.database_name -cne 'nrf-epd-stats-db' -or $config.ratelimits.name -cne 'LIMIT' -or
        $config.triggers.crons -notcontains '5 16 * * *') { throw 'Unexpected worker configuration.' }
    foreach ($file in @('worker.mjs','schema.sql')) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
    }
    $urlPattern = 'https://nrf-epd-stats\.[a-z0-9-]+\.workers\.dev(?=[/\s]|$)'
    if (!$Deploy) {
        $sample = 'https://nrf-epd-stats.example.workers.dev'
        $url = [regex]::Match("  $sample/", $urlPattern).Value
        $preview = [regex]::Replace($source, $pattern, "  const endpoint = '$url/';")
        if ($url -ne $sample -or !$preview.Contains("const endpoint = '$sample/';")) { throw 'Endpoint substitution failed.' }
        Write-Host 'Offline checks passed. No files changed or cloud commands executed.'
        return
    }
    if (-not (Test-Path -LiteralPath 'wrangler.json')) {
        Copy-Item -LiteralPath 'wrangler.template.json' -Destination 'wrangler.json'
    }
    if (-not $env:CLOUDFLARE_API_TOKEN) {
        npx --yes wrangler@4 login
        if ($LASTEXITCODE) { throw 'Cloudflare login failed.' }
    }
    # Wrangler automatically provisions the DB and records its binding in the local config.
    $output = npx --yes wrangler@4 deploy | ForEach-Object { Write-Host $_; $_ }
    if ($LASTEXITCODE) { throw 'Worker deployment failed.' }
    $plain = ($output -join "`n") -replace '\x1b\[[0-9;]*m', ''
    $url = [regex]::Match($plain, $urlPattern).Value
    if (-not $url) { throw 'No workers.dev URL found. Enable workers.dev and run again.' }
    npx --yes wrangler@4 d1 execute nrf-epd-stats-db --remote --file=schema.sql --yes
    if ($LASTEXITCODE) { throw 'Database setup failed.' }
    $result = Invoke-RestMethod -Method Post -Uri "$url/" -Headers @{ Origin = 'https://ycd12.github.io' } -ContentType 'application/json' -Body '{"type":"read","page":"home"}'
    if ($null -eq $result.connected) { throw 'Statistics endpoint check failed.' }
    $updated = [regex]::Replace($source, $pattern, "  const endpoint = '$url/';")
    [IO.File]::WriteAllText($client, $updated, [Text.UTF8Encoding]::new($false))
    Write-Host 'Endpoint verified. Publish html/js/site_statistics.js with your GitHub Pages changes.'
} finally {
    Pop-Location
}
