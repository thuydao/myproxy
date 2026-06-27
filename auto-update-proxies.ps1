# Auto-scan and update WireGuard proxies
# Automatically detects new .conf files and updates docker-compose.yml and proxies.json

param(
    [switch]$AutoRestart = $false
)

$basePath = "e:\test\vpnproxy\vpnproxy-wireguard"
$configPath = "e:\test\vpnproxy\wireguard-config"
$composePath = "$basePath\docker-compose.yml"
$proxiesJsonPath = "$basePath\dashboard\proxies.json"

Write-Output "=========================================="
Write-Output "  Auto-Update WireGuard Proxies"
Write-Output "=========================================="

# Read existing config files
$confFiles = Get-ChildItem -Path $configPath -Filter "*.conf" -ErrorAction SilentlyContinue

if ($confFiles.Count -eq 0) {
    Write-Output "❌ Không tìm thấy file .conf nào"
    exit 1
}

Write-Output "`n📁 Tìm thấy $($confFiles.Count) file .conf:"
$confFiles | ForEach-Object { Write-Output "   - $($_.BaseName)" }

# Read existing docker-compose.yml
$composeContent = Get-Content -Path $composePath -Raw
$existingServices = [regex]::Matches($composeContent, '^\s{2}([a-z0-9\-]+):\s*$', 'Multiline') | ForEach-Object { $_.Groups[1].Value }

Write-Output "`n🐳 Serviços existentes: $($existingServices -join ', ')"

# Read existing proxies.json
$proxiesJson = Get-Content -Path $proxiesJsonPath | ConvertFrom-Json
$existingProxies = $proxiesJson.id

Write-Output "📊 Proxies no dashboard: $($existingProxies -join ', ')"

# Map location metadata
$locationMap = @{
    "us-lax" = @{ region = "us"; location = "Los Angeles, USA"; country = "US"; label = "Los Angeles" }
    "us-sea" = @{ region = "us"; location = "Seattle, USA"; country = "US"; label = "Seattle" }
    "us-lax-1" = @{ region = "us"; location = "Los Angeles, USA"; country = "US"; label = "Los Angeles (2)" }
    "uk-lon" = @{ region = "uk"; location = "London, UK"; country = "UK"; label = "London" }
    "fr-par" = @{ region = "fr"; location = "Paris, France"; country = "FR"; label = "Paris" }
    "de-ber" = @{ region = "ge"; location = "Berlin, Germany"; country = "DE"; label = "Berlin" }
    "jp-tok" = @{ region = "ja"; location = "Tokyo, Japan"; country = "JP"; label = "Tokyo" }
}

$nextPort = 7000
$newServices = @()
$newProxies = @()

foreach ($conf in $confFiles) {
    $confName = $conf.BaseName
    $serviceName = $confName

    # Skip if already exists
    if ($existingServices -contains $serviceName) {
        Write-Output "✓ $serviceName já existe"
        continue
    }

    Write-Output "✨ Adicionando novo proxy: $serviceName"

    # Get metadata or use defaults
    $meta = $locationMap[$confName]
    if (!$meta) {
        $meta = @{
            region = "us"
            location = "Unknown"
            country = "US"
            label = $confName
        }
    }

    # Find next available port
    $usedPorts = [regex]::Matches($composeContent, '"(\d{4}):8888"') | ForEach-Object { [int]$_.Groups[1].Value }
    $nextPort = ($usedPorts | Measure-Object -Maximum).Maximum + 1
    if (!$nextPort -or $nextPort -lt 7000) { $nextPort = 7000 }

    # Create service definition
    $serviceYaml = @"
  $serviceName`:
    <<: *proxy-base
    container_name: vpn-wg-$serviceName
    ports: ["$($nextPort):8888"]
    environment:
      WG_CONFIG: $confName.conf
      WG_INTERFACE: wg0
      PORT: "3000"
      PROXY_PORT: "8888"
      PROXY_NAME: "🌍 $($meta.label)"
      PROXY_LOCATION: "$($meta.location)"
      PROXY_COUNTRY: "$($meta.country)"
      PROXY_PROVIDER: "Surfshark"
"@

    $newServices += $serviceYaml

    # Create proxy entry
    $proxyEntry = @{
        id = "wg-$serviceName"
        region = $meta.region
        label = $meta.label
        host = "vpn-wg-$serviceName"
        port = 3000
        hostPort = $nextPort
        proxy_port = 8888
        location = $meta.location
        provider = "Surfshark"
    }

    $newProxies += $proxyEntry
    $nextPort++
}

if ($newServices.Count -eq 0) {
    Write-Output "`n✓ Nenhum novo proxy para adicionar"
    exit 0
}

Write-Output "`n➕ Adicionando $($newServices.Count) novo(s) proxy(es)..."

# Update docker-compose.yml
$insertPoint = $composeContent.LastIndexOf("networks:")
if ($insertPoint -gt 0) {
    $beforeNetworks = $composeContent.Substring(0, $insertPoint)
    $networksSection = $composeContent.Substring($insertPoint)

    $updatedCompose = $beforeNetworks + ($newServices -join "`n`n") + "`n`n" + $networksSection
    Set-Content -Path $composePath -Value $updatedCompose
    Write-Output "✓ Atualizado: docker-compose.yml"
}

# Update proxies.json
$allProxies = @($proxiesJson) + $newProxies
$allProxies | ConvertTo-Json -Depth 10 | Set-Content -Path $proxiesJsonPath
Write-Output "✓ Atualizado: proxies.json"

Write-Output "`n=========================================="
Write-Output "✅ Configuração atualizada com sucesso!"
Write-Output "=========================================="

Write-Output "`n📋 Proxies novos adicionados:"
$newProxies | ForEach-Object {
    Write-Output "   - $($_.label) (porta $($_.hostPort))"
}

if ($AutoRestart) {
    Write-Output "`n🔄 Reiniciando containers..."
    cd $basePath
    docker-compose down
    docker-compose build
    docker-compose up -d
    Start-Sleep -Seconds 20

    Write-Output "`n✓ Containers reiniciados!"
    Write-Output "`n📊 Status dos proxies:"

    $response = Invoke-WebRequest -Uri "http://localhost:3000/api/proxies" -TimeoutSec 15
    ($response.Content | ConvertFrom-Json).data | ForEach-Object {
        $status = if ($_.vpn.connected) { "✓" } else { "○" }
        Write-Output "   $status $($_.label)"
    }
} else {
    Write-Output "`n💡 Para aplicar mudanças, execute:"
    Write-Output "   cd $basePath"
    Write-Output "   docker-compose down"
    Write-Output "   docker-compose build"
    Write-Output "   docker-compose up -d"
    Write-Output "`n📌 Ou use: powershell -ExecutionPolicy Bypass -File auto-update-proxies.ps1 -AutoRestart"
}
