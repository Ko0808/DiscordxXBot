$ErrorActionPreference = 'Stop'
$applicationId = Read-Host 'Discord Application ID'
$guildId = Read-Host 'Discord server ID'
if ($applicationId -notmatch '^\d+$' -or $guildId -notmatch '^\d+$') {
    throw 'Application ID and server ID must contain only digits.'
}
$secureToken = Read-Host 'Discord Bot Token (input is hidden)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    $commandsPath = Join-Path $PSScriptRoot '../worker/commands.json'
    $commands = Get-Content -LiteralPath $commandsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $headers = @{ Authorization = "Bot $token"; 'User-Agent' = 'DiscordBot (https://github.com/Ko0808/DiscordxXBot, 0.1.0)' }
    $uri = "https://discord.com/api/v10/applications/$applicationId/guilds/$guildId/commands"
    foreach ($command in $commands) {
        $json = ConvertTo-Json -InputObject $command -Depth 10 -Compress
        $body = [System.Text.Encoding]::UTF8.GetBytes($json)
        $maxAttempts = 5
        for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
            try {
                $result = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $body
                break
            } catch {
                $httpResponse = $_.Exception.Response
                if ([int]$httpResponse.StatusCode -ne 429 -or $attempt -eq $maxAttempts) { throw }

                $details = $_.ErrorDetails.Message | ConvertFrom-Json -ErrorAction SilentlyContinue
                $retryAfter = $details.retry_after
                if ($null -eq $retryAfter) {
                    $retryAfter = $httpResponse.Headers['Retry-After'] | Select-Object -First 1
                }
                $seconds = 0.0
                $validDelay = [double]::TryParse([string]$retryAfter,
                    [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$seconds)
                if (!$validDelay -or $seconds -lt 0 -or [double]::IsNaN($seconds) -or [double]::IsInfinity($seconds) -or $seconds -gt 2147483) {
                    throw
                }
                $delay = [int][math]::Ceiling($seconds * 1000 + 100)
                Write-Host "Discord rate limit. Retrying /$($command.name) in $delay ms."
                Start-Sleep -Milliseconds $delay
            }
        }
        Write-Host "Registered command: /$($result.name)"
    }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    $token = $null
    $headers = $null
}
