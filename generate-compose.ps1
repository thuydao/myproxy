# generate-compose.ps1
# Scans ovpn/**/*.ovpn alphabetically and regenerates docker-compose.yml + dashboard/proxies.json.
# Country, service name, and label are derived from the standardized ExpressVPN filename.
#
# Usage:
#   .\generate-compose.ps1
#   .\generate-compose.ps1 -StartPort 8800
#   .\generate-compose.ps1 -HostIp 192.168.1.10

param(
    [int]$StartPort = 8800,
    [string]$HostIp = ""
)

$countryMap = [ordered]@{
    australia    = @{ Region = "au"; Label = "Australia" }
    brazil       = @{ Region = "br"; Label = "Brazil" }
    canada       = @{ Region = "ca"; Label = "Canada" }
    france       = @{ Region = "fr"; Label = "France" }
    germany      = @{ Region = "de"; Label = "Germany" }
    japan        = @{ Region = "jp"; Label = "Japan" }
    singapore    = @{ Region = "sg"; Label = "Singapore" }
    south_africa = @{ Region = "za"; Label = "South Africa" }
    south_korea  = @{ Region = "kr"; Label = "South Korea" }
    uk           = @{ Region = "uk"; Label = "UK" }
    usa          = @{ Region = "us"; Label = "USA" }
    vietnam      = @{ Region = "vn"; Label = "Vietnam" }
}

if (-not $HostIp) {
    $detected = (Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
        Sort-Object PrefixLength |
        Select-Object -First 1).IPAddress
    $HostIp = if ($detected) { $detected } else { "localhost" }
    Write-Host "  Host IP: $HostIp (auto-detected, override with -HostIp 1.2.3.4)"
}

function Get-CountryInfo([string]$filename) {
    $stem = $filename `
        -replace '\.ovpn$', '' `
        -replace '^my_expressvpn_', '' `
        -replace '_(udp|tcp)$', ''

    foreach ($country in $countryMap.Keys) {
        if ($stem -eq $country -or $stem.StartsWith("$country`_-_")) {
            return @{
                Key = $country
                Region = $countryMap[$country].Region
                CountryLabel = $countryMap[$country].Label
                LocationPart = $stem.Substring($country.Length) -replace '^_-_', ''
            }
        }
    }

    return @{
        Key = "unknown"
        Region = "xx"
        CountryLabel = "Unknown"
        LocationPart = $stem
    }
}

function ConvertTo-Title([string]$value) {
    $clean = $value `
        -replace '_-_', ' - ' `
        -replace '_', ' ' `
        -replace '\s+', ' '
    $clean = $clean.Trim()
    if (-not $clean) { return "" }
    return (Get-Culture).TextInfo.ToTitleCase($clean.ToLower())
}

function ConvertTo-Label([System.IO.FileInfo]$file) {
    $info = Get-CountryInfo $file.Name
    $location = ConvertTo-Title $info.LocationPart
    if ($location) {
        return "$($info.CountryLabel) - $location"
    }
    return $info.CountryLabel
}

function ConvertTo-ComposePath([System.IO.FileInfo]$file) {
    $relative = [System.IO.Path]::GetRelativePath((Join-Path $PWD "ovpn"), $file.FullName)
    return ($relative -replace '\\', '/')
}

$files = if (Test-Path "ovpn") {
    Get-ChildItem "ovpn" -Recurse -File -Filter "*.ovpn" | Sort-Object Name, FullName
} else {
    @()
}

if ($files.Count -eq 0) {
    Write-Error "No .ovpn files found under ovpn/"
    exit 1
}

$services = [System.Collections.Generic.List[hashtable]]::new()
$proxiesList = [System.Collections.Generic.List[object]]::new()
$countryCounts = @{}
$port = $StartPort

foreach ($file in $files) {
    $info = Get-CountryInfo $file.Name
    $region = $info.Region
    $countryCounts[$region] = 1 + [int]($countryCounts[$region])
    $n = $countryCounts[$region]
    $id = "$region-{0:D2}" -f $n
    $container = "vpn-$id"
    $label = ConvertTo-Label $file
    $relativePath = ConvertTo-ComposePath $file

    $services.Add(@{
        id = $id
        container = $container
        file = $relativePath
        port = $port
        label = $label
        region = $region
    })
    $proxiesList.Add([ordered]@{
        id = $id
        container = $container
        host = $container
        port = 8888
        hostPort = $port
        label = $label
        region = $region
    })
    $port++
}

# -- docker-compose.yml -------------------------------------------------------
$sb = [System.Text.StringBuilder]::new()

[void]$sb.AppendLine("x-proxy-base: &proxy-base")
[void]$sb.AppendLine("  build: .")
[void]$sb.AppendLine("  env_file: .env")
[void]$sb.AppendLine("  cap_add:")
[void]$sb.AppendLine("    - NET_ADMIN")
[void]$sb.AppendLine("  devices:")
[void]$sb.AppendLine("    - /dev/net/tun")
[void]$sb.AppendLine("  restart: always")
[void]$sb.AppendLine("  sysctls:")
[void]$sb.AppendLine("    - net.ipv4.ip_forward=1")
[void]$sb.AppendLine("  healthcheck:")
[void]$sb.AppendLine("    test: [`"CMD`", `"curl`", `"-sf`", `"http://localhost:3000/health`"]")
[void]$sb.AppendLine("    interval: 30s")
[void]$sb.AppendLine("    timeout: 10s")
[void]$sb.AppendLine("    retries: 3")
[void]$sb.AppendLine("    start_period: 25s")
[void]$sb.AppendLine("  volumes:")
[void]$sb.AppendLine("    - ./ovpn:/etc/openvpn/client:ro")
[void]$sb.AppendLine("  networks:")
[void]$sb.AppendLine("    - vpn-pool")
[void]$sb.AppendLine("")
[void]$sb.AppendLine("services:")

foreach ($s in $services) {
    [void]$sb.AppendLine("  $($s.id):")
    [void]$sb.AppendLine("    <<: *proxy-base")
    [void]$sb.AppendLine("    container_name: $($s.container)")
    [void]$sb.AppendLine("    ports: [`"$($s.port):8888`"]")
    [void]$sb.AppendLine("    environment:")
    [void]$sb.AppendLine("      PROXY_PORT: `"8888`"")
    [void]$sb.AppendLine("      OPENVPN_CONFIG: /etc/openvpn/client/$($s.file)  # $($s.label)")
    [void]$sb.AppendLine("")
}

[void]$sb.AppendLine("  dashboard:")
[void]$sb.AppendLine("    build: ./dashboard")
[void]$sb.AppendLine("    container_name: vpn-dashboard")
[void]$sb.AppendLine("    ports: [`"9000:9000`"]")
[void]$sb.AppendLine("    environment:")
[void]$sb.AppendLine("      DASHBOARD_PORT: `"9000`"")
[void]$sb.AppendLine("      HOST_IP: `"$HostIp`"")
[void]$sb.AppendLine("    volumes:")
[void]$sb.AppendLine("      - /var/run/docker.sock:/var/run/docker.sock")
[void]$sb.AppendLine("      - ./dashboard/proxies.json:/app/proxies.json:ro")
[void]$sb.AppendLine("    extra_hosts:")
[void]$sb.AppendLine("      - `"host.docker.internal:host-gateway`"")
[void]$sb.AppendLine("    restart: always")
[void]$sb.AppendLine("    networks:")
[void]$sb.AppendLine("      - vpn-pool")
[void]$sb.AppendLine("")
[void]$sb.AppendLine("networks:")
[void]$sb.AppendLine("  vpn-pool:")
[void]$sb.AppendLine("    driver: bridge")

$utf8 = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllText("$PWD/docker-compose.yml", $sb.ToString().TrimEnd(), $utf8)
[System.IO.File]::WriteAllText("$PWD/dashboard/proxies.json", ($proxiesList | ConvertTo-Json -Depth 3), $utf8)

Write-Host ""
Write-Host "Generated docker-compose.yml and dashboard/proxies.json"
Write-Host "  Total: $($files.Count) proxies"
Write-Host "  Host ports: $StartPort-$($port - 1)"
Write-Host ""
Write-Host "Countries:"
foreach ($region in ($countryCounts.Keys | Sort-Object)) {
    Write-Host ("  {0}: {1}" -f $region.ToUpper(), $countryCounts[$region])
}
Write-Host ""
Write-Host "Commands:"
Write-Host "    docker compose down"
Write-Host "    docker compose up -d --build"
