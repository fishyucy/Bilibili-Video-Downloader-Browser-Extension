# ===========================================================================
#  install-chromium.ps1 — B站视频/音频下载器 · 一键安装（Chromium 系）
#  One-click installer for Chromium-based browsers.
#
#  由 install-chromium.cmd 调用，也可以右键「使用 PowerShell 运行」。
#  Called by install-chromium.cmd; can also be run directly with PowerShell.
#
#  做四件事 / does four things:
#    1. 取安装包：同目录有 extension.zip 就用它，否则从 GitHub 下载最新版
#       obtain the package: use extension.zip beside this script, else download
#    2. 清空并解压到固定目录 %LOCALAPPDATA%\BiliDlExtension
#       clean + unpack into the fixed folder %LOCALAPPDATA%\BiliDlExtension
#    3. 校验 manifest.json 并读出本版版本号
#       validate manifest.json and report its version
#    4. 打开浏览器的扩展管理页，并打印剩下的三步
#       open the browser's extensions page and print the last three steps
#
#  为什么固定目录：以后更新只要重跑本脚本，再点「重新加载」，
#  不用重新选文件夹。浏览器不允许脚本代替用户点「加载已解压的扩展程序」，
#  那三步必须手动完成。
#  Why a fixed folder: updating is then just re-running this script and hitting
#  "Reload" -- no folder picking. The three clicks cannot be automated: the
#  browser deliberately requires the user to do them.
# ===========================================================================

$ErrorActionPreference = 'Stop'

# 控制台输出固定为 UTF-8：PowerShell 5.1 默认按系统 ANSI 代码页输出，
# 与 cmd 的 chcp 65001 不一致时，中文会被拆成半个字符（出现 ¡° 之类的乱码）。
# Pin console output to UTF-8: PowerShell 5.1 otherwise writes in the ANSI code
# page, and against cmd's chcp 65001 that splits multi-byte characters in half.
try { & "$env:ComSpec" /c "chcp 65001 >nul" | Out-Null } catch { }
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
try { $OutputEncoding = [Text.Encoding]::UTF8 } catch { }

$Target = Join-Path $env:LOCALAPPDATA 'BiliDlExtension'
$Zip    = Join-Path $env:TEMP ('bili-dl-ext-' + [guid]::NewGuid().ToString('N') + '.zip')
$Url    = 'https://github.com/fishyucy/Bilibili-Video-Downloader-Browser-Extension/releases/latest/download/bili-dl-chromium-latest.zip'
$Local  = Join-Path $PSScriptRoot 'extension.zip'

function Show-Header {
    Write-Host ''
    Write-Host '  ================================================' -ForegroundColor Cyan
    Write-Host '   B站视频/音频下载器 · 一键安装' -ForegroundColor Cyan
    Write-Host '  ================================================' -ForegroundColor Cyan
    Write-Host ('   安装目录：' + $Target)
    Write-Host ''
}

function Fail($message) {
    Write-Host ''
    Write-Host ('  [!] ' + $message) -ForegroundColor Yellow
    Write-Host ('      安装目录：' + $Target)
    Write-Host '      如已解压完成，可直接在扩展页用「加载已解压的扩展程序」选择它。'
    Write-Host ''
    exit 1
}

Show-Header

# ---------- 1. 取安装包 ----------
if (Test-Path -LiteralPath $Local) {
    Write-Host '  [1/4] 使用同目录的 extension.zip（离线模式）'
    Copy-Item -LiteralPath $Local -Destination $Zip -Force
} else {
    Write-Host '  [1/4] 正在从 GitHub 下载最新版 …'
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $Url -OutFile $Zip -UseBasicParsing
    } catch {
        Remove-Item -LiteralPath $Zip -Force -ErrorAction SilentlyContinue
        Fail ('下载失败：' + $_.Exception.Message + '。请检查网络后重试，或手动下载扩展 zip。')
    }
}

# ---------- 2. 清空 + 解压 ----------
Write-Host '  [2/4] 解压到安装目录 …'
try {
    if (Test-Path -LiteralPath $Target) {
        Remove-Item -LiteralPath $Target -Recurse -Force
    }
    Expand-Archive -LiteralPath $Zip -DestinationPath $Target -Force
} catch {
    Fail ('解压失败：' + $_.Exception.Message)
} finally {
    Remove-Item -LiteralPath $Zip -Force -ErrorAction SilentlyContinue
}

$Manifest = Join-Path $Target 'manifest.json'
if (-not (Test-Path -LiteralPath $Manifest)) {
    Fail '解压后没有找到 manifest.json，安装包可能不完整。'
}

# ---------- 3. 读版本 ----------
$Version = '未知'
try {
    $Version = (Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json).version
} catch { }
Write-Host ('  [3/4] 扩展版本：v' + $Version)

# ---------- 4. 打开扩展页 ----------
Write-Host '  [4/4] 打开扩展管理页 …'

# 读 Windows 的「默认浏览器」：HKCU 的 UrlAssociations\UserChoice 记着 ProgId，
# 再用 ProgId 去 HKCR 查启动命令，就能拿到真实的 exe 路径。比逐个猜安装目录准，
# 自定义路径、便携版、绿色版都能认出来。
# Read the Windows default browser: UserChoice stores a ProgId, HKCR holds that ProgId's
# launch command, which names the real exe. More reliable than guessing install paths.
function Get-DefaultBrowserExe {
    try {
        $key = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice'
        $progId = (Get-ItemProperty -Path $key -Name ProgId -ErrorAction Stop).ProgId
        if (-not $progId) { return '' }
        $cmdKey = 'Registry::HKEY_CLASSES_ROOT\' + $progId + '\shell\open\command'
        $cmd = (Get-ItemProperty -Path $cmdKey -ErrorAction Stop).'(default)'
        if (-not $cmd) { return '' }
        if ($cmd -match '"([^"]+?\.exe)"') { return $Matches[1] }
        if ($cmd -match '^\s*(\S+?\.exe)') { return $Matches[1] }
    } catch { }
    return ''
}

$DefaultExe  = Get-DefaultBrowserExe
$DefaultName = ''
if ($DefaultExe) { $DefaultName = [IO.Path]::GetFileNameWithoutExtension($DefaultExe).ToLower() }

# 明确装不上的：Firefox 系（另有火狐版）和 IE。
# 不做 Chromium 白名单：360 / QQ / 搜狗 / Tabbit 这类国产和第三方壳浏览器名字数不清，
# 只要不是 Firefox 系就交给它试；万一是别的内核，也只是一个打不开的页面，不影响后面手动。
# Definite no-gos: Firefox family (has its own build) and IE. No Chromium allowlist --
# countless Chinese/third-party shells are Chromium-based, so anything not in the Firefox
# family gets a try; worst case the page fails to open, which does not block the manual steps.
$Unsupported = ($DefaultName -match '^(firefox|waterfox|librewolf|palemoon|iceweasel|iexplore)$')

$Browser = ''
$ExtUrl  = 'chrome://extensions'

if ($DefaultExe -and -not $Unsupported) {
    Write-Host ('  检测到默认浏览器：' + [IO.Path]::GetFileName($DefaultExe))
    $Browser = $DefaultExe
    if ($DefaultName -eq 'msedge') { $ExtUrl = 'edge://extensions' }
} elseif ($DefaultName -eq 'firefox') {
    Write-Host '  检测到默认浏览器是 Firefox —— 本包是 Chromium 版，装不进去。' -ForegroundColor Yellow
    Write-Host '  火狐请用 Firefox 版（.xpi）；下面改为打开已安装的 Chrome / Edge。' -ForegroundColor Yellow
} elseif ($Unsupported) {
    Write-Host ('  默认浏览器是 ' + [IO.Path]::GetFileName($DefaultExe) + '，装不了本扩展，改为查找 Chrome / Edge。')
}

# 默认浏览器用不上时按常见安装位置兜底
# Fall back to the usual install locations when the default browser is unusable
if (-not $Browser) {
    $Pf86 = ${env:ProgramFiles(x86)}
    $Candidates = @()
    $Candidates += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
    if ($Pf86) { $Candidates += (Join-Path $Pf86 'Google\Chrome\Application\chrome.exe') }
    $Candidates += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    $Candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
    if ($Pf86) { $Candidates += (Join-Path $Pf86 'Microsoft\Edge\Application\msedge.exe') }
    $Browser = $Candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
    if ($Browser -and ([IO.Path]::GetFileNameWithoutExtension($Browser).ToLower() -eq 'msedge')) {
        $ExtUrl = 'edge://extensions'
    }
}

if ($Browser) {
    try {
        Start-Process -FilePath $Browser -ArgumentList $ExtUrl
    } catch {
        Write-Host '  [!] 浏览器没能自动打开扩展页，请手动打开 chrome://extensions' -ForegroundColor Yellow
    }
} else {
    Write-Host '  [!] 没找到 Chrome / Edge，请手动打开 chrome://extensions 或 edge://extensions' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '  ------------------------------------------------'
Write-Host '  还差最后 3 步（浏览器要求手动确认，无法自动完成）：'
Write-Host ''
Write-Host '    1. 打开右上角的「开发者模式」开关'
Write-Host '    2. 点「加载已解压的扩展程序」'
Write-Host '    3. 选择这个文件夹：'
Write-Host ('       ' + $Target) -ForegroundColor Green
Write-Host ''
Write-Host '  装好之后：打开任意 B 站视频页，右下角就会出现下载面板。'
Write-Host '  以后更新：重新运行本脚本，然后在扩展卡片上点「重新加载」即可，'
Write-Host '            不需要再选文件夹。'
Write-Host ''
Write-Host '  注意：Chrome 只在「开发者模式」开着时才启用这类扩展，'
Write-Host '        请不要关掉它。'
Write-Host '  ------------------------------------------------'
Write-Host ''
exit 0
