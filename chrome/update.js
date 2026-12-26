// ===========================================================================
// update.js —— 更新提醒的纯逻辑（版本比较 / 安装包挑选，可在 Node 里单测）
// update.js -- pure helpers for the update reminder (version compare / asset pick, Node-testable)
// ===========================================================================

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.BiliUpdate = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function normalize(version) {
        return String(version == null ? '' : version).trim().replace(/^v/i, '');
    }

    function parts(version) {
        return normalize(version).split('.').map(function (p) {
            var n = parseInt(p, 10);
            return isNaN(n) ? 0 : n;
        });
    }

    // latest > current 返回 true；只比较数字段，忽略 v 前缀与多余段
    // true when latest > current; numeric segments only, v prefix and extra segments ignored
    function isNewer(latest, current) {
        var a = parts(latest);
        var b = parts(current);
        var len = Math.max(a.length, b.length);
        for (var i = 0; i < len; i++) {
            var x = a[i] || 0;
            var y = b[i] || 0;
            if (x !== y) return x > y;
        }
        return false;
    }

    // 有新版、且没有被用户「这个版本先不更新」跳过时才提示
    // Prompt only when a newer version exists and was not skipped for this exact version
    function shouldPrompt(latest, current, skipped) {
        if (!isNewer(latest, current)) return false;
        if (skipped && normalize(skipped) === normalize(latest)) return false;
        return true;
    }

    function assetName(version, firefox) {
        return 'Bilibili-Video-Downloader-' + (firefox ? 'Firefox' : 'Browser-Extension') +
            '-v' + normalize(version) + (firefox ? '.xpi' : '.zip');
    }

    function hostAssetName(version, firefox, full) {
        return 'bili-dl-native-host' + (firefox ? '-firefox' : '') +
            '-v' + normalize(version) + (full ? '-full' : '') + '.zip';
    }

    // Chromium 专属：一键安装包（里面是 install-chromium.cmd + .ps1）。
    // Firefox 没有这个包 —— .xpi 本身就是双击安装，不需要额外包装。
    // Chromium only: the one-click installer (install-chromium.cmd + .ps1).
    // Firefox has no such package -- an .xpi already installs on double-click.
    function quickInstallAssetName(version) {
        return 'bili-dl-chromium-quick-install-v' + normalize(version) + '.zip';
    }

    // 用清单字段 / 扩展 URL 判断发行版；绝不看 window.browser ——
    // 某些 Chromium 浏览器也定义了 browser 兼容对象，会把 Chromium 误判成 Firefox。
    // Identify the edition from manifest fields / extension URL, never from window.browser:
    // some Chromium browsers also expose a browser compatibility object.
    function isFirefoxBuild(manifest, extensionUrl) {
        if (manifest && manifest.browser_specific_settings && manifest.browser_specific_settings.gecko) return true;
        return String(extensionUrl || '').indexOf('moz-extension://') === 0;
    }

    // 只用于按钮文案 / 提示；安装包仍按 Chromium / Firefox 两种版本区分
    // Used for labels only; packages are still chosen by the Chromium / Firefox edition
    function browserLabel(ua, manifestName, hasBrave) {
        var u = String(ua || '');
        var name = String(manifestName || '');
        if (/火狐|Firefox/i.test(name) || /Firefox\//.test(u)) return 'Firefox';
        if (/Edg\//.test(u)) return 'Edge';
        if (/OPR\//.test(u)) return 'Opera';
        if (/Vivaldi\//.test(u)) return 'Vivaldi';
        if (hasBrave || /Brave/.test(u)) return 'Brave';
        if (/Chrome\//.test(u)) return 'Chrome';
        return 'Chromium';
    }

    // assets 来自 GitHub Releases API：{ name, browser_download_url }
    // assets come from the GitHub Releases API: { name, browser_download_url }
    function assetUrl(assets, name) {
        var list = Array.isArray(assets) ? assets : [];
        if (!name) return '';
        for (var i = 0; i < list.length; i++) {
            var a = list[i];
            if (!a || a.name !== name) continue;
            return a.url || a.browser_download_url || '';
        }
        return '';
    }

    function pickAsset(assets, version, firefox) {
        return assetUrl(assets, assetName(version, firefox));
    }

    // 资产名 → 角色 id（更新弹窗据此显示当前语言的易懂名称与说明；也用于排序）
    // Asset name -> role id (the update dialog shows a localised label/description per role,
    // and sorts by it). Full packages must be tested before slim ones -- both end in .zip.
    function assetRole(name) {
        var n = String(name || '');
        if (/^Bilibili-Video-Downloader-Browser-Extension-v[^/]+\.zip$/i.test(n)) return 'chromiumExt';
        if (/^bili-dl-chromium-quick-install-v[^/]+\.zip$/i.test(n)) return 'chromiumQuick';
        if (/^bili-dl-chromium-latest\.zip$/i.test(n)) return 'chromiumLatest';
        if (/^Bilibili-Video-Downloader-Firefox-v[^/]+\.xpi$/i.test(n)) return 'firefoxExt';
        if (/^bili-dl-native-host-firefox-v[^/]+-full\.zip$/i.test(n)) return 'hostFirefoxFull';
        if (/^bili-dl-native-host-firefox-v[^/]+\.zip$/i.test(n)) return 'hostFirefoxSlim';
        if (/^bili-dl-native-host-v[^/]+-full\.zip$/i.test(n)) return 'hostChromiumFull';
        if (/^bili-dl-native-host-v[^/]+\.zip$/i.test(n)) return 'hostChromiumSlim';
        return '';
    }

    return {
        normalize: normalize,
        isNewer: isNewer,
        shouldPrompt: shouldPrompt,
        assetName: assetName,
        hostAssetName: hostAssetName,
        quickInstallAssetName: quickInstallAssetName,
        isFirefoxBuild: isFirefoxBuild,
        browserLabel: browserLabel,
        assetUrl: assetUrl,
        pickAsset: pickAsset,
        assetRole: assetRole
    };
});
