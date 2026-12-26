@echo off
rem ===========================================================================
rem  Bilibili Video/Audio Downloader - one-click installer (Chromium builds)
rem
rem  This launcher is deliberately pure ASCII: under the UTF-8 code page cmd
rem  mis-parses full-width quotes and box-drawing characters, splits the line
rem  and tries to run its tail as a command. All Chinese text lives in
rem  install-chromium.ps1 (UTF-8 with BOM), where it renders correctly.
rem
rem  It also cds into its own folder and calls the script by a RELATIVE name,
rem  so a Chinese path (this project lives under one) never has to travel
rem  through cmd as a command-line argument.
rem
rem  Usage 1 (recommended, single file): double-click. The script downloads the
rem  latest build from GitHub and unpacks it into a fixed folder.
rem  Usage 2 (offline): put this file next to extension.zip, then double-click.
rem ===========================================================================

chcp 65001 >nul
title BiliDL Install (Chromium) / B站下载器 一键安装
cd /d "%~dp0"

if not exist ".\install-chromium.ps1" (
    echo.
    echo   install-chromium.ps1 is missing - both files must stay in one folder.
    echo   install-chromium.ps1 缺失 - 两个文件必须放在同一个文件夹里.
    echo.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File ".\install-chromium.ps1"
if errorlevel 1 (
    echo.
    echo   Installation did not finish. See the messages above.
    echo   安装未完成, 请查看上面的提示.
    echo.
)

pause
