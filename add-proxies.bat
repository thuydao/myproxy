@echo off
chcp 65001 > nul
cls

echo.
echo ================================================
echo   Auto-Add WireGuard Proxies
echo ================================================
echo.

cd /d "e:\test\vpnproxy"

REM Check if Python is installed
python --version >nul 2>&1
if %errorlevel% neq 0 (
    echo ❌ Python không được cài đặt!
    echo Vui lòng cài đặt Python từ: https://www.python.org/downloads/
    pause
    exit /b 1
)

REM Ask user if they want auto-restart
echo.
echo Bạn muốn tự động restart containers không?
echo.
echo 1. Chỉ cập nhật config (không restart)
echo 2. Cập nhật và restart tự động
echo.
set /p choice="Chọn (1 hoặc 2): "

if "%choice%"=="2" (
    python auto-add-proxies.py --restart
) else (
    python auto-add-proxies.py
)

echo.
pause
