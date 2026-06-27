#!/usr/bin/env python3
"""
Regenerate docker-compose.yml and dashboard/proxies.json from ovpn/**/*.ovpn.

The file name is the source of truth. Files are sorted alphabetically, grouped by
country prefix, then assigned sequential Docker services and host ports.
"""

from __future__ import annotations

import argparse
import json
import re
import socket
from collections import OrderedDict, defaultdict
from pathlib import Path


ROOT = Path(__file__).resolve().parent
OVPN_DIR = ROOT / "ovpn"
COMPOSE_FILE = ROOT / "docker-compose.yml"
PROXIES_FILE = ROOT / "dashboard" / "proxies.json"

COUNTRIES = OrderedDict(
    [
        ("australia", {"region": "au", "label": "Australia"}),
        ("brazil", {"region": "br", "label": "Brazil"}),
        ("canada", {"region": "ca", "label": "Canada"}),
        ("france", {"region": "fr", "label": "France"}),
        ("germany", {"region": "de", "label": "Germany"}),
        ("japan", {"region": "jp", "label": "Japan"}),
        ("singapore", {"region": "sg", "label": "Singapore"}),
        ("south_africa", {"region": "za", "label": "South Africa"}),
        ("south_korea", {"region": "kr", "label": "South Korea"}),
        ("uk", {"region": "uk", "label": "UK"}),
        ("usa", {"region": "us", "label": "USA"}),
        ("vietnam", {"region": "vn", "label": "Vietnam"}),
    ]
)


def detect_host_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        return "localhost"


def titleize(value: str) -> str:
    value = value.replace("_-_", " - ").replace("_", " ")
    value = re.sub(r"\s+", " ", value).strip()
    return value.title()


def country_info(filename: str) -> dict[str, str]:
    stem = re.sub(r"\.ovpn$", "", filename)
    stem = re.sub(r"^my_expressvpn_", "", stem)
    stem = re.sub(r"_(udp|tcp)$", "", stem)

    for country, meta in COUNTRIES.items():
        if stem == country or stem.startswith(f"{country}_-_"):
            location = re.sub(r"^_-_", "", stem[len(country) :])
            return {
                "key": country,
                "region": meta["region"],
                "country_label": meta["label"],
                "location": location,
            }

    return {
        "key": "unknown",
        "region": "xx",
        "country_label": "Unknown",
        "location": stem,
    }


def proxy_label(path: Path) -> str:
    info = country_info(path.name)
    location = titleize(info["location"])
    if location:
        return f"{info['country_label']} - {location}"
    return info["country_label"]


def compose_path(path: Path) -> str:
    return path.relative_to(OVPN_DIR).as_posix()


def discover_services(start_port: int) -> tuple[list[dict], list[dict], dict[str, int]]:
    files = sorted(OVPN_DIR.rglob("*.ovpn"), key=lambda p: (p.name.lower(), str(p).lower()))
    if not files:
        raise SystemExit("No .ovpn files found under ovpn/")

    counts: dict[str, int] = defaultdict(int)
    services: list[dict] = []
    proxies: list[dict] = []

    port = start_port
    for file in files:
        info = country_info(file.name)
        region = info["region"]
        counts[region] += 1
        service_id = f"{region}-{counts[region]:02d}"
        container = f"vpn-{service_id}"
        label = proxy_label(file)

        services.append(
            {
                "id": service_id,
                "container": container,
                "file": compose_path(file),
                "port": port,
                "label": label,
                "region": region,
            }
        )
        proxies.append(
            OrderedDict(
                [
                    ("id", service_id),
                    ("container", container),
                    ("host", container),
                    ("port", 8888),
                    ("hostPort", port),
                    ("label", label),
                    ("region", region),
                ]
            )
        )
        port += 1

    return services, proxies, dict(counts)


def render_compose(services: list[dict], host_ip: str) -> str:
    lines = [
        "x-proxy-base: &proxy-base",
        "  build: .",
        "  env_file: .env",
        "  cap_add:",
        "    - NET_ADMIN",
        "  devices:",
        "    - /dev/net/tun",
        "  restart: always",
        "  sysctls:",
        "    - net.ipv4.ip_forward=1",
        "  healthcheck:",
        '    test: ["CMD", "curl", "-sf", "http://localhost:3000/health"]',
        "    interval: 30s",
        "    timeout: 10s",
        "    retries: 3",
        "    start_period: 25s",
        "  volumes:",
        "    - ./ovpn:/etc/openvpn/client:ro",
        "  networks:",
        "    - vpn-pool",
        "",
        "services:",
    ]

    for service in services:
        lines.extend(
            [
                f"  {service['id']}:",
                "    <<: *proxy-base",
                f"    container_name: {service['container']}",
                f'    ports: ["{service["port"]}:8888"]',
                "    environment:",
                '      PROXY_PORT: "8888"',
                f"      OPENVPN_CONFIG: /etc/openvpn/client/{service['file']}  # {service['label']}",
                "",
            ]
        )

    lines.extend(
        [
            "  dashboard:",
            "    build: ./dashboard",
            "    container_name: vpn-dashboard",
            '    ports: ["9000:9000"]',
            "    environment:",
            '      DASHBOARD_PORT: "9000"',
            f'      HOST_IP: "{host_ip}"',
            "    volumes:",
            "      - /var/run/docker.sock:/var/run/docker.sock",
            "      - ./dashboard/proxies.json:/app/proxies.json:ro",
            "    extra_hosts:",
            '      - "host.docker.internal:host-gateway"',
            "    restart: always",
            "    networks:",
            "      - vpn-pool",
            "",
            "networks:",
            "  vpn-pool:",
            "    driver: bridge",
        ]
    )
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--start-port", type=int, default=8800)
    parser.add_argument("--host-ip", default="")
    args = parser.parse_args()

    host_ip = args.host_ip or detect_host_ip()
    services, proxies, counts = discover_services(args.start_port)

    COMPOSE_FILE.write_text(render_compose(services, host_ip), encoding="utf-8")
    PROXIES_FILE.write_text(json.dumps(proxies, indent=2), encoding="utf-8")

    end_port = args.start_port + len(services) - 1
    print("Generated docker-compose.yml and dashboard/proxies.json")
    print(f"  Total: {len(services)} proxies")
    print(f"  Host ports: {args.start_port}-{end_port}")
    print("Countries:")
    for region in sorted(counts):
        print(f"  {region.upper()}: {counts[region]}")


if __name__ == "__main__":
    main()
