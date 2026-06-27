# VPN Proxy Pool

Du an nay tao mot pool HTTP proxy qua ExpressVPN OpenVPN. Moi file `.ovpn`
se duoc tao thanh mot Docker container rieng, co port rieng tren may host.

Luong chay:

```text
Client -> localhost:8800..8854 -> container VPN proxy -> tun0 -> Internet
Dashboard -> http://localhost:9000
```

## Yeu Cau

- Docker Desktop da cai va dang chay.
- Python 3.
- Tai khoan ExpressVPN co thong tin `Manual Config`.
- Thu muc `ovpn/` chua cac file `.ovpn` cua ExpressVPN.

Tren Windows, nen chay cac lenh trong PowerShell, CMD, hoac terminal cua VS Code tai thu muc du an.

## Cau Truc Quan Trong

```text
vpnproxy/
├── auto-add-proxies.py      # Quet ovpn va sinh docker-compose.yml + dashboard/proxies.json
├── docker-compose.yml       # Duoc sinh tu danh sach ovpn
├── dashboard/proxies.json   # Duoc sinh cho dashboard
├── express.png              # Anh huong dan lay ExpressVPN Manual Configuration
├── ovpn/                    # Dat tat ca file .ovpn vao day
├── .env.example             # Mau cau hinh credential
├── .env                     # Credential that, khong commit
├── start-all.bat            # Generate + restart tat ca container tren Windows
└── src/                     # Rust proxy server trong container
```

## Setup Lan Dau

### 1. Lay Credential ExpressVPN

Vao trang setup cua ExpressVPN:

```text
https://portal.expressvpn.com/setup
```

Chon muc `Manual Configuration`. Trong man hinh nay:

![ExpressVPN Manual Configuration](express.png)

- So `1`: copy OpenVPN username, dien vao `OPENVPN_USERNAME`.
- So `2`: copy OpenVPN password, dien vao `OPENVPN_PASSWORD`.
- So `3`: tai cac file `.ovpn` theo location can dung, roi dat vao thu muc `ovpn/`.

Day khong phai email/password dang nhap ExpressVPN.

### 2. Tao File `.env`

Copy file mau:

```bash
cp .env.example .env
```

Tren Windows co the dung:

```bat
copy .env.example .env
```

Sua `.env`:

```env
OPENVPN_USERNAME=your_openvpn_username
OPENVPN_PASSWORD=your_openvpn_password
PROXY_PORT=8888
NODE_ENV=production
```

`OPENVPN_CONFIG` trong `.env` khong quan trong voi pool hien tai, vi moi service trong
`docker-compose.yml` se duoc gan file OVPN rieng khi generate.

### 3. Dat File OVPN

Dat tat ca file ExpressVPN `.ovpn` vao thu muc `ovpn/`.

Ten file can theo format ExpressVPN, vi script se tu suy country tu ten file:

```text
my_expressvpn_japan_-_tokyo_udp.ovpn
my_expressvpn_singapore_-_cbd_udp.ovpn
my_expressvpn_usa_-_new_york_udp.ovpn
```

Script se sort alphabet theo ten file, gom nhom theo country, roi tao service:

```text
jp-01, jp-02, sg-01, us-01, ...
```

## Generate Compose

Chay:

```bash
python auto-add-proxies.py
```

Neu may dung `python3`:

```bash
python3 auto-add-proxies.py
```

Script se tao lai:

- `docker-compose.yml`
- `dashboard/proxies.json`

Mac dinh host port bat dau tu `8800`. Vi du hien tai co 55 file OVPN thi port la:

```text
8800-8854
```

Muon doi port bat dau:

```bash
python auto-add-proxies.py --start-port 9000
```

## Chay Du An

### Cach Nhanh Tren Windows

```bat
start-all.bat
```

Script nay se:

1. Generate lai `docker-compose.yml` va `dashboard/proxies.json`
2. `docker compose down`
3. `docker compose up -d --build`

### Cach Thu Cong

```bash
python auto-add-proxies.py
docker compose down
docker compose up -d --build
```

Mo dashboard:

```text
http://localhost:9000
```

## Su Dung Proxy

Moi dong trong dashboard co mot URL proxy dang:

```text
http://<host>:<port>
```

Neu chay tren cung may:

```bash
curl -x http://localhost:8800 https://api.ipify.org
curl -x http://localhost:8801 https://api.ipify.org
```

Neu dung tu may khac trong LAN, thay `localhost` bang IP may dang chay Docker.

## Lenh Kiem Tra

Xem danh sach container:

```bash
docker compose ps
```

Xem log mot proxy:

```bash
docker logs -f vpn-us-01
```

Kiem tra API trong container proxy:

```bash
curl http://localhost:8800/health
curl http://localhost:8800/api/status
```

Kiem tra dashboard:

```bash
curl http://localhost:9000/api/proxies
```

## Them Hoac Xoa OVPN

1. Them/xoa file `.ovpn` trong `ovpn/`.
2. Generate lai:

```bash
python auto-add-proxies.py
```

3. Restart:

```bash
docker compose down
docker compose up -d --build
```

Tren Windows co the chay lai:

```bat
start-all.bat
```

Luu y: vi service va port duoc gan theo thu tu alphabet, khi them/xoa file o giua danh
sach thi cac port phia sau co the thay doi.

## Cach Hoat Dong Cua Generator

`auto-add-proxies.py` la nguon tao compose chinh.

No se:

- Quet `ovpn/**/*.ovpn`
- Sort alphabet theo ten file
- Suy country tu prefix filename
- Gom nhom theo country code: `au`, `br`, `ca`, `de`, `fr`, `jp`, `kr`, `sg`, `uk`, `us`, `vn`, `za`
- Tao container `vpn-<country>-<number>`
- Gan host port lien tiep tu `8800`
- Mount ca thu muc `./ovpn` vao `/etc/openvpn/client`

Du an khong khoa IP theo country cua OVPN. Container chi can tunnel `tun0` up la proxy
duoc xem la healthy.

## Troubleshooting

### Docker bao port da duoc su dung

Doi port bat dau:

```bash
python auto-add-proxies.py --start-port 9000
docker compose up -d --build
```

### Container VPN khong connect

Kiem tra log:

```bash
docker logs vpn-us-01
```

Thuong gap:

- Sai `OPENVPN_USERNAME` hoac `OPENVPN_PASSWORD`
- File `.ovpn` loi hoac het han
- Docker Desktop chua cap quyen `/dev/net/tun`
- Mang hien tai chan ket noi VPN

### Dashboard khong hien proxy moi

Generate lai va restart dashboard:

```bash
python auto-add-proxies.py
docker compose up -d --build dashboard
```

### Proxy tra loi cham

Moi proxy la mot VPN tunnel rieng. Mot so location ExpressVPN co the cham hoac timeout.
Thu port/location khac trong dashboard.

## Ghi Chu Cho Nguoi Moi

- Khong sua tay `docker-compose.yml` neu chi them/xoa OVPN. Hay sua `ovpn/` roi chay generator.
- Khong commit `.env` vi chua credential that.
- `dashboard/proxies.json` cung duoc generate, khong can sua tay.
- Neu muon chay lai tu dau: `docker compose down`, generate lai, roi `docker compose up -d --build`.
