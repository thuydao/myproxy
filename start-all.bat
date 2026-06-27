@echo off
echo Generating docker-compose.yml and proxies.json...
python "%~dp0auto-add-proxies.py"
if errorlevel 1 ( echo Generate failed. & pause & exit /b 1 )

echo.
echo Stopping existing containers...
docker compose down

echo.
echo Starting all VPN proxy containers...
docker compose up -d --build

echo.
echo Done. Dashboard: http://127.0.0.1:9000
