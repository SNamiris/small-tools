# Copy the mcp.json entry in Maya's MCP preferences immediately before running this.
$ErrorActionPreference = 'Stop'
$entry = [string](Get-Clipboard -Raw)
$json = $entry.Trim()
# Maya's Copy button can produce a single property intended for mcpServers.
if ($json.StartsWith('"')) { $json = '{' + $json + '}' }
try {
    $config = $json | ConvertFrom-Json
} catch {
    throw 'Copy the mcp.json entry from Maya MCP preferences first.'
}
if ($config.mcpServers) { $config = $config.mcpServers }
$servers = @($config.PSObject.Properties.Value | Where-Object { $_.url -match '^http://(127\.0\.0\.1|localhost):\d+/mcp$' })
if ($servers.Count -ne 1 -or $servers[0].headers.Authorization -notmatch '^Bearer (\S+)$') {
    throw 'Expected one local Maya MCP entry with a Bearer token.'
}
$port = ([uri]$servers[0].url).Port
$token = ConvertTo-SecureString -String $Matches[1] -AsPlainText -Force
$folder = Join-Path $env:LOCALAPPDATA 'maya-mcp-proxy'
New-Item -Path $folder -ItemType Directory -Force | Out-Null
$token | ConvertFrom-SecureString | Set-Content -Encoding Ascii -LiteralPath (Join-Path $folder "$port.dpapi")
if ((Get-Clipboard -Raw) -ceq $entry) { Set-Clipboard -Value '' }
Write-Output "Paired Maya on port $port for this Windows account."
if ($port -ne 27210) {
    Write-Output "Set MAYA_MCP_PORT=$port for the stdio server and start a new client session."
}
