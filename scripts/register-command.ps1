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
        $result = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
        Write-Host "Registered command: /$($result.name)"
    }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    $token = $null
    $headers = $null
}
