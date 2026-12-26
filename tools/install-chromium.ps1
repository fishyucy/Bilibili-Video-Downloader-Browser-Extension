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
# 国内加速镜像前缀（与扩展 background.js 的 UPDATE_GH_MIRROR 保持一致）
# Mainland-China mirror prefix (same as UPDATE_GH_MIRROR in background.js)
$Mirror = 'https://gh-proxy.org/'
$Local  = Join-Path $PSScriptRoot 'extension.zip'

# 带整体超时的下载：成功返回 ''，失败返回错误文本。
# 用 .NET WebClient 异步任务 + Task.Wait(毫秒) 做「整体超时」：连得上但一直不返回也会被掐掉，
# 不像 Invoke-WebRequest -TimeoutSec 那样在卡住时可能干等几分钟。
# Download with a hard total timeout: returns '' on success, else the error text.
# WebClient's async task plus Task.Wait(ms) gives a hard total timeout even when the
# server accepts but never answers.
function Save-WithTimeout([string]$uri, [string]$dest, [int]$seconds) {
    # 成功返回 ''；超时/失败返回双语错误文本。
    # Returns '' on success, or a bilingual timeout / error text.
    $wc = New-Object System.Net.WebClient
    $state = 'fail'
    $msg = ''
    try {
        $task = $wc.DownloadFileTaskAsync($uri, $dest)
        if ($task.Wait($seconds * 1000)) {
            $state = ''
        } else {
            $state = 'timeout'
            try { $wc.CancelAsync() } catch { }
            try { [void]$task.Wait(3000) } catch { }
        }
    } catch {
        $e = $_.Exception
        if ($e -and $e.InnerException) { $e = $e.InnerException }
        $msg = [string]$e.Message
    } finally {
        try { $wc.Dispose() } catch { }
    }
    if ($state -eq '') { return '' }
    Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue
    if ($state -eq 'timeout') { return ('超时（' + $seconds + ' 秒） / timed out after ' + $seconds + ' s') }
    return ('下载失败 / download failed: ' + $msg)
}

function Show-Header {
    Write-Host ''
    Write-Host '  ================================================' -ForegroundColor Cyan
    Write-Host '   B站视频/音频下载器 · 一键安装' -ForegroundColor Cyan
    Write-Host '   Bilibili Video/Audio Downloader - One-click setup' -ForegroundColor Cyan
    Write-Host '  ================================================' -ForegroundColor Cyan
    Write-Host ('   安装目录 / Install folder: ' + $Target)
    Write-Host ''
}

function Fail([string]$zh, [string]$en) {
    Write-Host ''
    Write-Host ('  [!] ' + $zh) -ForegroundColor Yellow
    Write-Host ('  [!] ' + $en) -ForegroundColor Yellow
    Write-Host ('      安装目录 / Install folder: ' + $Target)
    Write-Host '      如已解压完成，可直接在扩展页用「加载已解压的扩展程序」选择它。'
    Write-Host '      If the files are already unpacked, pick that folder via "Load unpacked" on the extensions page.'
    Write-Host ''
    exit 1
}

Show-Header

# ---------- 1. 取安装包 / obtain the package ----------
if (Test-Path -LiteralPath $Local) {
    Write-Host '  [1/4] 使用同目录的 extension.zip（离线模式）'
    Write-Host '  [1/4] Using the extension.zip next to this script (offline mode)'
    Copy-Item -LiteralPath $Local -Destination $Zip -Force
} else {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'

    $timeout = 20
    Write-Host ('  [1/4] 正在从 GitHub 下载最新版（最多等 ' + $timeout + ' 秒）…')
    Write-Host ('  [1/4] Downloading the latest build from GitHub (up to ' + $timeout + ' s) ...')
    $err = Save-WithTimeout $Url $Zip $timeout
    if ($err -ne '') {
        # GitHub 直连超时/失败 → 改用国内镜像直链（与扩展「直链」按钮用同一个镜像）
        # GitHub timed out or failed -> retry through the mainland mirror (same one as the extension's direct link)
        Write-Host '  GitHub 直连超时或失败，改用国内镜像（gh-proxy.org）重试 …' -ForegroundColor Yellow
        Write-Host '  GitHub failed or timed out; retrying via the mainland mirror (gh-proxy.org) ...' -ForegroundColor Yellow
        $err = Save-WithTimeout ($Mirror + $Url) $Zip 60
        if ($err -ne '') {
            Fail ('下载失败：' + $err + '。请检查网络后重试，或手动下载扩展 zip。') ('Download failed: ' + $err + '. Check your network and retry, or download the extension zip manually.')
        }
        Write-Host '  已从国内镜像下载完成。'
        Write-Host '  Downloaded via the mainland mirror.'
    }
}

# ---------- 2. 清空 + 解压 / clean + unpack ----------
Write-Host '  [2/4] 解压到安装目录 …'
Write-Host '  [2/4] Unpacking into the install folder ...'
try {
    if (Test-Path -LiteralPath $Target) {
        Remove-Item -LiteralPath $Target -Recurse -Force
    }
    Expand-Archive -LiteralPath $Zip -DestinationPath $Target -Force
} catch {
    Fail ('解压失败：' + $_.Exception.Message) ('Unpack failed: ' + $_.Exception.Message)
} finally {
    Remove-Item -LiteralPath $Zip -Force -ErrorAction SilentlyContinue
}

$Manifest = Join-Path $Target 'manifest.json'
if (-not (Test-Path -LiteralPath $Manifest)) {
    Fail '解压后没有找到 manifest.json，安装包可能不完整。' 'manifest.json is missing after unpacking -- the package may be incomplete.'
}

# ---------- 3. 读版本 / read the version ----------
$Version = '未知 / unknown'
try {
    $Version = (Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json).version
} catch { }
Write-Host ('  [3/4] 扩展版本 / Extension version: v' + $Version)

# ---------- 4. 打开扩展页 / open the extensions page ----------
Write-Host '  [4/4] 打开扩展管理页 …'
Write-Host '  [4/4] Opening the extensions page ...'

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
    Write-Host ('  检测到默认浏览器 / Default browser: ' + [IO.Path]::GetFileName($DefaultExe))
    $Browser = $DefaultExe
    if ($DefaultName -eq 'msedge') { $ExtUrl = 'edge://extensions' }
} elseif ($DefaultName -eq 'firefox') {
    Write-Host '  检测到默认浏览器是 Firefox —— 本包是 Chromium 版，装不进去。' -ForegroundColor Yellow
    Write-Host '  Default browser is Firefox -- this package is the Chromium build and cannot load there.' -ForegroundColor Yellow
    Write-Host '  火狐请用 Firefox 版（.xpi）；下面改为打开已安装的 Chrome / Edge。' -ForegroundColor Yellow
    Write-Host '  For Firefox use the Firefox build (.xpi); falling back to an installed Chrome / Edge below.' -ForegroundColor Yellow
} elseif ($Unsupported) {
    Write-Host ('  默认浏览器是 ' + [IO.Path]::GetFileName($DefaultExe) + '，装不了本扩展，改为查找 Chrome / Edge。')
    Write-Host ('  Default browser is ' + [IO.Path]::GetFileName($DefaultExe) + ', which cannot load this extension; looking for Chrome / Edge instead.')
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
        Write-Host '  [!] The browser could not open the extensions page; open chrome://extensions manually.' -ForegroundColor Yellow
    }
} else {
    Write-Host '  [!] 没找到 Chrome / Edge，请手动打开 chrome://extensions 或 edge://extensions' -ForegroundColor Yellow
    Write-Host '  [!] No Chrome / Edge found; open chrome://extensions or edge://extensions manually.' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '  ------------------------------------------------'
Write-Host '  还差最后 3 步（浏览器要求手动确认，无法自动完成）：'
Write-Host '  Last 3 steps (the browser requires these to be done by hand):'
Write-Host ''
Write-Host '    1. 打开右上角的「开发者模式」开关'
Write-Host '       Turn on the "Developer mode" switch at the top right'
Write-Host '    2. 点「加载已解压的扩展程序」'
Write-Host '       Click "Load unpacked"'
Write-Host '    3. 选择这个文件夹：'
Write-Host '       Pick this folder:'
Write-Host ('       ' + $Target) -ForegroundColor Green
Write-Host ''
Write-Host '  装好之后：打开任意 B 站视频页，右下角就会出现下载面板。'
Write-Host '  Once loaded: open any Bilibili video page; the download panel appears at the bottom right.'
Write-Host ''
Write-Host '  以后更新：重新运行本脚本，然后在扩展卡片上点「重新加载」即可，不需要再选文件夹。'
Write-Host '  To update later: run this script again, then click "Reload" on the extension card -- no folder picking.'
Write-Host ''
Write-Host '  注意：Chrome 只在「开发者模式」开着时才启用这类扩展，请不要关掉它。'
Write-Host '  Note: Chrome only keeps unpacked extensions enabled while Developer mode is on; keep it on.'
Write-Host '  ------------------------------------------------'
Write-Host ''
exit 0
