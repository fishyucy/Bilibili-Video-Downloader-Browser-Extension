// ===========================================================================
// content.js —— B 站视频/音频下载器 · 页面内容脚本
// content.js -- Bilibili video/audio downloader, page content script
//
// （本文件由 Chrome 版与 Firefox 版共用，逻辑完全一致，平台差异只在注释里说明；
//   两版是兄弟项目，不是新旧关系。）
// (Shared by the Chrome and Firefox editions with identical logic; platform differences are
//  noted in comments only. The two editions are siblings, not old-and-new.)
//
// 职责：在视频页注入右下角面板（档位菜单 / 下载按钮 / 暂停取消），
// Job: inject the bottom-right panel into a video page (tier menu / download buttons / pause+cancel),
//       解析分P、取流、下载、合并；耗时与跨域受限的部分交给后台 Service Worker，
//   resolve parts, fetch streams, download and merge; the slow, CORS-constrained parts go to the background SW,
//       装了 native-host 时优先走原生 FFmpeg。
//   and the native FFmpeg host is preferred when native-host is installed.
//
// 依赖同目录下按 manifest.json 顺序先加载的模块（挂到 window 上）：
// Depends on sibling modules loaded first in manifest.json order (each attached to window):
//   quality.js  画质/音质纯逻辑（选流、编码识别、诊断文案）
//   quality.js  pure quality/tier logic (stream picking, codec detection, diagnostic text)
//   wbi.js      WBI 签名
//   wbi.js      WBI signature
//   muxer.js    分片 MP4 重封装
//   muxer.js    fragmented-MP4 remux
// ===========================================================================

(function () {
    'use strict';

    // 启动横幅：装好后控制台第一行就能看到版本号，方便确认浏览器跑的是哪份代码
    // Startup banner: the version shows up on the first console line, making it obvious which
    // copy of the code the browser actually loaded
    let EXT_VERSION = '?';
    try { EXT_VERSION = chrome.runtime.getManifest().version; } catch (e) { /* 扩展上下文异常 / extension context gone */ }

    const I18N = window.BiliI18n;
    // 偏好键提前声明，避免初始化日志里的 currentLang() 触发 const 暂时性死区。
    // Declared up front so the startup-log currentLang() call cannot hit the const TDZ.
    const PREFS_KEY = 'bili-dl:quality-prefs';
    // 已显示的更新弹窗保留文案节点，切换语言时就地刷新；否则弹窗会停在打开时的那门语言。
    // The visible update dialog keeps its text nodes so a language switch can refresh them in
    // place; otherwise the dialog would stay in whatever language it was opened with.
    let updatePromptRefs = null;
    function detectBrowserLang() {
        const nav = (typeof navigator !== 'undefined') ? navigator : {};
        const lang = (nav.languages && nav.languages[0]) || nav.language || 'zh';
        return I18N && I18N.detect ? I18N.detect(lang) : 'zh';
    }
    function currentLang() {
        const el = document.getElementById('bili-dl-lang');
        if (el && (el.value === 'zh' || el.value === 'en')) return el.value;
        const detected = detectBrowserLang();
        if (!I18N || !I18N.resolveLang) return detected;
        const prefs = loadPrefs();
        const res = I18N.resolveLang(detected, prefs.lang, prefs.browserLang);
        if (res.patch) updatePrefs(res.patch);   // 浏览器语言变化时写回新语言与基线 / persist on browser-language change
        return res.lang;
    }
    function t(key, vars) {
        return I18N ? I18N.t(currentLang(), key, vars) : key;
    }

    // 控制台日志中英双语：把 [bili-dl] 日志里的中文短语就地改成「中文 / English」。
    // Console logs become bilingual: rewrite known Chinese phrases inside [bili-dl] logs in place.
    // 长短语先替换，避免短词拆散长词；动态值（数字、URL、文件名）保持原样。
    // Longest phrases first so short ones cannot split a longer match; dynamic values are untouched.
    (function wrapConsoleI18n() {
        if (!I18N || !I18N.logPhrases) return;
        const phrases = I18N.logPhrases;
        const keys = Object.keys(phrases).filter(k => phrases[k]).sort((a, b) => b.length - a.length);
        if (!keys.length) return;
        const M = String.fromCharCode(1);   // 占位符 / placeholder sentinel
        ['log', 'warn', 'error'].forEach(level => {
            const orig = console[level].bind(console);
            console[level] = function (...args) {
                if (!args.length || typeof args[0] !== 'string') return orig(...args);
                const s = args[0];
                if (s.indexOf('[bili-dl]') !== 0 && s.indexOf('✅') !== 0) return orig(...args);
                let out = s;
                const hits = [];
                keys.forEach((k, i) => {
                    if (out.indexOf(k) >= 0) { out = out.split(k).join(M + i + M); hits.push(i); }
                });
                hits.forEach(i => { out = out.split(M + i + M).join(keys[i] + ' / ' + phrases[keys[i]]); });
                args[0] = out;
                return orig(...args);
            };
        });
    })();

    console.log('[bili-dl] 内容脚本已加载 v' + EXT_VERSION + '（' + location.href.split('?')[0] + '）· 语言: ' + (currentLang() === 'en' ? 'English / 英文' : '中文 / Chinese'));


    // ===================== 工具函数 =====================
    // ===================== Utilities =====================
    // 只剔除 Windows 文件名真正非法的字符，保留中文、空格和【】（）等全角符号，保证标题可读
    // Strip only characters Windows truly forbids; keep CJK, spaces and full-width punctuation so titles stay readable
    function sanitizeFilename(name, maxLen) {
        const len = maxLen || 60;
        const cleaned = String(name || '')
            .replace(/[\\/:*?"<>|]/g, '')      // Windows 非法字符 / illegal on Windows
            .replace(/[\u0000-\u001F\u007F]/g, '')  // 控制字符 / control characters
            .replace(/\s+/g, ' ')              // 折叠连续空白 / collapse runs of whitespace
            .trim()
            .replace(/^[.\s]+|[.\s]+$/g, '');  // 去掉首尾的点与空格（Windows 不允许以点结尾） / trim leading/trailing dots and spaces (Windows forbids a trailing dot)
        return cleaned.slice(0, len) || 'bilibili_video';
    }

    // 统一提示出口：一律使用右下角浮层。
    // 为什么不再用弹窗（alert）：页面被浏览器限制为沙箱时（实测两种情形：顶层 CSP sandbox、
    // 嵌套沙箱 iframe），alert 会被「静默忽略」——只往控制台写一条
    // "Ignored call to 'alert()'..."，既不弹窗也不抛异常，从 JS 里无法探测；
    // 与其在部分环境丢提示，不如统一走浮层（任何环境都渲染，长内容还可复制）。
    // Single exit point for messages: always the bottom-right toast.
    // Why alert is gone: in a sandboxed document (measured for both a top-level CSP sandbox
    // and a nested sandboxed iframe) the browser SILENTLY ignores alert -- it only logs
    // "Ignored call to 'alert()'..." and neither shows a dialog nor throws, and JS cannot
    // detect it. Rather than losing notices in some environments, every message goes
    // through the toast (renders everywhere, long text stays copyable).
    function notify(msg) {
        showToast(String(msg));
    }

    // 页面内浮层：不依赖面板样式，也不需要 allow-modals 权限；点一下可关掉
    // （现为所有提示的唯一出口，见上面的 notify()；沙箱环境里只有它靠得住）
    // In-page toast: independent of the panel styles, needs no allow-modals, click to dismiss
    // (now the single path for every notice, via notify() above; the only one that survives sandboxes)
    function showToast(msg) {
        try {
            let box = document.getElementById('bili-dl-toast');
            if (!box) {
                box = document.createElement('div');
                box.id = 'bili-dl-toast';
                box.style.cssText = [
                    'position:fixed', 'right:18px', 'bottom:18px', 'z-index:2147483647',
                    'max-width:420px', 'max-height:60vh', 'overflow:auto',
                    'padding:12px 14px', 'border-radius:8px',
                    'background:rgba(20,24,32,.96)', 'color:#fff',
                    'font:12px/1.6 Consolas,Menlo,monospace', 'white-space:pre-wrap',
                    'box-shadow:0 8px 28px rgba(0,0,0,.5)', 'border:1px solid rgba(0,161,214,.6)',
                    'cursor:pointer'
                ].join(';');
                box.addEventListener('click', () => { box.style.display = 'none'; });
                // 正常在 document_idle 运行，body 已存在；万一没有就挂到 html 根上
                // Normally runs at document_idle with body present; if not, attach to the root element
                (document.body || document.documentElement).appendChild(box);
            }
            box.title = t('toastCloseTitle');
            box.textContent = msg;
            box.style.display = 'block';
            // 记住这条浮层是用哪门语言生成的，切换语言时据此决定要不要收起（见 resetToastLang）
            // Remember which language produced this toast; resetToastLang decides whether to hide it
            showToast._lang = currentLang();
            // 短消息 12 秒后自动收起；长消息（例如通道 C 的 FFmpeg 命令）留在原地等点击，
            // 否则还没看完就消失了。
            // Short messages auto-hide after 12s; long ones (e.g. the channel-C ffmpeg
            // command) wait for a click, so they are not gone before they are read.
            clearTimeout(showToast._timer);
            showToast._timer = null;
            if (String(msg).length <= 160) {
                showToast._timer = setTimeout(() => { box.style.display = 'none'; }, 12000);
            }
        } catch (e) {
            // 连浮层都插不进去（极罕见），至少保证控制台有记录
            // If even the toast cannot be inserted (very rare), at least log it
            console.log('[bili-dl] 提示：' + msg);
        }
    }

    // 从页面标题兜底解析视频主标题（接口取不到时才用）
    // Fallback: parse the main title from the page title (used only when the API gives none)
    function parseMainTitleFromDocument() {
        const pageTitle = document.title || '';
        const patterns = [
            /^(.+?)\s*_\s*B站/,
            /^(.+?)_-/,
            /^(.+?)\s*_\s*哔哩哔哩/,
            /^(.+?)\s*-\s*哔哩哔哩/,
            /^(.+?)\s*_\s*bilibili/i
        ];
        for (let i = 0; i < patterns.length; i++) {
            const m = pageTitle.match(patterns[i]);
            if (m && m[1] && m[1].trim()) return m[1].trim();
        }
        return '';
    }

    // 从URL提取BV号和当前分P页码
    // Extract the BV id and the current part number from the URL
    function getBvidAndPage() {
        const bvidMatch = location.href.match(/BV([a-zA-Z0-9]+)/);
        const bvid = bvidMatch ? 'BV' + bvidMatch[1] : '';
        const urlParams = new URLSearchParams(window.location.search);
        let p = parseInt(urlParams.get('p'), 10);
        if (isNaN(p) || p < 1) p = 1;
        return { bvid, p };
    }

    // ===================== 获取分P列表 =====================
    // ===================== Fetch the part list =====================
    // 通过 pagelist 接口获取该BV下所有分P的 cid 和 part 标题
    // Use the pagelist endpoint to get every part's cid and part title for this BV
    async function getPageList(bvid) {
        // 不要手写 Referer 头：它属于浏览器「禁止修改头」，fetch 里写了也会被悄悄丢弃。
        // 页面自己的 Referer / Cookie 由浏览器自动携带，这里直接省掉。
        // No manual Referer header: it is a forbidden header name and is silently dropped when set
        // via fetch. The browser already sends the page's own Referer / cookies, so it is omitted.
        const res = await fetch(`https://api.bilibili.com/x/player/pagelist?bvid=${bvid}`).then(r => r.json());
        if (res.code !== 0) throw new Error('获取分P列表失败');
        return res.data; // [{ cid, part, page, ... }, ...]
    }

    // 获取当前分P的信息（cid + 标题）
    // Info for the current part (cid + title)
    async function getCurrentPageInfo() {
        const { bvid, p } = getBvidAndPage();
        if (!bvid) throw new Error('未识别到BV号');

        const pages = await getPageList(bvid);
        if (!pages || pages.length === 0) throw new Error('分P列表为空');

        // p 从1开始，数组索引 p-1
        // p is 1-based, so the array index is p-1
        const page = pages[p - 1] || pages[0];

        // 获取 aid 与视频主标题
        // Fetch the aid and the video's main title
        const viewRes = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`).then(r => r.json());
        const aid = viewRes.code === 0 ? viewRes.data.aid : '';
        const rawMainTitle = (viewRes.code === 0 && viewRes.data && viewRes.data.title)
            ? String(viewRes.data.title).trim()
            : '';
        // 优先用接口返回的标题，取不到再退回解析页面标题
        // Prefer the title from the API; fall back to parsing the page title
        const mainTitle = sanitizeFilename(rawMainTitle || parseMainTitleFromDocument(), 80);

        // 分P名：仅多P视频才拼到文件名里
        // Part name: only appended to the filename for multi-part videos
        const partTitle = page.part ? page.part.trim() : `P${p}`;
        const cleanPart = sanitizeFilename(partTitle, 40);
        const hasMultiPage = pages.length > 1;

        let title;
        if (mainTitle) {
            title = (hasMultiPage && cleanPart) ? `${mainTitle}_${cleanPart}` : mainTitle;
        } else {
            title = cleanPart || `P${p}`;
        }

        return {
            aid,
            bvid,
            cid: page.cid,
            title,
            p,
            total: pages.length
        };
    }

    // 统一拼输出文件名：单P视频不带 P 号（多P才带），也不再拼 audio / video / merged 之类后缀。
    // 只有通道 C 的兜底合并结果需要多一个「完整版」标记 —— 否则会和它的两个输入文件同名，
    // ffmpeg 会直接报「输出文件与输入文件相同」。
    // Single source of truth for output names: only multi-part videos carry a P marker, and no
    // audio / video / merged type suffix is appended any more. The one exception is the channel-C
    // fallback merge output, which needs a distinct name or ffmpeg refuses to run
    // ("output file same as input").
    function outputName(info, ext, suffix) {
        const partTag = info.total > 1 ? `_p${info.p}` : '';
        return `${info.title}${partTag}${suffix || ''}.${ext}`;
    }

    // ===================== 画质 / 音质 =====================
    // ===================== Quality / audio tiers =====================
    // fnval 位标志：DASH(16) + HDR(64) + 4K(128) + 杜比音频(256) + 杜比视界(512) + 8K(1024) + AV1(2048)
    // fnval bit flags: DASH(16) + HDR(64) + 4K(128) + Dolby audio(256) + Dolby Vision(512) + 8K(1024) + AV1(2048)
    // 全开才能让接口把账号权限内的最高档流都返回出来
    // All bits on, otherwise the API will not return every tier the account is entitled to
    const PLAYURL_FNVAL = 4048;

    // 纯逻辑都放在 quality.js 里（可单测），这里取本地别名，调用处保持简洁
    // All pure logic lives in quality.js (unit-testable); local aliases keep the call sites tidy
    const Q = window.BiliQuality;
    if (!Q) {
        console.error('[bili-dl] quality.js 未加载（请检查 manifest.json 的 content_scripts 顺序）');
        return;
    }
    const VIDEO_QUALITY_NAMES = Q.VIDEO_QUALITY_NAMES;
    const AUDIO_QUALITY_NAMES = Q.AUDIO_QUALITY_NAMES;
    const qualityLabel = Q.qualityLabel;
    const kbps = Q.kbps;
    const codecFamily = Q.codecFamily;
    const optionValue = Q.optionValue;
    const optionLabel = Q.optionLabel;
    const pickBest = Q.pickBest;
    const pickByKey = Q.pickByKey;
    const sortStreams = Q.sortStreams;
    const streamUrls = Q.streamUrls;
    const collectAudio = Q.collectAudio;

    // 英文档位名：只翻译中文专有档位，其余（240P/4K/HDR…）保持原样
    // English tier names: only the Chinese proprietary tiers are translated
    const VIDEO_QUALITY_NAMES_EN = Object.assign({}, VIDEO_QUALITY_NAMES, { 126: 'Dolby Vision' });
    const AUDIO_QUALITY_NAMES_EN = Object.assign({}, AUDIO_QUALITY_NAMES, { 30250: 'Dolby Atmos', 30251: 'Hi-Res Lossless' });
    function vNames() { return currentLang() === 'en' ? VIDEO_QUALITY_NAMES_EN : VIDEO_QUALITY_NAMES; }
    function aNames() { return currentLang() === 'en' ? AUDIO_QUALITY_NAMES_EN : AUDIO_QUALITY_NAMES; }

    // 杜比视界（id 126）在不支持 DV 的播放器上可能偏色，介意的话改成 true
    // Dolby Vision (id 126) can shift colours on players without DV support; set to true if that bothers you
    const EXCLUDE_DOLBY_VISION = false;

    // 账号状态 + WBI 密钥：一次 nav 请求同时拿到，缓存 10 分钟
    // Account state + WBI keys come from one nav request, cached for 10 minutes
    // 账号状态直接决定能拿到几档画质（未登录 480P 封顶，登录 1080P，大会员 4K/8K）
    // Account state decides the tier ceiling: anonymous 480P, logged in 1080P, premium 4K/8K
    let navCache = { at: 0, account: null, mixinKey: '' };
    const NAV_TTL = 10 * 60 * 1000;

    async function getNavInfo() {
        if (navCache.at && (Date.now() - navCache.at) < NAV_TTL) return navCache;

        let nav = null;
        try {
            nav = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' })
                .then(r => r.json());
        } catch (e) {
            console.warn('[bili-dl] nav 接口请求失败（不影响下载，只是缺少 WBI 密钥）：', e && e.message);
        }

        // 未登录时 nav 的 code 是 -101，但 data.wbi_img 依然会返回，所以不能只看 code
        // When logged out nav returns code -101 yet data.wbi_img is still present, so never trust code alone
        const data = (nav && nav.data) || null;
        const wbi = data && data.wbi_img;
        let mixinKey = '';
        if (wbi && wbi.img_url && wbi.sub_url && window.BiliWbi) {
            mixinKey = window.BiliWbi.mixinKeyFromUrls(wbi.img_url, wbi.sub_url);
        }

        navCache = { at: Date.now(), account: data, mixinKey: mixinKey };
        if (data) {
            console.log(`[bili-dl] 账号状态：${data.isLogin ? ('已登录 ' + (data.uname || '')) : '未登录'}` +
                `，大会员=${data.vipStatus ? '是' : '否'}，WBI 密钥=${mixinKey ? '已获取' : '未获取'}`);
        }
        return navCache;
    }

    function logAvailableStreams(dash) {
        const v = (dash.video || []).map(s =>
            `${qualityLabel(VIDEO_QUALITY_NAMES, s.id)}/${s.width}x${s.height}/${codecFamily(s.codecs)}/${kbps(s.bandwidth)}`);
        const a = collectAudio(dash).map(s =>
            `${qualityLabel(AUDIO_QUALITY_NAMES, s.id)}/${codecFamily(s.codecs)}/${kbps(s.bandwidth)}`);
        console.log('[bili-dl] 接口返回的视频流：' + (v.length ? v.join('  |  ') : '无'));
        console.log('[bili-dl] 接口返回的音频流：' + (a.length ? a.join('  |  ') : '无'));
    }

    // ===================== 获取 DASH 播放地址 =====================
    // ===================== Fetch the DASH playback URLs =====================
    // 单次取流请求：优先带 WBI 签名的现行接口，失败退旧接口，再失败退匿名。
    // One stream request: prefer the current WBI-signed endpoint, fall back to the legacy one, then to anonymous.
    // 关键：必须带 Cookie（credentials: 'include'）。fetch 默认是 same-origin，
    // Critical: cookies must be sent (credentials: 'include'). fetch defaults to same-origin and
    // 而 api.bilibili.com 相对页面属跨域 → 默认不会发 SESSDATA，等于匿名请求，
    // api.bilibili.com is cross-origin from the page, so SESSDATA is dropped by default = an anonymous
    // 那样无论 qn 填多少，B 站都只给 480P。
    // request, and no matter what qn says Bilibili then caps you at 480P.
    async function requestPlayUrl(bvid, cid, params) {
        const q = Object.assign({ bvid: bvid, cid: cid }, params);
        const nav = await getNavInfo();
        let res = null;

        if (nav.mixinKey && window.BiliWbi) {
            try {
                const query = window.BiliWbi.signedQuery(q, nav.mixinKey);
                res = await fetch(`https://api.bilibili.com/x/player/wbi/playurl?${query}`, {
                    credentials: 'include'
                }).then(r => r.json());
                // 匿名请求有时 code=0 却只给 v_voucher（风控凭证）而没有 dash；
                // 这种情况必须当失败处理，否则会误报「该视频没有 DASH 流」。
                // Anonymous requests sometimes return code=0 with only v_voucher (risk control)
                // and no dash; treat that as a failure instead of reporting "no DASH stream".
                if (!res || res.code !== 0 || !(res.data && res.data.dash)) {
                    console.warn(`[bili-dl] wbi 接口返回 ${res && res.code} ${res && res.message}` +
                        `${res && res.data && !res.data.dash ? '（无 dash，可能触发风控）' : ''}，改用旧接口`);
                    res = null;
                }
            } catch (e) {
                console.warn('[bili-dl] wbi 接口请求异常，改用旧接口：', e && e.message);
                res = null;
            }
        }

        if (!res) {
            const qs = Object.keys(q).sort().map(k =>
                encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&');
            const url = 'https://api.bilibili.com/x/player/playurl?' + qs;
            try {
                res = await fetch(url, {
                    credentials: 'include'
                }).then(r => r.json());
            } catch (e) {
                // 万一服务端没给 Access-Control-Allow-Credentials，退回匿名请求（画质会被限制，但至少能用）
                // If the server ever omits Access-Control-Allow-Credentials, retry anonymously (quality suffers, but it works)
                console.warn('[bili-dl] 带凭据请求被拒，退回匿名请求（画质将受限）：', e && e.message);
                res = await fetch(url).then(r => r.json());
            }
        }

        if (!res || res.code !== 0) {
            throw new Error('获取播放地址失败: ' + ((res && (res.message || res.code)) || '无响应'));
        }
        const dash = res.data && res.data.dash;
        if (!dash) throw new Error('该视频没有 DASH 流（可能是受限内容或需要更高权限）');
        return dash;
    }

    // --------------------------------------------------- Hi-Res 触发条件探测
    // --------------------------------------------------- Hi-Res trigger probe
    // 官方文档里 fnval 没有「无损音频」位（已知位是 1/16/64/128/256/512/1024/2048/16384，
    // The official docs have no "lossless audio" fnval bit (known bits are 1/16/64/128/256/512/1024/2048/16384,
    // 4096 与 8192 是空档），而 4K/HDR/8K 都要求「qn=对应档位」。
    // leaving 4096 and 8192 unused), while 4K/HDR/8K each demand "qn = that tier".
    // 实测：大会员账号下杜比全景声能拿到，但 flac.display=true 却 flac.audio=null。
    // Measured: on a premium account Dolby Atmos comes through, yet flac.display=true with flac.audio=null.
    // 所以这里用几组候选参数实测，哪组真能拿到无损音轨就记住哪组。
    // So we probe a few candidate parameter sets and remember whichever one actually returns the lossless track.
    // 注意：不改主请求的参数，避免为了音频反而压低视频档位；探测只取音轨。
    // Note: the main request keeps its parameters -- chasing audio must not lower the video tier; probes fetch audio only.
    const HIRES_ATTEMPTS = [
        { tag: 'qn=30251', params: { qn: 30251, fnval: PLAYURL_FNVAL, fnver: 0, fourk: 1 } },
        { tag: 'qn=30251&fnval|4096', params: { qn: 30251, fnval: PLAYURL_FNVAL | 4096, fnver: 0, fourk: 1 } },
        { tag: 'fnval|4096', params: { qn: 127, fnval: PLAYURL_FNVAL | 4096, fnver: 0, fourk: 1 } },
        { tag: 'qn=30251&fnval|8192', params: { qn: 30251, fnval: PLAYURL_FNVAL | 8192, fnver: 0, fourk: 1 } }
    ];
    // 已实测确认：网页端接口不下发 Hi-Res 音轨（详见 navCache 里的诊断说明），
    // Confirmed by measurement: the web API never serves the Hi-Res track (see the diagnosis in navCache),
    // 所以探测默认关闭，避免每条有无损音轨的视频白跑 5 次请求。
    // so the probe is off by default to spare 5 pointless requests on every lossless-capable video.
    // 若日后 B 站网页端开放了该音轨，把它改成 true 即可自动找出可用的参数组合。
    // If Bilibili ever opens it up on the web, flip this to true and the probe finds the working parameter set.
    const HIRES_PROBE = false;
    let hiresStrategy = '';          // 命中的参数组合 tag，命中后优先复用 / tag of the winning parameter set, reused first once found
    const hiresFailedVideos = {};    // 探测失败过的 bvid（按视频记，换个视频仍会再试一次） / bvids whose probe failed (per video, so other videos still get a try)

    const PLAYURL_KEY_PARAMS = ['qn', 'fnval', 'fnver', 'fourk', 'platform', 'otype',
        'session', 'high_quality', 'try_look', 'voice_balance'];

    // 网页播放器自己的取流请求就躺在性能记录里（含完整查询串），可以拿来对照：
    // The web player's own stream request sits in the performance timeline (full query string included),
    // 它带了什么参数、有没有我们没带的。这是判断「网页端到底能不能拿 Hi-Res」的关键依据。
    // showing exactly which parameters it sends. That is the key evidence for whether the web can get Hi-Res at all.
    function pagePlayerPlayUrlParams() {
        try {
            const entries = performance.getEntriesByType('resource')
                .filter(e => e.name.indexOf('playurl') >= 0);
            if (!entries.length) {
                console.log('[bili-dl] 未在性能记录里找到网页播放器的取流请求（可能已被缓冲区淘汰）');
                return null;
            }
            const last = entries[entries.length - 1];
            const u = new URL(last.name);
            const p = {};
            u.searchParams.forEach((v, k) => { p[k] = v; });

            console.log('[bili-dl] 网页播放器自己的取流请求：' + u.pathname);
            console.log('   ' + PLAYURL_KEY_PARAMS.filter(k => p[k] !== undefined)
                .map(k => k + '=' + p[k]).join('&'));
            const known = ['bvid', 'avid', 'cid', 'wts', 'w_rid'].concat(PLAYURL_KEY_PARAMS);
            const extra = Object.keys(p).filter(k => known.indexOf(k) < 0);
            if (extra.length) {
                console.log('[bili-dl] 播放器还带了这些参数（我们没带）：' +
                    extra.map(k => k + '=' + p[k]).join('&'));
            }
            return { params: p, url: last.name };
        } catch (e) {
            console.warn('[bili-dl] 读取播放器取流请求失败：', e && e.message);
            return null;
        }
    }

    function hasFlacAudio(dash) {
        return !!(dash && dash.flac && Array.isArray(dash.flac.audio) && dash.flac.audio.length);
    }

    async function probeHiRes(bvid, cid, dash) {
        if (!HIRES_PROBE) return;                                // 已确认网页接口拿不到，默认不做无用请求 / web API confirmed unable to serve it, so skip pointless requests
        if (!dash || !dash.flac || !dash.flac.display) return;   // 视频本身没有无损音轨 / this video has no lossless track
        if (hasFlacAudio(dash)) return;                          // 已经拿到了 / already obtained
        if (hiresFailedVideos[bvid]) return;                     // 这个视频已经试过，确实拿不到 / already probed for this video, genuinely unavailable

        // 命中过的组合排最前，避免每次重复试错
        // Put the previously winning combination first so we stop re-guessing every time
        const list = hiresStrategy
            ? HIRES_ATTEMPTS.filter(a => a.tag === hiresStrategy)
                .concat(HIRES_ATTEMPTS.filter(a => a.tag !== hiresStrategy))
            : HIRES_ATTEMPTS;

        // 先看网页播放器自己用的什么参数 —— 它要也要不到，就说明是端侧限制
        // First check what the player itself asks for -- if even that cannot get it, it is a client-side restriction
        console.log('[bili-dl] 视频有无损音轨但默认参数没返回，开始探测触发条件：' + list.map(a => a.tag).join(' / '));
        const player = pagePlayerPlayUrlParams();

        // 最直接的证据：把播放器那条请求原样重放一遍，看「网页端自己」到底拿到了什么
        // The most direct evidence: replay the player's own request verbatim to see what the web client really gets
        if (player && player.url) {
            try {
                const r = await fetch(player.url, { credentials: 'include' }).then(r => r.json());
                const d = r && r.data && r.data.dash;
                if (d && hasFlacAudio(d)) {
                    // 播放器自己那条请求能拿到 → 直接沿用
                    // The player's own request did get it -> reuse that result
                    hiresStrategy = '重放播放器请求';
                    dash.flac = d.flac;
                    return;
                }
            } catch (e) {
                console.warn('[bili-dl] 重放播放器请求失败：', e && e.message);
            }
        }

        if (player && player.params) {
            const src = player.params;
            const copy = { qn: 127, fnval: PLAYURL_FNVAL, fnver: 0, fourk: 1 };
            if (src.qn !== undefined) copy.qn = Number(src.qn);
            if (src.fnval !== undefined) copy.fnval = Number(src.fnval);
            if (src.fnver !== undefined) copy.fnver = Number(src.fnver);
            if (src.fourk !== undefined) copy.fourk = Number(src.fourk);
            list.push({ tag: '照抄播放器参数', params: copy });
        }

        for (let i = 0; i < list.length; i++) {
            try {
                const d = await requestPlayUrl(bvid, cid, list[i].params);
                if (hasFlacAudio(d)) {
                    hiresStrategy = list[i].tag;
                    dash.flac = d.flac;   // 并回主结果，菜单里就能列出 Hi-Res / merge back into the main result so the menu can list Hi-Res
                    console.log(`[bili-dl] ✅ Hi-Res 探测成功：「${list[i].tag}」拿到 ${d.flac.audio.length} 条无损音轨（已记住这组参数）`);
                    return;
                }
            } catch (e) {
                console.warn(`[bili-dl] Hi-Res 探测「${list[i].tag}」请求失败：`, e && e.message);
            }
        }
        hiresFailedVideos[bvid] = true;
        console.warn('[bili-dl] Hi-Res 探测：' + list.map(a => a.tag).join(' / ') + ' 都没拿到无损音轨（网页端不下发该音轨）');
    }

    async function getDashPlayUrl(bvid, cid) {
        await getNavInfo();
        const dash = await requestPlayUrl(bvid, cid, { qn: 127, fnval: PLAYURL_FNVAL, fnver: 0, fourk: 1 });

        // 必须在填充菜单之前探测，否则菜单里会缺 Hi-Res 这一档
        // The probe must run before the menu is filled, otherwise the Hi-Res option is missing from it
        await probeHiRes(bvid, cid, dash);

        logAvailableStreams(dash);
        populateStreamMenu(bvid, cid, dash);

        // 画质上不去时，说清楚是账号权限问题而不是脚本问题
        // When quality is capped, make it clear it is an account entitlement issue rather than a script problem
        if (dash.video && dash.video.length) {
            const top = pickBest(dash.video, 'video');
            if (top.id < 80) {
                const account = navCache.account;
                console.warn(`[bili-dl] 当前账号能拿到的最高画质只有 ${qualityLabel(VIDEO_QUALITY_NAMES, top.id)}。` +
                    (account && account.isLogin
                        ? '已登录但非大会员，1080P 以上（4K/8K/HDR/杜比）需要大会员。'
                        : '未登录状态下 B 站最高只给 480P；登录后可达 1080P，大会员可达 4K/8K。'));
            }
        }
        return dash;
    }

    function getBestVideoStream(dash) {
        if (!dash.video || !dash.video.length) return null;
        let list = dash.video;
        if (EXCLUDE_DOLBY_VISION) {
            const filtered = list.filter(s => s.id !== 126);
            if (filtered.length) list = filtered;
        }
        const chosen = currentSelection('video');
        const best = pickByKey(list, chosen, 'video');
        if (best.id === 126 && chosen === 'auto') {
            console.warn('[bili-dl] 自动选中的是杜比视界流，普通播放器可能偏色；可以在菜单里手动选其他档位');
        }
        console.log(`[bili-dl] 选中视频：${qualityLabel(VIDEO_QUALITY_NAMES, best.id)} ` +
            `${best.width}x${best.height} ${(best.codecs || '').split('.')[0]} ${kbps(best.bandwidth)}` +
            `（备用地址 ${streamUrls(best).length - 1} 个）`);
        return {
            urls: streamUrls(best),
            url: best.baseUrl,
            quality: best.id,
            bandwidth: best.bandwidth,
            codecs: best.codecs,
            width: best.width,
            height: best.height
        };
    }

    function getBestAudioStream(dash) {
        // Hi-Res 在 dash.flac.audio、杜比在 dash.dolby.audio，必须归集后才能选到
        // Hi-Res lives in dash.flac.audio and Dolby in dash.dolby.audio; they must be collected before they can be picked
        const list = collectAudio(dash);
        if (!list.length) return null;
        const best = pickByKey(list, currentSelection('audio'), 'audio');
        console.log(`[bili-dl] 选中音频：${qualityLabel(AUDIO_QUALITY_NAMES, best.id)} ` +
            `${(best.codecs || '').split('.')[0]} ${kbps(best.bandwidth)}` +
            `（备用地址 ${streamUrls(best).length - 1} 个）`);
        return {
            urls: streamUrls(best),
            url: best.baseUrl,
            quality: best.id,
            bandwidth: best.bandwidth,
            codecs: best.codecs
        };
    }

    // ===================== Blob 下载核心逻辑 =====================
    // ===================== Blob download core =====================
    // 拿到流数据（不落盘）：页面直连下载 → 失败则交给后台 Service Worker 兜底 → 仍为空则报错
    // Fetch stream data (no disk write): direct page download -> fall back to the background SW -> error if still empty
    // 依次尝试主地址与各备用 CDN 地址。高码率（4K/8K）文件常有单个节点抽风的情况，
    // Try the primary URL and every backup CDN in turn. On high-bitrate 4K/8K files a single node often misbehaves,
    // 有了 backupUrl 兜底就不必重新点一次。
    // and the backupUrl safety net saves you from clicking download again.
    async function fetchStreamBlob(urlOrUrls, filename, onProgress) {
        const urls = (Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]).filter(Boolean);
        if (!urls.length) throw new Error('没有可用的播放地址');

        let lastError = null;
        for (let i = 0; i < urls.length; i++) {
            try {
                if (i > 0) console.warn(`[bili-dl] 改用备用地址 ${i}/${urls.length - 1}`);
                return await fetchOneUrl(urls[i], filename, onProgress);
            } catch (e) {
                if (isCancelled(e)) throw e;   // 取消就不要再去试备用地址了 / on cancel, do not go on to the backup URLs
                lastError = e;
                console.warn(`[bili-dl] 地址 ${i + 1}/${urls.length} 下载失败：`, e && e.message);
            }
        }
        throw new Error('所有播放地址均失败：' + (lastError ? lastError.message : '未知原因'));
    }

    async function fetchOneUrl(url, filename, onProgress) {
        let directError = null;

        // 通道 1：页面内直接 fetch。
        // Channel 1: fetch straight from the page.
        // 浏览器会自动带上页面自己的 Referer / Origin（B站 CDN 校验的就是这两个），
        // The browser automatically sends the page's own Referer / Origin (exactly what the Bilibili CDN checks),
        // 和播放器自身拉流的方式一致，成功率最高。
        // identical to how the player pulls its own streams, so this succeeds most often.
        try {
            const direct = await fetchToBlob(url, filename, onProgress);
            if (direct && direct.size > 0) {
                console.log(`[bili-dl] 页面直连下载完成：${direct.size} 字节`);
                return direct;
            }
            directError = new Error('页面直连下载返回 0 字节');
        } catch (err) {
            if (isCancelled(err)) throw err;   // 用户主动取消，不要再换通道重试 / user cancelled, do not retry on another channel
            directError = err;
        }
        console.warn('[bili-dl] 页面直连下载失败，改用后台 Service Worker：', directError && directError.message);

        // 通道 2：后台 Service Worker（扩展上下文，靠 declarativeNetRequest 补 Referer）
        // Channel 2: the background Service Worker (extension context, Referer injected via declarativeNetRequest)
        const viaWorker = await fetchToBlobViaWorker(url, filename, onProgress);

        if (!viaWorker || viaWorker.size === 0) {
            throw new Error(
                `下载数据为空，已取消保存（多为 CDN 防盗链拦截）。\n` +
                `直连原因：${directError ? directError.message : '未知'}`
            );
        }
        console.log(`[bili-dl] 后台下载完成：${viaWorker.size} 字节`);
        return viaWorker;
    }

    // 拿到流数据并落盘
    // Fetch the stream data and write it to disk
    // 为什么不让扩展直下原始地址：实测 B 站 CDN 会拒绝扩展发起的下载（主地址与各备用地址
    // 全部失败），而在页内 fetch 反而稳定 200 —— 页面自己带的 Referer / Origin / Cookie
    // 正是 CDN 校验的那几项。曾经的「扩展直下」通道因此被移除：它既走不通，每次还会在浏览器
    // 下载列表里留下几条「无法从网站上提取文件」的失败记录。
    // Why the extension does not download the original URL itself: the Bilibili CDN rejects
    // extension-initiated downloads (primary and every backup URL alike), while an in-page fetch
    // returns 200 reliably -- the page supplies exactly the Referer / Origin / Cookie the CDN
    // checks. That "extension downloads it" channel was therefore removed: it never worked, and
    // every attempt left a few "failed to extract file from the website" rows in the browser's
    // download list.
    // 文件名不靠这条路保证：落盘时由扩展下载接口 + onDeterminingFilename 纠正（见 background.js）。
    // The filename is not guaranteed by that route anyway: the extension download API plus
    // onDeterminingFilename correct it at save time (see background.js).
    async function downloadFile(urlOrUrls, filename, onProgress) {
        const blob = await fetchStreamBlob(urlOrUrls, filename, onProgress);
        await saveBlob(blob, filename);
        return filename;
    }

    // 通道 1 实现：页面内流式读取
    // Channel 1 implementation: stream the response inside the page
    async function fetchToBlob(url, filename, onProgress) {
        dlControl.port = null;      // 走页面直连通道，控制靠 AbortController，不经过后台 / direct page channel; control goes through AbortController, not the background
        dlControl.native = false;

        const opts = { method: 'GET' };
        if (dlControl.signal) opts.signal = dlControl.signal;   // 让「取消」能中断这个请求 / lets "cancel" abort this very request
        const res = await fetch(url, opts);
        if (!res.ok) throw new Error(`网络请求失败: 状态码 ${res.status}`);
        if (!res.body) throw new Error('响应无主体内容');

        const type = res.headers.get('content-type') || 'application/octet-stream';
        const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
        const reader = res.body.getReader();
        const chunks = [];
        let loaded = 0;
        let lastAt = 0;

        while (true) {
            await gateWhilePaused();   // 暂停点：暂停时卡在这里，取消时抛错 / pause point: parks here while paused, throws when cancelled
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.length;
            const now = Date.now();
            if (total && now - lastAt > 200) {
                lastAt = now;
                if (onProgress) onProgress(filename, Math.min(99, Math.round((loaded / total) * 100)));
            }
        }
        if (onProgress) onProgress(filename, 100);
        console.log(`[bili-dl] 直连响应 status=${res.status} content-type=${type} 实收=${loaded} 声明=${total}`);
        return new Blob(chunks, { type });
    }

    // 通道 2 实现：交给后台，分块回传后在页面拼 Blob
    // Channel 2 implementation: hand it to the background, reassemble the chunks into a Blob here
    function fetchToBlobViaWorker(url, filename, onProgress) {
        return new Promise((resolve, reject) => {
            if (!chrome.runtime || !chrome.runtime.id) {
                reject(new Error('扩展上下文已失效，请刷新页面后重试'));
                return;
            }

            const port = chrome.runtime.connect({ name: 'bili-dl' });
            const chunks = [];
            let settled = false;

            dlControl.port = port;      // 挂到控制层，「暂停 / 取消」会通过它下发 / registered with the control layer; pause/cancel are pushed through it
            dlControl.native = false;

            const finish = (err) => {
                if (settled) return;
                settled = true;
                try { port.disconnect(); } catch (e) { /* ignore */ }
                if (err) {
                    reject(err);
                    return;
                }
                resolve(new Blob(chunks, { type: 'application/octet-stream' }));
            };

            port.onMessage.addListener((msg) => {
                if (!msg) return;
                if (msg.type === 'progress') {
                    if (onProgress) onProgress(filename, msg.percent);
                } else if (msg.type === 'chunk') {
                    chunks.push(new Uint8Array(msg.buffer));
                } else if (msg.type === 'done') {
                    finish(null);
                } else if (msg.type === 'error') {
                    finish(msg.cancelled ? cancelledError() : new Error(msg.message || '后台下载失败'));
                }
            });

            port.onDisconnect.addListener(() => {
                const err = chrome.runtime && chrome.runtime.lastError;
                // 主动取消时断开也会触发这里，不要报成「通信中断」
                // A deliberate cancel also drops the port, so do not report it as "connection lost"
                finish(dlControl.cancelled
                    ? cancelledError()
                    : new Error(err && err.message ? err.message : '与后台通信中断'));
            });

            port.postMessage({ type: 'download', url, filename });
        });
    }

    // 保存：优先交给扩展的下载接口，页面沙箱拦不住它；扩展不可用时才退回页面内 <a download>。
    // Save: prefer the extension download API, which a page sandbox cannot block; fall back to an
    // in-page <a download> only when the extension side is unavailable.
    // 两条通道各自的坑（都是实测踩出来的）：
    // Traps measured in the wild for both channels:
    //   · 页面内 <a download>：沙箱页面会被浏览器直接拒绝（"Download is disallowed..."）；
    //     不带用户手势的连续多次下载也会被 Chrome 的自动下载拦截静默丢掉 —— 只能当最后的兜底。
    //   . in-page <a download>: refused outright in a sandboxed page ("Download is disallowed...");
    //     repeated downloads without a user gesture are silently dropped by Chrome's
    //     automatic-downloads block too -- strictly a last resort.
    //   · 扩展通道：数据不再经过消息传递。旧版把整个文件 base64 后塞进一条 sendMessage，
    //     而扩展消息单条上限是 64MiB —— 58MB 的 mp4 编码后约 77MB，直接超限失败
    //     （随后只剩那条被沙箱拒绝的兜底，文件就丢了）。现在改为把页面里生成的 blob: URL
    //     交给扩展下载接口，由浏览器的下载系统直接读取：不搬字节、没有大小上限、不受沙箱影响。
    //   . extension channel: bytes no longer travel through messages. The old version base64'd the
    //     whole file into one sendMessage, but extension messages cap at 64MiB -- a 58MB mp4 becomes
    //     ~77MB and fails outright (leaving only the sandbox-refused fallback, so the file was lost).
    //     Now the page mints a blob: URL and hands it to the extension download API, which the
    //     browser's download system reads directly: no byte copying, no size cap, no sandbox issue.
    async function saveBlob(blob, filename) {
        if (!blob || blob.size === 0) throw new Error('下载数据为空，已取消保存');

        // 通道 1：扩展下载接口（页面生成 blob: URL，扩展读取；不受页面沙箱约束）
        // Channel 1: the extension download API (the page mints a blob: URL; the extension reads it;
        // the page sandbox does not apply)
        const viaExt = await saveViaExtension(blob, filename);
        if (viaExt) return;

        // 通道 2：页面内 <a download> 兜底（可能被浏览器拒绝，见上面的说明）
        // Channel 2: in-page <a download> as a last resort (may be refused by the browser, see above)
        console.warn('[bili-dl] 扩展保存通道不可用，改用页面内下载（沙箱页面可能被浏览器拒绝）');
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        // 给足时间再释放：万一下载真的开始了，太早 revoke 会把大文件拦腰截断
        // Leave plenty of time before revoking: if the download did start, revoking too early
        // would cut a large file in half
        setTimeout(() => {
            try { document.body.removeChild(link); } catch (e) { /* ignore */ }
            URL.revokeObjectURL(objectUrl);
        }, 600000);
    }

    // 按扩展名给 Blob 补上正确的 MIME 类型。
    // Give the Blob a correct MIME type based on its extension.
    // 为什么需要：data: URL 的 MIME 决定 Chrome 能否推出后缀，而 B 站 CDN 常回
    // application/octet-stream，落盘时就没有后缀。
    // Why: the MIME carried by a data: URL is what lets Chrome infer an extension, and the
    // Bilibili CDN often answers with application/octet-stream, landing the file without one.
    const MIME_BY_EXT = {
        m4a: 'audio/mp4',
        mp4: 'video/mp4',
        mp3: 'audio/mpeg',
        aac: 'audio/aac',
        flac: 'audio/flac',
        wav: 'audio/wav',
        webm: 'video/webm'
    };

    function withMimeType(blob, filename) {
        const m = /\.([a-z0-9]+)$/i.exec(filename || '');
        const type = m ? MIME_BY_EXT[m[1].toLowerCase()] : '';
        if (!type) return blob;
        if (String(blob.type || '').toLowerCase() === type) return blob;
        // slice 只换 type，不复制底层数据，开销极小
        // slice only retypes it; the payload is not copied, so it is nearly free
        try { return blob.slice(0, blob.size, type); } catch (e) { return blob; }
    }

    // 走扩展的 chrome.downloads 落盘。成功返回 true，扩展不可用或失败返回 false（由调用方兜底）
    // Save through the extension's chrome.downloads. Returns true on success, false when the
    // extension is unavailable or the call failed (the caller then falls back).
    async function saveViaExtension(blob, filename) {
        // 通道 A：blob: URL（首选）—— 数据不经过消息传递，多大都能存
        // Channel A: blob: URL (preferred) -- the bytes never travel through messages, any size works
        const viaBlobUrl = await saveViaBlobUrl(blob, filename);
        if (viaBlobUrl) return true;

        // 通道 B：data: URL —— 仅小文件（≤45MB，base64 膨胀后仍低于 64MiB 消息上限）。
        // 留着它，是给「blob: URL 万一被下载接口拒绝」的场合留条后路。
        // Channel B: data: URL -- small files only (<=45MB; after base64 it still fits the 64MiB
        // message cap). Kept as a safety net in case the download API ever rejects blob: URLs.
        if (blob.size <= 45 * 1024 * 1024) {
            const viaDataUrl = await saveViaDataUrl(blob, filename);
            if (viaDataUrl) return true;
        }
        return false;
    }

    // 首选通道：把页面里生成的 blob: URL 交给扩展下载接口。
    // Preferred channel: mint a blob: URL in the page and hand it to the extension download API.
    // 为什么行得通：chrome.downloads 由浏览器的下载系统直接读取该地址（页面沙箱管不着），
    // 数据始终留在本页内存里，不经过消息通道 —— 没有 64MiB 上限，也没有 base64 膨胀。
    // 下载结束（完成或中断）时后台会通知本页释放该 URL（见下方 release-object-url 监听）。
    // Why it works: chrome.downloads is served by the browser's download system (the page sandbox
    // has no say), and the bytes stay in this page's memory -- no messaging, no 64MiB cap, no
    // base64 inflation. The background pings us when the download ends so the URL can be released.
    function saveViaBlobUrl(blob, filename) {
        return new Promise((resolve) => {
            if (!chrome.runtime || !chrome.runtime.id) { resolve(false); return; }

            let url = '';
            try { url = URL.createObjectURL(withMimeType(blob, filename)); }
            catch (e) { resolve(false); return; }

            let settled = false;
            const done = (ok) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                // 没交出去（或失败）就立刻释放，别白占内存；交出去后由后台在下载结束时通知释放
                // Release on failure right away; on success the background tells us when to release
                if (!ok) { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }
                resolve(ok);
            };
            // 这里只等「排进下载队列」，不等文件读完，所以 30 秒很宽裕
            // We only wait for the download to be queued, not for the bytes to be read
            const timer = setTimeout(() => {
                console.warn('[bili-dl] 扩展下载接口超时未应答，改用其它方式保存');
                done(false);
            }, 30000);

            try {
                chrome.runtime.sendMessage({ type: 'save-blob-url', url: url, filename: filename }, (resp) => {
                    const err = chrome.runtime && chrome.runtime.lastError;
                    if (err) {
                        console.warn('[bili-dl] 扩展下载失败：' + err.message);
                        done(false);
                        return;
                    }
                    if (resp && resp.ok) {
                        console.log(`[bili-dl] 已通过扩展下载接口保存：${filename}`);
                        done(true);
                    } else {
                        console.warn('[bili-dl] 扩展下载失败：' + ((resp && resp.error) || '未知原因'));
                        done(false);
                    }
                });
            } catch (e) {
                done(false);
            }
        });
    }

    // 备用通道：把文件转成 data: URL 交给后台。仅限小文件：base64 会让体积涨三分之一，
    // 而扩展消息单条上限是 64MiB —— 大文件必须走 blob: 通道。
    // Fallback channel: encode the file as a data: URL for the background. Small files only:
    // base64 inflates the payload by a third while a single message caps at 64MiB -- big files
    // must use the blob: channel.
    function saveViaDataUrl(blob, filename) {
        return new Promise((resolve) => {
            if (!chrome.runtime || !chrome.runtime.id) { resolve(false); return; }

            const reader = new FileReader();
            const TIMEOUT_MS = 120000;   // 编码 + 排队都要时间 / encoding plus queueing can take a while
            let settled = false;
            const done = (ok) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(ok);
            };
            const timer = setTimeout(() => {
                console.warn('[bili-dl] 扩展下载超时，改用页面内保存');
                done(false);
            }, TIMEOUT_MS);

            reader.onerror = () => done(false);
            reader.onload = () => {
                let dataUrl;
                try { dataUrl = String(reader.result || ''); } catch (e) { done(false); return; }
                if (!dataUrl) { done(false); return; }
                try {
                    chrome.runtime.sendMessage({ type: 'save-blob', dataUrl, filename }, (resp) => {
                        const err = chrome.runtime && chrome.runtime.lastError;
                        if (err) {
                            console.warn('[bili-dl] 扩展下载失败：' + err.message);
                            done(false);
                            return;
                        }
                        if (resp && resp.ok) {
                            console.log(`[bili-dl] 已通过扩展下载接口保存：${filename}`);
                            done(true);
                        } else {
                            console.warn('[bili-dl] 扩展下载失败：' + ((resp && resp.error) || '未知原因'));
                            done(false);
                        }
                    });
                } catch (e) {
                    done(false);
                }
            };
            try {
                // 带上正确的 MIME，data: URL 才推得出后缀
                // Carry the right MIME so the data: URL can imply an extension
                reader.readAsDataURL(withMimeType(blob, filename));
            } catch (e) {
                done(false);
            }
        });
    }

    // 后台在扩展下载结束（完成或中断）后发来通知，这里释放对应的 blob: URL，
    // 让页面内存可以回收 —— 不释放的话，文件会一直占着内存直到页面关闭。
    // The background pings us when the extension download ends (complete or interrupted); release
    // the blob: URL so the page memory can be reclaimed (otherwise it is held until the page closes).
    if (chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((msg) => {
            if (msg && msg.type === 'release-object-url' && typeof msg.url === 'string') {
                try { URL.revokeObjectURL(msg.url); } catch (e) { /* ignore */ }
            }
        });
    }

    // ===================== m4a → mp3 转码 =====================
    // ===================== m4a -> mp3 transcoding =====================
    // 纯前端方案：Web Audio 把 m4a（AAC）解码成 PCM，再用 lamejs（纯 JS）编码成 mp3。
    // 不用 wasm、不依赖本机 ffmpeg，浏览器自带能力就够。
    // Pure client side: Web Audio decodes the m4a (AAC) into PCM, then lamejs (pure JS)
    // encodes mp3. No wasm and no local ffmpeg -- the browser alone is enough.
    // 为什么放在内容脚本而不是 offscreen document：AudioContext 在内容脚本里就能用，
    // 省掉 offscreen 权限和一层跨上下文消息，日志也直接落在页面控制台里好排查。
    // 编码过程分块并主动让出主线程，页面不会冻住。
    // Why the content script instead of an offscreen document: AudioContext is available
    // here, which avoids both the offscreen permission and an extra messaging hop, and the
    // logs land in the page console where they are easy to read. Encoding is chunked and
    // yields to the event loop so the page stays responsive.
    const MP3_BITRATE = 192;   // kbps；B 站音频源多为 192K，转码取同档 / kbps; Bilibili audio is usually 192K, so match it
    const MP3_BLOCK = 1152;    // lamejs 的标准帧长 / lamejs's standard frame length

    // 转码提示文案（mp3 / wav 共用）
    // Transcode note shared by mp3 / wav
    function transcodeNote(format) {
        return format === 'wav'
            ? t('formatNoteWav')
            : t('formatNoteMp3', { kbps: MP3_BITRATE });
    }

    // 只转当前这一块，避免一次性把整段 PCM 再复制成 int16（长音频能省一半内存）
    // Convert just the current block, instead of materialising the whole PCM as int16 up
    // front (halves the memory for long tracks)
    function floatToI16(src, start, len) {
        const out = new Int16Array(len);
        for (let i = 0; i < len; i++) {
            const s = Math.max(-1, Math.min(1, src[start + i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return out;
    }

    // 解码 m4a 成 AudioBuffer：mp3 和 wav 两条路共用
    // Decode the m4a into an AudioBuffer; shared by the mp3 and wav paths
    async function decodeAudioBlob(blob) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) throw new Error('该浏览器不支持 Web Audio，无法转码；请改用 m4a 格式');

        const ctx = new Ctx();
        let audioBuffer;
        try {
            const raw = await blob.arrayBuffer();
            // 传副本：部分实现会 detach 掉原 buffer
            // Pass a copy: some implementations detach the original buffer
            audioBuffer = await ctx.decodeAudioData(raw.slice(0));
        } catch (e) {
            throw new Error('无法解码该音频（浏览器缺少 AAC 解码器？）。把「音频格式」改回 m4a 即可正常下载。\n' +
                (e && e.message ? e.message : e));
        } finally {
            try { ctx.close(); } catch (e) { /* ignore */ }
        }

        if (dlControl.cancelled) throw cancelledError();
        if (!audioBuffer || !audioBuffer.length) throw new Error('解码后没有音频数据');
        return audioBuffer;
    }

    async function blobToMp3(blob, onProgress) {
        // lamejs 由 vendor/lamejs.iife.js 提供。IIFE 里是 `var lamejs = ...`，
        // 落在内容脚本作用域的全局变量上（同源多文件共享同一作用域）；
        // 但 muxer.js 那种挂 window 的写法本项目也在用，两种都试一遍，免得作用域细节出岔子。
        // lamejs comes from vendor/lamejs.iife.js. Its IIFE declares `var lamejs = ...`, which
        // lands on the content-script scope shared by all files; this project also has files
        // hanging their exports off window (muxer.js). Try both, so a scoping subtlety can
        // never silently break mp3 encoding.
        let Lame = null;
        try { if (typeof lamejs !== 'undefined' && lamejs && lamejs.Mp3Encoder) Lame = lamejs; } catch (e) { /* not in this scope */ }
        if (!Lame) {
            try { if (window.lamejs && window.lamejs.Mp3Encoder) Lame = window.lamejs; } catch (e) { /* ignore */ }
        }
        if (!Lame) {
            throw new Error('mp3 编码器未加载，请确认 vendor/lamejs.iife.js 存在并重新加载扩展');
        }

        const audioBuffer = await decodeAudioBlob(blob);

        // ---- 编码 mp3 ----
        // ---- Encode to mp3 ----
        const channels = Math.min(audioBuffer.numberOfChannels, 2);
        const sampleRate = audioBuffer.sampleRate;
        const frames = audioBuffer.length;
        const leftF = audioBuffer.getChannelData(0);
        const rightF = channels > 1 ? audioBuffer.getChannelData(1) : null;

        console.log(`[bili-dl] 开始转码：${channels} 声道 / ${sampleRate}Hz / ${(frames / sampleRate).toFixed(1)} 秒`);

        const enc = new Lame.Mp3Encoder(channels, sampleRate, MP3_BITRATE);
        const parts = [];
        let sinceYield = 0;
        let lastReport = 0;

        for (let offset = 0; offset < frames; offset += MP3_BLOCK) {
            const len = Math.min(MP3_BLOCK, frames - offset);
            const l = floatToI16(leftF, offset, len);
            const buf = channels > 1
                ? enc.encodeBuffer(l, floatToI16(rightF, offset, len))
                : enc.encodeBuffer(l);
            if (buf.length > 0) parts.push(new Uint8Array(buf));

            const now = Date.now();
            if (onProgress && now - lastReport > 120) {
                lastReport = now;
                onProgress(Math.min(99, Math.round((offset + len) / frames * 100)));
            }

            // 每处理约半秒音频就让出一次主线程，页面不会卡死
            // Yield roughly every half second of audio so the page stays responsive
            sinceYield += len;
            if (sinceYield >= sampleRate / 2) {
                sinceYield = 0;
                await new Promise(r => setTimeout(r, 0));
                if (dlControl.cancelled) throw cancelledError();
            }
        }

        const tail = enc.flush();
        if (tail.length > 0) parts.push(new Uint8Array(tail));
        if (onProgress) onProgress(100);

        console.log(`[bili-dl] 转码完成：${(parts.reduce((n, p) => n + p.length, 0) / 1024).toFixed(0)} KB`);
        return new Blob(parts, { type: 'audio/mpeg' });
    }

    // m4a → 16-bit PCM WAV：解码后直接写 RIFF/WAVE，不再二次压缩
    // m4a -> 16-bit PCM WAV: write RIFF/WAVE straight from the decoded PCM, no second compression
    async function blobToWav(blob, onProgress) {
        const Wav = window.BiliWav;
        if (!Wav) throw new Error('WAV 编码组件未加载（wav.js），请重新加载扩展');

        const audioBuffer = await decodeAudioBlob(blob);
        console.log(`[bili-dl] 开始 WAV 转码：${Math.min(audioBuffer.numberOfChannels, 2)} 声道 / ` +
            `${audioBuffer.sampleRate}Hz / ${(audioBuffer.length / audioBuffer.sampleRate).toFixed(1)} 秒`);

        const out = await Wav.encode(audioBuffer, onProgress, () => dlControl.cancelled);
        console.log(`[bili-dl] WAV 转码完成：${(out.size / 1048576).toFixed(1)} MB`);
        return out;
    }

    // ===================== 清晰度 / 音质菜单 =====================
    // ===================== Quality / audio menu =====================
    // 菜单里的每个选项对应「档位 id + 编码」的组合：同一档位 B 站会同时给
    // Each menu option is a "tier id + codec" pair: Bilibili serves one tier in several codecs at once,
    // H.264 / HEVC / AV1 三种编码，码率差异很大，必须分开展示让用户自己挑。
    // H.264 / HEVC / AV1, whose bitrates differ hugely, so they are listed separately for the user to choose.
    // 进页面 / 切分P 后自动拉一次可选档位；不想让它自动请求的话改成 false
    // Fetch the available tiers automatically on page load / part switch; set false to stop that request
    const AUTO_LOAD_MENU = true;
    let menuOwnerKey = '';   // 当前菜单对应的 分P，切P时才重建选项 / part this menu belongs to; options are rebuilt only when the part changes
    let lastDash = null;     // 最近一次接口返回的 dash（语言切换时重建选项用）/ last dash response (used to rebuild options on language change)

    function loadPrefs() {
        try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (e) { return {}; }
    }
    // 统一用一个补丁函数合并保存：vq/aq（画质音质）、af（音频格式）、mm（合并方式）互不冲掉
    // One patching helper keeps vq/aq (tiers), af (audio format) and mm (merge method) from wiping each other
    function updatePrefs(patch) {
        const prev = loadPrefs();
        try {
            localStorage.setItem(PREFS_KEY, JSON.stringify(Object.assign({}, prev, patch)));
        } catch (e) { /* ignore */ }
    }
    function savePrefs(vq, aq) { updatePrefs({ vq: vq, aq: aq }); }

    // 音频格式：m4a（原声直存）/ mp3（转码）
    // Audio format: m4a (saved as-is) or mp3 (transcoded)
    function saveAudioFormat(af) { updatePrefs({ af: af }); }

    // 合并方式：auto（FFmpeg 优先、失败自动回退）/ ffmpeg（仅宿主）/ mux（仅浏览器内，不碰 FFmpeg）
    // Merge method: auto (prefer FFmpeg, fall back) / ffmpeg (host only) / mux (in-browser only)
    function saveMergeMethod(mm) { updatePrefs({ mm: mm }); }

    function currentAudioFormat() {
        const el = document.getElementById('bili-dl-afmt');
        if (el && (el.value === 'mp3' || el.value === 'm4a' || el.value === 'wav')) return el.value;
        const saved = loadPrefs().af;
        return (saved === 'mp3' || saved === 'wav') ? saved : 'm4a';
    }

    // 合并方式（面板「合并方式」下拉）：默认 auto（FFmpeg 优先，失败自动回退浏览器内）
    // Merge method (the panel dropdown): default auto (prefer FFmpeg, fall back to in-browser)
    function currentMergeMethod() {
        const el = document.getElementById('bili-dl-mm');
        if (el && (el.value === 'ffmpeg' || el.value === 'mux')) return el.value;
        return 'auto';
    }

    function selectEl(kind) {
        return document.getElementById(kind === 'video' ? 'bili-dl-vq' : 'bili-dl-aq');
    }

    // 双保险：部分 Chrome 版本对 select 的 color-scheme 支持不完整，
    // Belt and braces: some Chrome versions handle color-scheme on <select> incompletely,
    // 再把每个 option 的前景/背景写死，避免出现白底白字
    // so every option gets hard-coded colours to avoid white-on-white text
    function styleOption(opt) {
        opt.style.backgroundColor = '#1c1c1e';
        opt.style.color = '#f0f0f0';
    }

    function fillSelect(kind, list, labelMap, fallbackKey) {
        const sel = selectEl(kind);
        if (!sel) return;
        // 先保留当前选择，只有还停在「最高（自动）」时才用记住的偏好。
        // 不能写成 sel.value || fallback：'auto' 本身是真值，会把偏好永远压掉。
        // Keep the current choice and fall back to the saved preference only while the select is
        // still on the default "auto". (Not sel.value || fallback: 'auto' is truthy and would
        // suppress the stored preference forever.)
        const want = (sel.value && sel.value !== 'auto') ? sel.value : (fallbackKey || 'auto');

        sel.innerHTML = '';
        const auto = document.createElement('option');
        auto.value = 'auto';
        auto.textContent = t('auto');
        styleOption(auto);
        sel.appendChild(auto);

        sortStreams(list, kind).forEach(s => {
            const opt = document.createElement('option');
            opt.value = optionValue(s);
            opt.textContent = optionLabel(s, labelMap, kind);
            styleOption(opt);
            sel.appendChild(opt);
        });

        // 尽量沿用用户上次的选择；该选项在当前视频里不存在时退回「自动」
        // Keep the user's previous choice where possible; fall back to "auto" when this video lacks that option
        let restored = false;
        for (let i = 0; i < sel.options.length; i++) {
            if (sel.options[i].value === want) { restored = true; break; }
        }
        sel.value = restored ? want : 'auto';
    }

    function populateStreamMenu(bvid, cid, dash) {
        lastDash = dash;
        const key = bvid + '/' + cid;
        if (menuOwnerKey === key) return;   // 同一个分P不重建，免得冲掉用户的选择 / same part, so keep the options and the user's choice
        menuOwnerKey = key;
        autoLoadedPage = pageKey();         // 标记该分P已读过，自动流程就不必再拉一次 / mark this part as read so auto-load need not fetch it again
        const prefs = loadPrefs();
        fillSelect('video', dash.video || [], vNames(), prefs.vq);
        fillSelect('audio', collectAudio(dash), aNames(), prefs.aq);
        console.log('[bili-dl] 清晰度菜单已更新：' +
            (selectEl('video') ? selectEl('video').value : '-') + ' / ' +
            (selectEl('audio') ? selectEl('audio').value : '-'));
    }

    function currentSelection(kind) {
        const sel = selectEl(kind);
        return sel ? sel.value : 'auto';
    }

    // 面板刚建好、下拉里还只有「最高（自动）」一项时，临时改文案提示正在读取
    // While the panel is fresh and the dropdown holds only "best (auto)", relabel it to show it is loading
    function setMenuStatus(text) {
        ['video', 'audio'].forEach(kind => {
            const sel = selectEl(kind);
            if (sel && sel.options.length === 1 && sel.options[0].value === 'auto') {
                sel.options[0].textContent = text;
            }
        });
    }

    function setTextById(id, key) {
        const el = document.getElementById(id);
        if (el) el.textContent = t(key);
    }
    function setOptionTextById(id, value, key) {
        const sel = document.getElementById(id);
        if (!sel) return;
        for (let i = 0; i < sel.options.length; i++) {
            if (sel.options[i].value === value) { sel.options[i].textContent = t(key); return; }
        }
    }
    function applyLanguage() {
        setTextById('bili-dl-lang-label', 'langLabel');
        setTextById('bili-dl-vq-label', 'quality');
        setTextById('bili-dl-aq-label', 'audio');
        setTextById('bili-dl-afmt-label', 'format');
        setTextById('bili-dl-mm-label', 'merge');
        setTextById('bili-dl-refresh', 'refresh');
        setTextById('bili-dl-path', 'path');
        setTextById('bili-dl-host-download', 'hostDownload');
        setOptionTextById('bili-dl-afmt', 'm4a', 'afmtM4a');
        setOptionTextById('bili-dl-afmt', 'mp3', 'afmtMp3');
        setOptionTextById('bili-dl-afmt', 'wav', 'afmtWav');
        setOptionTextById('bili-dl-mm', 'auto', 'mmAuto');
        setOptionTextById('bili-dl-mm', 'ffmpeg', 'mmFfmpeg');
        setOptionTextById('bili-dl-mm', 'mux', 'mmMux');
        if (lastDash) {
            fillSelect('video', lastDash.video || [], vNames(), loadPrefs().vq);
            fillSelect('audio', collectAudio(lastDash), aNames(), loadPrefs().aq);
        } else {
            ['video', 'audio'].forEach(kind => {
                const sel = selectEl(kind);
                if (sel && sel.options[0]) sel.options[0].textContent = t('auto');
            });
        }
        const hostClose = document.getElementById('bili-dl-host-dismiss');
        if (hostClose) hostClose.title = t('hostCloseTitle');
        refreshControlButtons();
        // 正在跑的按钮保留进度文字
        // Keep the active download button's progress text
        ['bili-dl-audio', 'bili-dl-video', 'bili-dl-merge'].forEach(id => {
            if (dlControl.active && dlControl.btn && dlControl.btn.id === id) return;
            setTextById(id, id === 'bili-dl-audio' ? 'btnAudio' : (id === 'bili-dl-video' ? 'btnVideo' : 'btnMerge'));
        });
        const settingsBtn = document.getElementById('bili-dl-settings-btn');
        const settingsPanel = document.getElementById('bili-dl-settings-panel');
        if (settingsBtn && settingsPanel) {
            settingsBtn.textContent = t(settingsPanel.style.display === 'none' ? 'settings' : 'settingsHide');
        }
        // 「检查中…」的按钮别被改回「检查更新」，否则看起来像没在检查
        // Do not overwrite a busy button's label, or it looks like nothing is happening
        const checkBtn = document.getElementById('bili-dl-check-update');
        if (checkBtn) {
            if (!checkBtn.disabled) checkBtn.textContent = t('checkUpdate');
            checkBtn.title = t('checkUpdateTitle');
        }
        // 更新弹窗若正开着，也要跟着换语言
        // If the update dialog is open, it has to follow the language too
        refreshUpdatePromptLang();
        // 浮层同理（见 resetToastLang）
        // Same for the toast (see resetToastLang)
        resetToastLang();
    }

    // toast 的文案是运行时拼出来的（混着文件名、体积、FFmpeg 命令），没有 key 可反查，
    // 所以没法原地重译。换语言时把旧浮层收起，再用新语言回一句「语言已切换」——
    // 既不会留下另一门语言的残影，也不至于让这条提示凭空消失。
    // A toast's text is assembled at runtime (filenames, sizes, FFmpeg commands mixed in) and has
    // no key to look up, so it cannot be re-translated in place. On a language switch the old
    // toast is dismissed and a short "language switched" notice is shown in the new language.
    function resetToastLang() {
        const box = document.getElementById('bili-dl-toast');
        if (!box || box.style.display === 'none') return;
        if (showToast._lang === currentLang()) return;
        clearTimeout(showToast._timer);
        showToast._timer = null;
        box.style.display = 'none';
        showToast(t('langSwitched', { lang: currentLang() === 'en' ? 'English' : '中文' }));
    }

    // 其他标签页切换语言时同步本页。storage 事件只在「别的」标签页写入时触发，
    // 所以不会和本页自己的写入互相打架。
    // Keep this tab in sync when another tab switches the language. The storage event only fires
    // for writes made by other tabs, so it never fights with this tab's own writes.
    window.addEventListener('storage', (e) => {
        if (!e || e.key !== PREFS_KEY || !e.newValue) return;
        let next = null;
        try { next = JSON.parse(e.newValue) || {}; } catch (err) { return; }
        const want = (next.lang === 'zh' || next.lang === 'en') ? next.lang : '';
        if (!want) return;
        const sel = document.getElementById('bili-dl-lang');
        if (!sel) return;                       // 面板还没建，创建时会自己读偏好 / panel not built yet
        if (sel.value === want) return;          // 本页已经是这门语言，不必重绘 / already this language
        sel.value = want;                        // 先同步下拉，currentLang() 就不必再猜 / sync first
        applyLanguage();
    });

    // ---- 自动读取可选档位 ----
    // ---- Auto-load the available tiers ----
    let autoLoadedPage = '';   // 已经读过档位的分P（bvid/pN） / parts whose tiers were already fetched (bvid/pN)
    let autoLoading = false;

    function pageKey() {
        const { bvid, p } = getBvidAndPage();
        return bvid ? (bvid + '/p' + p) : '';
    }

    async function autoLoadStreamMenu(reason) {
        if (!AUTO_LOAD_MENU) return;
        if (autoLoading) return;

        const key = pageKey();
        if (!key || autoLoadedPage === key) return;   // 同一个分P只自动读一次 / auto-load once per part

        autoLoading = true;
        autoLoadedPage = key;   // 先占位，防止并发重复请求 / claim the slot first to block duplicate concurrent requests
        setMenuStatus(t('autoLoading'));
        try {
            const info = await getCurrentPageInfo();
            await getDashPlayUrl(info.bvid, info.cid);   // 内部会填充菜单 / this fills the menu internally
            console.log('[bili-dl] 已自动读取可选档位（' + (reason || '自动') + '）');
        } catch (err) {
            // 失败允许后续重试（点下载按钮时也会再拉一次）；
            // On failure allow a later retry (clicking download fetches it again anyway);
            // 但如果请求在途时用户已切到别的分P，就不能清掉新页面的标记
            // but if the user switched parts mid-flight, do not wipe the new page's marker
            if (pageKey() === key) autoLoadedPage = '';
            setMenuStatus(t('auto'));
            console.warn('[bili-dl] 自动读取可选档位失败，可手动点「↻ 读取可选档位」重试：', err && err.message);
        } finally {
            autoLoading = false;
        }
    }

    async function refreshStreamMenu(btn) {
        if (btn) { btn.textContent = t('refreshBusy'); btn.disabled = true; }
        try {
            const info = await getCurrentPageInfo();
            menuOwnerKey = '';                       // 强制重建选项 / force a rebuild of the options
            const dash = await getDashPlayUrl(info.bvid, info.cid); // 内部会填充菜单 / this fills the menu internally
            console.log('[bili-dl] 清晰度列表已刷新');

            // 手动刷新时把 Hi-Res 的情况说清楚（自动读取时只在控制台留日志，不打扰）
            // On a manual refresh, spell out the Hi-Res situation (auto-load only logs quietly to the console)
            // 判断直接基于接口数据结构（flac.display / flac.audio），不再匹配描述文案 ——
            // 以后改文案不会悄悄影响这里的逻辑。
            // The branch reads the response structure itself (flac.display / flac.audio) rather than
            // matching message text, so future wording changes can never silently break it.
            // 只要没拿到 Hi-Res，就统一说「网页端不支持（App 端独占）」——
            // 不再说「这个视频没有」或「账号没权限」：README 已实测确认网页接口从不下发该音轨。
            // Whenever Hi-Res is missing, say plainly that the web client cannot get it (app-only),
            // not "this video has none" / "your account lacks it": the web API never serves it.
            if (!hasFlacAudio(dash)) {
                notify(t('hiresUnsupported'));
            }
        } catch (err) {
            console.error('[bili-dl] 刷新清晰度列表失败：', err);
            notify(t('refreshFail', { error: err.message }));
        } finally {
            if (btn) { btn.textContent = t('refresh'); btn.disabled = false; }
        }
    }

    // 检测下载路径：原生宿主报它实际会写的目录；浏览器侧用最近一次完成的下载反查。
    // Detect download paths: the native host reports its actual output folder; the browser side
    // is inferred from the most recent completed download.
    async function detectDownloadPath(btn) {
        if (btn) { btn.textContent = t('pathBusy'); btn.disabled = true; }
        try {
            const probe = await nativeAvailable(true);
            const last = await new Promise((resolve) => {
                if (!chrome.runtime || !chrome.runtime.id) { resolve(null); return; }
                try {
                    chrome.runtime.sendMessage({ type: 'last-download-path' }, (resp) => {
                        void (chrome.runtime && chrome.runtime.lastError);
                        resolve(resp || null);
                    });
                } catch (e) { resolve(null); }
            });

            let hostLine;
            if (probe && probe.ok && probe.outDir) {
                hostLine = t('pathHost', { path: probe.outDir });
            } else if (probe && probe.ok) {
                hostLine = t('pathHostOld');
            } else {
                hostLine = t('pathHostMissing');
            }

            let browserLine;
            if (last && last.ok && last.filename) {
                browserLine = t('pathBrowser', { path: last.filename }) +
                    (last.exists === false ? t('pathBrowserGone') : '');
            } else if (last && last.ok) {
                browserLine = t('pathBrowserNone');
            } else {
                browserLine = t('pathBrowserError', { error: (last && last.error) || t('unknownError') });
            }

            notify(t('pathTitle') + '\n\n' + hostLine + '\n' + browserLine + '\n\n' + t('pathNote'));
        } catch (e) {
            notify(t('pathFail', { error: (e && e.message ? e.message : e) }));
        } finally {
            if (btn) { btn.textContent = t('path'); btn.disabled = false; }
        }
    }

    // ===================== 原生 FFmpeg 合并（Native Messaging） =====================
    // ===================== Native FFmpeg merge (Native Messaging) =====================
    // 走本地宿主进程：按防盗链要求下载两条流 → ffmpeg -c copy 无损封装成单个 MP4。
    // Uses the local host process: download both streams with the right referer, then ffmpeg -c copy into one MP4.
    // 宿主没装时自动回退到「分离下载 + 提示手动合并」。
    // When the host is absent it falls back to separate downloads plus a manual merge hint.
    // 探测结果缓存：**只缓存成功**。
    // Probe cache: **successes only**.
    // 一次探测要起一个 host.exe 进程、再跑一次 ffmpeg -version，约 0.1-0.3 秒；
    // 缓存住后，同一个 B 站页面里的后续下载就不用再付这笔钱。
    // One probe spawns host.exe and runs "ffmpeg -version" (~0.1-0.3s); caching it saves that cost
    // on every later download in the same Bilibili page.
    // 失败一律不缓存 —— 用户可能刚装好宿主或 ffmpeg，下一次点击就该能成功，
    // 不该被上一次的「没有」挡住。页面刷新会自然清空。
    // Failures are never cached: a user who just installed the host or ffmpeg should get a fresh
    // attempt on the next click rather than a stale "no". A page reload clears this anyway.
    let nativeProbeCache = null;

    function nativeAvailable(force) {
        if (!force && nativeProbeCache && nativeProbeCache.ok) {
            return Promise.resolve(nativeProbeCache);
        }
        return nativeProbeOnce().then((res) => {
            if (res && res.ok) nativeProbeCache = res;   // 只有成功才记住 / remember successes only
            return res;
        });
    }

    // 真正探测一次：起一个连到后台的 port，问它原生宿主在不在、ffmpeg 找没找到。
    // One real probe: open a port to the background and ask whether the native host is present
    // and whether ffmpeg was found.
    function nativeProbeOnce() {
        return new Promise((resolve) => {
            let port;
            try { port = chrome.runtime.connect({ name: 'bili-dl' }); }
            catch (e) { resolve({ ok: false, error: '扩展上下文已失效' }); return; }

            let settled = false;
            const done = (res) => {
                if (settled) return;
                settled = true;
                try { port.disconnect(); } catch (e) { /* ignore */ }
                resolve(res);
            };
            port.onMessage.addListener((msg) => {
                if (msg && msg.type === 'nativePingResult') done(msg);
            });
            port.onDisconnect.addListener(() => {
                const err = chrome.runtime && chrome.runtime.lastError;
                done({ ok: false, error: err && err.message ? err.message : '与后台通信中断' });
            });
            port.postMessage({ type: 'nativePing' });
            setTimeout(() => done({ ok: false, error: '探测超时' }), 9000);
        });
    }

    function nativeMergeFile(videoUrl, audioUrl, filename, onProgress) {
        return new Promise((resolve, reject) => {
            let port;
            try { port = chrome.runtime.connect({ name: 'bili-dl' }); }
            catch (e) { reject(new Error('扩展上下文已失效，请刷新页面')); return; }

            dlControl.port = port;      // 挂到控制层，取消时会给宿主发 cancel / registered with the control layer; cancel is forwarded to the host
            dlControl.native = true;

            let settled = false;
            const finish = (err, res) => {
                if (settled) return;
                settled = true;
                try { port.disconnect(); } catch (e) { /* ignore */ }
                if (err) reject(err); else resolve(res);
            };
            port.onMessage.addListener((msg) => {
                if (!msg) return;
                if (msg.type === 'nativeProgress') { if (onProgress) onProgress(msg); }
                else if (msg.type === 'nativeDone') {
                    if (msg.ok) finish(null, msg);
                    else {
                        const e = new Error(msg.error || 'FFmpeg 合并失败');
                        if (msg.cancelled) e.cancelled = true;
                        finish(e);
                    }
                }
            });
            port.onDisconnect.addListener(() => {
                const err = chrome.runtime && chrome.runtime.lastError;
                finish(dlControl.cancelled
                    ? cancelledError()
                    : new Error(err && err.message ? err.message : '原生宿主连接中断'));
            });
            port.postMessage({ type: 'nativeMerge', videoUrl, audioUrl, filename });
        });
    }

    // 让原生宿主自己下载并转码（mp3 / wav），返回它写出的文件信息。
    // Ask the native host to download and transcode (mp3 / wav); resolves with the file it wrote.
    // 好处：宿主直接用 ffmpeg，比内置 JS 编码器快得多，页面也不必缓存整个音频。
    // Why: the host uses ffmpeg directly -- far faster than the built-in JS encoder, and the
    // page never has to buffer the whole audio.
    function nativeTranscodeFile(audioUrl, filename, bitrate, onProgress, format) {
        return new Promise((resolve, reject) => {
            let port;
            try { port = chrome.runtime.connect({ name: 'bili-dl' }); }
            catch (e) { reject(new Error('扩展上下文已失效，请刷新页面')); return; }

            dlControl.port = port;      // 挂到控制层，取消时会给宿主发 cancel / registered with the control layer; cancel is forwarded to the host
            dlControl.native = true;

            let settled = false;
            const finish = (err, res) => {
                if (settled) return;
                settled = true;
                try { port.disconnect(); } catch (e) { /* ignore */ }
                if (err) reject(err); else resolve(res);
            };
            port.onMessage.addListener((msg) => {
                if (!msg) return;
                if (msg.type === 'nativeProgress') { if (onProgress) onProgress(msg); }
                else if (msg.type === 'nativeDone') {
                    if (msg.ok) finish(null, msg);
                    else {
                        const e = new Error(msg.error || 'FFmpeg 转码失败');
                        if (msg.cancelled) e.cancelled = true;
                        finish(e);
                    }
                }
            });
            port.onDisconnect.addListener(() => {
                const err = chrome.runtime && chrome.runtime.lastError;
                finish(dlControl.cancelled
                    ? cancelledError()
                    : new Error(err && err.message ? err.message : '原生宿主连接中断'));
            });
            port.postMessage({ type: 'nativeTranscode', audioUrl, filename, bitrate, format });
        });
    }

    // 宿主只接受一个地址，所以在这里逐个试备用地址。
    // B 站的主地址偶尔连不上、备用地址却是通的 —— 页面直连那条路也是这么退避的。
    // The host accepts a single URL, so try the backup addresses here. Bilibili's primary address
    // is occasionally unreachable while a backup works -- the same fallback the page path uses.
    async function nativeTranscodeAny(urls, filename, bitrate, onProgress, format) {
        const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
        if (!list.length) throw new Error('没有可用的音频地址');

        let lastErr = null;
        for (let i = 0; i < list.length; i++) {
            try {
                if (i > 0) console.warn(`[bili-dl] FFmpeg 转码改用备用地址 ${i}/${list.length - 1}`);
                return await nativeTranscodeFile(list[i], filename, bitrate, onProgress, format);
            } catch (e) {
                if (isCancelled(e)) throw e;
                lastErr = e;
                console.warn(`[bili-dl] FFmpeg 转码：地址 ${i + 1}/${list.length} 失败（${e && e.message}）`);
            }
        }
        throw new Error('所有音频地址都转码失败：' + (lastErr ? lastErr.message : '未知原因'));
    }

    // ===================== 下载控制：暂停 / 取消 =====================
    // ===================== Download control: pause / cancel =====================
    // 三条下载通道（页面直连 / 后台 Service Worker / 原生宿主）统一由这里控制：
    // One place drives all three channels (direct page / background SW / native host):
    //   · 页面直连：AbortController 直接中断 fetch
    //   . direct page: AbortController kills the fetch outright
    //   · 后台 SW  ：发控制消息，由 SW 那边 abort 并停掉读取循环
    //   . background SW: send a control message; the SW aborts and stops its read loop
    //   · 原生宿主 ：发控制消息给宿主，宿主那边中断下载 / 杀掉 ffmpeg
    //   . native host: send a control message; the host stops downloading / kills ffmpeg
    // 暂停则靠「每个数据块读取前过一道门」实现，恢复时统一放行。
    // Pausing gates every chunk read behind a check; resuming releases them all at once.
    const dlControl = {
        active: false,
        paused: false,
        cancelled: false,
        controller: null,
        signal: null,
        port: null,        // 当前通道的 port（后台 SW 或原生宿主） / port of the active channel (background SW or native host)
        native: false,     // 当前是否走原生宿主 / whether the native host is currently in use
        btn: null          // 正在跑的下载按钮，用于回显暂停状态 / the button of the running download, used to echo the paused state
    };
    let pauseWaiters = [];

    function cancelledError() {
        const e = new Error('已取消');
        e.cancelled = true;
        return e;
    }
    function isCancelled(err) {
        return !!(err && (err.cancelled || err.name === 'AbortError'));
    }

    function setDownloadButtonsDisabled(disabled) {
        ['bili-dl-audio', 'bili-dl-video', 'bili-dl-merge'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = disabled;
        });
    }

    function refreshControlButtons() {
        const pauseBtn = document.getElementById('bili-dl-pause');
        const cancelBtn = document.getElementById('bili-dl-cancel');
        if (pauseBtn) {
            pauseBtn.disabled = !dlControl.active;
            pauseBtn.textContent = dlControl.paused ? t('resume') : t('pause');
        }
        if (cancelBtn) {
            cancelBtn.disabled = !dlControl.active;
            cancelBtn.textContent = t('cancel');
        }
    }

    function beginDownload(btn) {
        dlControl.active = true;
        dlControl.paused = false;
        dlControl.cancelled = false;
        dlControl.controller = new AbortController();
        dlControl.signal = dlControl.controller.signal;
        dlControl.port = null;
        dlControl.native = false;
        dlControl.btn = btn || null;
        pauseWaiters = [];
        setDownloadButtonsDisabled(true);   // 一次只跑一个，避免并发下载互相踩 / one download at a time so concurrent runs cannot stomp on each other
        refreshControlButtons();
    }

    function endDownload() {
        dlControl.active = false;
        dlControl.paused = false;
        dlControl.controller = null;
        dlControl.signal = null;
        dlControl.port = null;
        dlControl.native = false;
        dlControl.btn = null;
        pauseWaiters = [];
        setDownloadButtonsDisabled(false);
        refreshControlButtons();
    }

    // 每个数据块读取前都要过这道门；暂停时挂起，取消时直接抛错
    // Every chunk read passes this gate: it parks while paused and throws when cancelled
    async function gateWhilePaused() {
        if (dlControl.cancelled) throw cancelledError();
        if (!dlControl.paused) return;
        await new Promise((resolve, reject) => {
            pauseWaiters.push({ resolve: resolve, reject: reject });
        });
    }

    function releasePaused(asError) {
        const waiters = pauseWaiters;
        pauseWaiters = [];
        waiters.forEach(w => { asError ? w.reject(cancelledError()) : w.resolve(); });
    }

    function sendControl(type) {
        if (!dlControl.port) return;
        try { dlControl.port.postMessage({ type: type }); } catch (e) { /* 通道可能已断 */ }
    }

    function togglePause() {
        if (!dlControl.active) return;
        dlControl.paused = !dlControl.paused;

        if (dlControl.paused) {
            const prefix = t('pausedPrefix');
            if (dlControl.btn && dlControl.btn.textContent.indexOf(prefix) < 0) {
                dlControl.btn.textContent = prefix + dlControl.btn.textContent;
            }
            console.log('[bili-dl] 已暂停' + (dlControl.native ? '（原生宿主）' : ''));
        } else {
            // 恢复按钮文字：只在前缀还在时去掉它；若进度回调已覆盖过文字就不动
            // Restore the label: strip the prefix only while it is still there; if a progress
            // update already overwrote the text, leave it alone
            const prefix = t('pausedPrefix');
            if (dlControl.btn && dlControl.btn.textContent.indexOf(prefix) === 0) {
                dlControl.btn.textContent = dlControl.btn.textContent.slice(prefix.length);
            }
            releasePaused(false);
            console.log('[bili-dl] 已继续');
        }
        sendControl(dlControl.paused ? 'pause' : 'resume');
        refreshControlButtons();
    }

    function cancelDownload() {
        if (!dlControl.active) return;
        dlControl.cancelled = true;
        dlControl.paused = false;
        releasePaused(true);                                        // 唤醒卡在暂停门的循环 / wake up whatever is parked at the pause gate
        if (dlControl.controller) { try { dlControl.controller.abort(); } catch (e) { } }

        const port = dlControl.port;
        if (port) {
            try { port.postMessage({ type: dlControl.native ? 'nativeCancel' : 'cancel' }); } catch (e) { }
            // 稍等一下再断开，确保控制消息已投递（断开本身也会让宿主进程被回收）
            // Disconnect a moment later so the control message lands (disconnecting also reaps the host process)
            setTimeout(() => { try { port.disconnect(); } catch (e) { } }, 150);
        }
        console.log('[bili-dl] 已取消当前下载');
        refreshControlButtons();
    }

    // ===================== 下载动作 =====================
    // 提示一律走 notify()：不再使用弹窗，一律显示右下角浮层（沙箱里 alert 会被静默忽略）
    // ===================== Download actions =====================
    // All messages go through notify(): no dialogs any more -- always the bottom-right toast
    // (a sandboxed page silently ignores alert)
    function partLine(info) {
        return t('partLine', { p: info.p, total: info.total });
    }
    function detailLine(err) {
        if (!err) return '';
        return currentLang() === 'en' ? '\n(' + err + ')' : '\n（' + err + '）';
    }
    function videoLine(video) {
        return t('videoLine', {
            q: qualityLabel(vNames(), video.quality),
            size: video.width + 'x' + video.height,
            codec: codecFamily(video.codecs),
            kbps: kbps(video.bandwidth)
        });
    }
    function audioLine(audio) {
        return t('audioLine', {
            q: qualityLabel(aNames(), audio.quality),
            codec: codecFamily(audio.codecs),
            kbps: kbps(audio.bandwidth)
        });
    }
    function fileLine(file) {
        return t('fileLine', { file: file });
    }
    function sizeLine(bytes) {
        return t('sizeLine', { size: (bytes / 1048576).toFixed(1) + ' MB' });
    }
    function specLine(video, audio) {
        const parts = [];
        if (video) {
            parts.push(t('specVideo', {
                q: qualityLabel(vNames(), video.quality),
                size: video.width + 'x' + video.height,
                codec: codecFamily(video.codecs)
            }));
        }
        if (audio) {
            parts.push(t('specAudio', {
                q: qualityLabel(aNames(), audio.quality),
                codec: codecFamily(audio.codecs)
            }));
        }
        return t('specLine', { spec: parts.join(' / ') });
    }
    function hostProgressText(m) {
        if (m.phase === 'merge') return t('statusFfmpegMuxing');
        if (m.phase === 'transcode') return t('statusTranscodingPct', { pct: m.percent });
        if (m.label === '视频') return t('statusVideoPct', { pct: m.percent });
        if (m.label === '音频') return t('statusAudioPct', { pct: m.percent });
        return (m.label || t('progressDownloadFallback')) + ' ' + m.percent + '%';
    }

    async function downloadAudio(btn) {
        btn.textContent = t('statusParsing'); btn.disabled = true;
        beginDownload(btn);
        try {
            const info = await getCurrentPageInfo();
            const dash = await getDashPlayUrl(info.bvid, info.cid);
            const audio = getBestAudioStream(dash);
            if (!audio) throw new Error(t('noAudioStream'));

            const format = currentAudioFormat();               // 'm4a' | 'mp3' | 'wav'
            const wantTranscode = format !== 'm4a';
            // 「合并方式」同样约束 mp3 / wav 转码：仅浏览器内 = 只用内置编码器；仅 FFmpeg = 只用宿主
            // The merge-method setting also governs mp3 / wav transcoding: "in-browser only" uses
            // the built-in encoder; "FFmpeg only" insists on the host.
            const method = currentMergeMethod();
            if (wantTranscode && method === 'mux') {
                // 选了「仅浏览器内」：mp3 / wav 一律用内置编码器，不探测也不调用 FFmpeg
                // "In-browser only": mp3 / wav always uses the built-in encoder; FFmpeg is never touched
                console.log('[bili-dl] 合并方式为「仅浏览器内」，' + format + ' 转码使用内置编码器（不碰 FFmpeg）');
            }

            // mp3 / wav、本机有 ffmpeg、且没有选「仅浏览器内」时，直接交给宿主下载 + 转码：
            // 既不用把整个音频读进页面内存，也比内置 JS 编码器快得多。
            // With mp3 / wav, a local ffmpeg and method != "in-browser only", hand it to the host to
            // download and transcode: the page never buffers the audio and it is far faster than
            // the built-in JS encoder.
            if (wantTranscode && method !== 'mux') {
                // WAV 能力只存在于新版宿主；旧宿主会忽略 format 而按 mp3 输出，所以先看 ping 的 wav 标记
                // WAV support only exists in newer hosts; an old host ignores format and emits mp3, so check the ping flag
                const probe = await nativeAvailable(format === 'wav' && nativeProbeCache && !nativeProbeCache.wav);
                if (probe && probe.ok && format === 'wav' && !probe.wav) {
                    if (method === 'ffmpeg') {
                        throw new Error(t('oldHostWav'));
                    }
                    console.log('[bili-dl] 原生宿主不支持 WAV，改用内置编码器');
                } else if (probe && probe.ok) {
                    try {
                        btn.textContent = t('statusFfmpegTranscoding');
                        const outName = outputName(info, format);
                        // 传整个地址列表，主地址连不上会自动换备用
                        // Pass the whole list; a dead primary address falls through automatically
                        const res = await nativeTranscodeAny(audio.urls, outName, MP3_BITRATE, (m) => {
                            btn.textContent = hostProgressText(m);
                        }, format);
                        console.log(`✅ 已下载 P${info.p}/${info.total}: ${outName}（本地 FFmpeg）`);
                        notify(t('audioDoneNativeTitle') + '\n' + partLine(info) + '\n' + audioLine(audio) +
                            '\n' + t('transcodeLine', { note: transcodeNote(format) }) + '\n\n' + fileLine(res.output));
                        return;
                    } catch (e) {
                        if (isCancelled(e)) throw e;
                        if (method === 'ffmpeg') {
                            // 选了「仅 FFmpeg」就不悄悄换编码器，把真实原因抛给用户
                            // With "FFmpeg only" selected we do not silently switch encoders
                            throw new Error(t('ffmpegOnlyTranscodeFail', { error: (e && e.message ? e.message : e) }));
                        }
                        console.warn('[bili-dl] 本地 FFmpeg 转码失败，改用内置编码器：' + (e && e.message));
                    }
                } else {
                    if (method === 'ffmpeg') {
                        throw new Error(t('noNativeHostTranscode', { detail: detailLine(probe && probe.error) }));
                    }
                    console.log('[bili-dl] 未检测到本地 FFmpeg，使用内置编码器转码' +
                        (probe && probe.error ? '（' + probe.error + '）' : ''));
                }
            }

            // 无论哪种格式都得先取到原始 m4a：m4a 直接落盘，mp3 / wav 再解码重编码
            // Either way the raw m4a must be fetched first: saved as-is, or decoded and re-encoded
            btn.textContent = t('statusDownloadAudio');
            const srcName = outputName(info, 'm4a');
            const srcBlob = await fetchStreamBlob(audio.urls, srcName, (name, pct) => {
                btn.textContent = t('statusAudioPct', { pct: pct });
            });

            let filename = srcName;
            let outBlob = srcBlob;

            if (wantTranscode) {
                btn.textContent = t('statusTranscoding');
                outBlob = format === 'wav'
                    ? await blobToWav(srcBlob, (pct) => { btn.textContent = t('statusTranscodingPct', { pct: pct }); })
                    : await blobToMp3(srcBlob, (pct) => { btn.textContent = t('statusTranscodingPct', { pct: pct }); });
                filename = outputName(info, format);
            }

            await saveBlob(outBlob, filename);

            console.log(`✅ 已下载 P${info.p}/${info.total}: ${filename}`);
            notify(t('audioDoneTitle') + '\n' + partLine(info) + '\n' + audioLine(audio) +
                (wantTranscode ? '\n' + t('transcodeLine', { note: transcodeNote(format) }) : ''));
        } catch (err) {
            if (isCancelled(err)) { console.log('[bili-dl] 音频下载已取消'); return; }
            console.error(err);
            notify(t('audioFail', { error: err.message }));
        } finally {
            btn.textContent = t('btnAudio'); btn.disabled = false;
            endDownload();
        }
    }

    async function downloadVideoOnly(btn) {
        btn.textContent = t('statusParsing'); btn.disabled = true;
        beginDownload(btn);
        try {
            const info = await getCurrentPageInfo();
            const dash = await getDashPlayUrl(info.bvid, info.cid);
            const video = getBestVideoStream(dash);
            if (!video) throw new Error(t('noVideoStream'));

            btn.textContent = t('statusDownloadVideo');
            const filename = outputName(info, 'mp4');
            await downloadFile(video.urls, filename, (name, pct) => { btn.textContent = t('statusVideoPct', { pct: pct }); });
            console.log(`✅ 已下载 P${info.p}/${info.total}: ${filename}`);
            notify(t('videoDoneTitle') + '\n' + partLine(info) + '\n' + videoLine(video));
        } catch (err) {
            if (isCancelled(err)) { console.log('[bili-dl] 视频下载已取消'); return; }
            console.error(err);
            notify(t('videoFail', { error: err.message }));
        } finally {
            btn.textContent = t('btnVideo'); btn.disabled = false;
            endDownload();
        }
    }

    async function downloadVideoWithAudio(btn) {
        btn.textContent = t('statusParsing'); btn.disabled = true;
        beginDownload(btn);
        try {
            const info = await getCurrentPageInfo();
            const dash = await getDashPlayUrl(info.bvid, info.cid);
            const video = getBestVideoStream(dash);
            const audio = getBestAudioStream(dash);
            if (!video) throw new Error(t('noVideoStream'));

            // 合并方式由面板的「合并方式」下拉决定：auto / ffmpeg / mux
            // The merge method comes from the panel dropdown: auto / ffmpeg / mux
            const method = currentMergeMethod();
            console.log('[bili-dl] 合并方式：' + (method === 'auto' ? '自动（FFmpeg 优先）' : (method === 'ffmpeg' ? '仅 FFmpeg' : '仅浏览器内')));

            if (audio) {
                // ---------- 通道 A：原生宿主 + FFmpeg（装了 native-host 才有）----------
                // ---------- Channel A: native host + FFmpeg (only with native-host installed) ----------
                if (method !== 'mux') {
                    const probe = await nativeAvailable();
                    if (probe && probe.ok) {
                        try {
                            btn.textContent = t('statusFfmpegMerging');
                            const mergedName = outputName(info, 'mp4');
                            const res = await nativeMergeFile(video.url, audio.url, mergedName, (m) => {
                                if (m.phase === 'merge') btn.textContent = t('statusFfmpegMuxing');
                                else btn.textContent = hostProgressText(m);
                            });
                            console.log(`✅ FFmpeg 已合并 P${info.p}/${info.total}: ${res.output}`);
                            notify(t('mergeDoneNativeTitle') + '\n' + partLine(info) + '\n' +
                                (res.size ? sizeLine(res.size) + '\n' : '') + specLine(video, audio) + '\n\n' + fileLine(res.output));
                            return;
                        } catch (e) {
                            if (isCancelled(e)) throw e;
                            if (method === 'ffmpeg') {
                                // 选了「仅 FFmpeg」就不悄悄换通道，把真实原因抛给用户
                                // With "FFmpeg only" selected we do not silently switch channels
                                throw new Error(t('ffmpegOnlyMergeFail', { error: (e && e.message ? e.message : e) }));
                            }
                            console.warn('[bili-dl] 原生合并失败，改用浏览器内合并：', e);
                        }
                    } else {
                        if (method === 'ffmpeg') {
                            throw new Error(t('noNativeHostMerge', { detail: detailLine(probe && probe.error) }));
                        }
                        console.log('[bili-dl] 未检测到原生宿主，使用浏览器内重封装：' + (probe && probe.error ? probe.error : ''));
                    }
                }

                // ---------- 通道 B：浏览器内纯 JS 重封装（不装任何东西，无转码）----------
                // ---------- Channel B: pure-JS remux inside the browser (nothing to install, no re-encode) ----------
                if (method !== 'ffmpeg') {
                    if (!window.BiliMux) {
                        if (method === 'mux') throw new Error(t('muxerMissing'));
                    } else {
                        try {
                            btn.textContent = t('statusDownloadVideo');
                            const vBlob = await fetchStreamBlob(video.urls, outputName(info, 'mp4'), (n, pct) => {
                                btn.textContent = t('statusVideoPct', { pct: pct });
                            });
                            btn.textContent = t('statusDownloadAudio');
                            const aBlob = await fetchStreamBlob(audio.urls, outputName(info, 'm4a'), (n, pct) => {
                                btn.textContent = t('statusAudioPct', { pct: pct });
                            });

                            btn.textContent = t('statusMerging');
                            const merged = await window.BiliMux.merge(vBlob, aBlob, (phase, pct) => {
                                btn.textContent = (phase === '解析' ? t('statusParsing') : t('statusMerging')) + ' ' + pct + '%';
                            });

                            const filename = outputName(info, 'mp4');
                            await saveBlob(merged, filename);
                            console.log(`✅ 浏览器内重封装完成 P${info.p}/${info.total}: ${filename}（${merged.size} 字节）`);
                            notify(t('mergeDoneMuxTitle') + '\n' + partLine(info) + '\n' +
                                sizeLine(merged.size) + '\n' + specLine(video, audio) + '\n\n' + fileLine(filename));
                            return;
                        } catch (e) {
                            if (isCancelled(e)) throw e;
                            if (method === 'mux') {
                                throw new Error(t('muxOnlyMergeFail', { error: (e && e.message ? e.message : e) }));
                            }
                            console.warn('[bili-dl] 浏览器内合并失败，回退到分离下载：', e);
                        }
                    }
                }
            }

            // ---------- 通道 C：兜底 —— 分开下载，人工合并（仅「自动」模式；视频没有音轨时也走这里）----------
            // ---------- Channel C: last resort -- download separately, merge by hand (auto mode only; also used when there is no audio track) ----------
            if (method === 'auto' || !audio) {
                btn.textContent = t('statusDownloadVideo');
                const videoFile = outputName(info, 'mp4');
                await downloadFile(video.urls, videoFile, (name, pct) => { btn.textContent = t('statusVideoPct', { pct: pct }); });

                let audioFile = '';
                if (audio) {
                    btn.textContent = t('statusDownloadAudio');
                    audioFile = outputName(info, 'm4a');
                    await downloadFile(audio.urls, audioFile, (name, pct) => { btn.textContent = t('statusAudioPct', { pct: pct }); });
                }

                const outputFile = outputName(info, 'mp4', currentLang() === 'en' ? ' full' : ' 完整版');
                const command = `ffmpeg -i "${videoFile}" ${audio ? `-i "${audioFile}" -c:v copy -c:a copy` : '-c:v copy'} "${outputFile}"`;
                console.log(`✅ 已下载 P${info.p}/${info.total}`);
                notify(t('fallbackDoneTitle') + '\n' + partLine(info) + '\n\n' + t('fallbackInstructions', { command: command }));
            }
        } catch (err) {
            if (isCancelled(err)) { console.log('[bili-dl] 合并下载已取消'); return; }
            console.error(err);
            notify(t('downloadFail', { error: err.message }));
        } finally {
            btn.textContent = t('btnMerge'); btn.disabled = false;
            endDownload();
        }
    }

    // ===================== 更新提醒 =====================
    // ===================== Update reminder =====================
    let updatePrompted = false;   // 本次页面只提示一次 / at most one prompt per page load
    const UPDATE_SKIP_KEY = 'bili-dl:update-skip';
    function loadSkippedVersion() {
        try { return String(localStorage.getItem(UPDATE_SKIP_KEY) || '').trim(); } catch (e) { return ''; }
    }
    function saveSkippedVersion(version) {
        try { localStorage.setItem(UPDATE_SKIP_KEY, String(version || '').trim()); } catch (e) { /* ignore */ }
    }
    function isNewerVersion(latest, current) {
        const U = window.BiliUpdate;
        return !!(U && U.isNewer(latest, current));
    }
    function fetchLatestRelease() {
        return new Promise((resolve) => {
            if (!chrome.runtime || !chrome.runtime.id) { resolve(null); return; }
            try {
                chrome.runtime.sendMessage({ type: 'check-update' }, (resp) => {
                    void (chrome.runtime && chrome.runtime.lastError);
                    resolve(resp && resp.ok ? resp : null);
                });
            } catch (e) { resolve(null); }
        });
    }
    function isFirefoxEdition() {
        try {
            const manifest = chrome.runtime.getManifest();
            const url = chrome.runtime.getURL ? chrome.runtime.getURL('') : '';
            const U = window.BiliUpdate;
            if (U && U.isFirefoxBuild) return !!U.isFirefoxBuild(manifest, url);
            return !!(manifest && manifest.browser_specific_settings && manifest.browser_specific_settings.gecko);
        } catch (e) { return false; }
    }
    function detectBrowserLabel() {
        const U = window.BiliUpdate;
        try {
            const name = chrome.runtime.getManifest().name || '';
            const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
            const brave = !!(typeof navigator !== 'undefined' && navigator.brave);
            if (U && U.browserLabel) return U.browserLabel(ua, name, brave);
        } catch (e) { /* ignore */ }
        return isFirefoxEdition() ? 'Firefox' : 'Chromium';
    }
    async function checkForUpdate(reason, force) {
        // force = 用户在设置里手动点「检查更新」：不受「本页只提示一次」限制，
        // 也不看「这个版本先不更新」的跳过记录 —— 用户主动问，就该给真实结果。
        // force = the manual "check for updates" button: it ignores both the once-per-page
        // flag and the skip record, because an explicit question deserves a truthful answer.
        if (!force && updatePrompted) return;
        if (dlControl.active) {
            if (force) { notify(t('updateBusy')); return; }
            setTimeout(() => checkForUpdate('下载结束后'), 30000);
            return;
        }
        const res = await fetchLatestRelease();
        if (!res) {
            console.log('[bili-dl] 更新检查失败（网络或 GitHub API），稍后再试');
            if (force) notify(t('updateCheckFailed'));
            return;
        }
        const latest = String(res.latest || '').replace(/^v/i, '');
        if (!latest) return;
        const skipped = force ? '' : loadSkippedVersion();
        const U = window.BiliUpdate;
        const prompt = U && U.shouldPrompt
            ? U.shouldPrompt(latest, EXT_VERSION, skipped)
            : isNewerVersion(latest, EXT_VERSION);
        console.log('[bili-dl] 更新检查：当前 v' + EXT_VERSION + '，最新 v' + latest +
            '（' + (reason || '自动') + '）');
        if (!prompt) {
            if (force) notify(t('updateUpToDate', { current: EXT_VERSION }));
            return;
        }
        // 手动检查时，若上一次的弹窗还开着就先关掉再重开 —— 否则 showUpdatePrompt 会因为
        // 同一个 id 已存在而直接返回，用户点了按钮却毫无反应。
        // On a manual check, drop any dialog still on screen before reopening: otherwise
        // showUpdatePrompt returns early on the duplicate id and the button appears dead.
        const stale = document.getElementById('bili-dl-update');
        if (stale) {
            try { stale.remove(); } catch (e) { stale.style.display = 'none'; }
            updatePromptRefs = null;
        }
        updatePrompted = true;
        showUpdatePrompt(latest, res.html_url, res.assets);
    }
    function openUpdateUrl(url, download, cb, mirror) {
        try {
            chrome.runtime.sendMessage({ type: 'open-url', url: url, download: !!download, mirror: !!mirror }, (resp) => {
                void (chrome.runtime && chrome.runtime.lastError);
                cb(!!(resp && resp.ok), (resp && resp.error) || '');
            });
        } catch (e) {
            cb(false, e && e.message ? e.message : String(e));
        }
    }
    function requestUpdateAction(url, download, mirror) {
        if (!url) {
            notify(t('updateNoUrl'));
            return;
        }
        openUpdateUrl(url, download, (ok, err) => {
            if (!ok) {
                notify(t('updateOpenError', { error: err || t('unknownError') }));
                return;
            }
            if (download) {
                notify(t('updateDownloadStarted'));
            }
        }, mirror);
    }
    function hideHostHint() {
        const hint = document.getElementById('bili-dl-host-hint');
        if (hint) hint.style.display = 'none';
    }
    async function refreshNativeHostHint() {
        const hint = document.getElementById('bili-dl-host-hint');
        if (!hint) return;
        const probe = await nativeAvailable();
        if (probe && probe.ok) { hint.style.display = 'none'; return; }
        hint.style.display = 'flex';
    }
    async function downloadNativeHost(btn) {
        const firefox = isFirefoxEdition();
        const U = window.BiliUpdate;
        const oldText = btn.textContent;
        btn.textContent = t('hostFetching'); btn.disabled = true;
        const res = await fetchLatestRelease();
        if (!res) {
            btn.textContent = oldText; btn.disabled = false;
            notify(t('hostFetchError'));
            return;
        }
        const latest = String(res.latest || '').replace(/^v/i, '');
        // 优先「完整包」：里面已经装好 ffmpeg，用户不用再自己去找一份（约 36MB）。
        // 只有旧版本 Release 没有完整包时才退回精简包，保证老版本也能装。
        // Prefer the "full" package: it already ships ffmpeg, so the user does not have to
        // source one (about 36MB). Fall back to the slim package for older releases.
        const fullName = U ? U.hostAssetName(latest, firefox, true) : '';
        const slimName = U ? U.hostAssetName(latest, firefox, false) : '';
        const list = (res.assets || []).filter(a => a && a.url && (a.name === fullName || a.name === slimName));
        const asset = list.find(a => a.name === fullName) || list.find(a => a.name === slimName);
        if (!asset || !asset.url) {
            btn.textContent = oldText; btn.disabled = false;
            notify(t('hostNoAsset'));
            return;
        }
        openUpdateUrl(asset.url, true, (ok, err) => {
            if (!ok) {
                btn.textContent = oldText; btn.disabled = false;
                notify(t('hostDownloadError', { error: err || t('unknownError') }));
                return;
            }
            notify(t('hostDownloadStarted'));
            hideHostHint();
        });
    }
    function updateButton(text, background) {
        const b = document.createElement('button');
        b.textContent = text;
        b.style.cssText = 'border:none;border-radius:6px;padding:7px 12px;font-size:12px;' +
            'font-weight:600;color:#fff;cursor:pointer;background:' + background;
        return b;
    }
    // 资产角色 → 当前语言下的易懂名称 / 一句说明（词条 updateRole<Role> / updateRole<Role>Note）
    // Asset role -> localised friendly label / one-line description
    // (keys: updateRole<Role> and updateRole<Role>Note)
    function updateRoleLabel(role, fallback) {
        if (!role) return fallback || '';
        return t('updateRole' + role.charAt(0).toUpperCase() + role.slice(1));
    }
    function updateRoleNote(role) {
        if (!role) return '';
        return t('updateRole' + role.charAt(0).toUpperCase() + role.slice(1) + 'Note');
    }
    function showUpdatePrompt(latest, htmlUrl, assets) {
        if (document.getElementById('bili-dl-update')) return;
        const U = window.BiliUpdate;
        const firefox = isFirefoxEdition();
        const browserLabel = detectBrowserLabel();
        const directUrl = U ? U.pickAsset(assets, latest, firefox) : '';

        const overlay = document.createElement('div');
        overlay.id = 'bili-dl-update';
        overlay.style.cssText = [
            'position:fixed', 'inset:0', 'z-index:2147483647',
            'background:rgba(0,0,0,.55)', 'display:flex',
            'align-items:center', 'justify-content:center',
            'font:13px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif'
        ].join(';');

        const box = document.createElement('div');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.style.cssText = [
            'width:430px', 'max-width:calc(100vw - 24px)',
            'background:#1c1c1e', 'color:#f0f0f0',
            'border:1px solid rgba(102,204,255,.45)', 'border-radius:10px',
            'padding:16px 18px', 'box-shadow:0 16px 48px rgba(0,0,0,.6)', 'max-height:88vh', 'overflow-y:auto'
        ].join(';');

        const head = document.createElement('div');
        head.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:8px';
        const title = document.createElement('div');
        title.textContent = t('updateTitle', { v: latest });
        title.style.cssText = 'font-size:15px;font-weight:700;color:#66ccff';
        const close = document.createElement('button');
        close.textContent = '✕';
        close.title = t('updateCloseTitle');
        close.style.cssText = 'background:none;border:none;color:rgba(255,255,255,.6);font-size:16px;cursor:pointer;padding:0 2px;line-height:1';
        head.appendChild(title);
        head.appendChild(close);

        const body = document.createElement('div');
        body.style.cssText = 'font-size:12px;color:rgba(255,255,255,.82);white-space:pre-wrap;margin-bottom:12px';
        body.textContent = t('updateBody', {
            current: EXT_VERSION,
            latest: latest,
            browser: browserLabel,
            directText: directUrl ? t('updateDirectText') : t('updateNoAssetText')
        });

        // ---- 下载列表：Release 里的所有资产，每项两个按钮（直链下载 / 原链接）----
        // 名称与说明按资产角色本地化（update.js assetRole），原文件名作为副标题保留；
        // 列表下方另有一块「各版本说明」逐条解释。点「下载」只发起下载、不关弹窗。
        // Asset list: every asset in the Release, two buttons each (direct / original link).
        // Labels & descriptions are localised per role (update.js assetRole); the raw file name
        // stays as a secondary line. A separate "what are these" block explains each role.
        const ROLE_ORDER = {
            chromiumExt: 1, chromiumQuick: 2, firefoxExt: 3,
            hostChromiumFull: 4, hostChromiumSlim: 5, hostFirefoxFull: 6, hostFirefoxSlim: 7,
            chromiumLatest: 9
        };
        const assetList = (Array.isArray(assets) ? assets : []).filter(a => a && a.url);
        const preferred = (U && U.assetName) ? U.assetName(latest, firefox) : '';
        const roleOf = (name) => (U && U.assetRole) ? U.assetRole(name) : '';
        const ordered = assetList.slice().sort((a, b) => {
            const ap = a.name === preferred ? 0 : (ROLE_ORDER[roleOf(a.name)] || 50);
            const bp = b.name === preferred ? 0 : (ROLE_ORDER[roleOf(b.name)] || 50);
            return ap - bp;
        });
        const fmtSize = (bytes) => {
            const n = Number(bytes) || 0;
            if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
            if (n >= 1024) return Math.round(n / 1024) + ' KB';
            return n + ' B';
        };

        const dlHead = document.createElement('div');
        dlHead.style.cssText = 'font-size:11px;color:rgba(255,255,255,.5);margin-bottom:4px';
        dlHead.textContent = t('updateAssetsLead', { count: ordered.length });

        const dlList = document.createElement('div');
        dlList.id = 'bili-dl-update-assets';
        dlList.style.cssText = 'display:flex;flex-direction:column;gap:2px;max-height:300px;overflow:auto;' +
            'margin-bottom:10px;padding-right:2px';

        const mkRowBtn = (label, bg) => {
            const b = document.createElement('button');
            b.textContent = label;
            b.style.cssText = 'flex:none;border:none;border-radius:4px;padding:2px 7px;font-size:10px;' +
                'font-weight:600;color:#fff;cursor:pointer;background:' + bg;
            return b;
        };

        const assetRows = [];
        ordered.forEach((a) => {
            const role = roleOf(a.name);
            const isPref = a.name === preferred;
            // 竖排：名称独占一整行（可换行、不截断）→ 原文件名小字 → 三个按钮，避免横向被挤成省略号
            // Vertical layout: full-width name (wraps, never ellipsised) -> raw file name -> actions
            const rowEl = document.createElement('div');
            rowEl.style.cssText = 'display:flex;flex-direction:column;gap:2px;padding:2px 0 7px;' +
                'border-bottom:1px solid rgba(255,255,255,.07)';
            const line1 = document.createElement('div');
            line1.style.cssText = 'display:flex;align-items:baseline;gap:8px';
            const labelEl = document.createElement('div');
            labelEl.textContent = updateRoleLabel(role, a.name);
            labelEl.style.cssText = 'flex:1;min-width:0;font-size:11.5px;line-height:1.4;white-space:normal;word-break:break-word;' +
                (isPref ? 'color:#fff;font-weight:700' : 'color:rgba(255,255,255,.88)');
            const sizeEl = document.createElement('span');
            sizeEl.textContent = a.size ? fmtSize(a.size) : '';
            sizeEl.style.cssText = 'flex:none;font-size:9.5px;color:rgba(255,255,255,.42)';
            line1.appendChild(labelEl);
            line1.appendChild(sizeEl);
            const techEl = document.createElement('div');
            techEl.textContent = a.name;
            techEl.title = a.name;
            techEl.style.cssText = 'font-size:9px;line-height:1.3;color:rgba(255,255,255,.36);white-space:normal;word-break:break-all';
            // 三个选项：直链（扩展直接下载，走国内镜像）/ GitHub 下载（新标签打开资产下载地址）/ 官网（Release 页）
            // Three options per asset: direct (extension download via mirror), GitHub download (open
            // the asset URL in a new tab), website (Release page).
            const acts = document.createElement('div');
            acts.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px;margin-top:4px';
            const dlBtn = mkRowBtn(t('updateAssetDownload'), '#0078d4');
            dlBtn.title = t('updateAssetDownloadTip');
            dlBtn.onclick = () => requestUpdateAction(a.url, true, true);   // 直链走国内镜像 / direct via mirror
            const ghBtn = mkRowBtn(t('updateAssetGithub'), 'rgba(102,204,255,.22)');
            ghBtn.title = a.url;
            ghBtn.onclick = () => requestUpdateAction(a.url, false);
            const srcBtn = mkRowBtn(t('updateAssetSource'), 'rgba(255,255,255,.12)');
            srcBtn.title = htmlUrl || '';
            srcBtn.onclick = () => requestUpdateAction(htmlUrl, false);
            acts.appendChild(dlBtn);
            acts.appendChild(ghBtn);
            acts.appendChild(srcBtn);
            rowEl.appendChild(line1);
            rowEl.appendChild(techEl);
            rowEl.appendChild(acts);
            dlList.appendChild(rowEl);
            assetRows.push({ labelEl: labelEl, techEl: techEl, dlBtn: dlBtn, ghBtn: ghBtn, srcBtn: srcBtn, role: role, name: a.name });
        });

        // ---- 各版本说明：单独一块，逐条解释每个角色是什么（只列当前 Release 出现的角色）----
        // "What are these" block: one short line per role that actually appears in the list.
        let helpWrap = null, helpSummary = null;
        const helpItems = [];
        if (ordered.length) {
            helpWrap = document.createElement('details');
            helpWrap.id = 'bili-dl-update-help';
            helpWrap.style.cssText = 'font-size:11px;color:rgba(255,255,255,.72);margin-bottom:10px';
            helpSummary = document.createElement('summary');
            helpSummary.textContent = t('updateAssetsHelp');
            helpSummary.style.cssText = 'cursor:pointer;color:#66ccff;user-select:none';
            helpWrap.appendChild(helpSummary);
            const helpBody = document.createElement('div');
            helpBody.style.cssText = 'margin-top:6px;display:flex;flex-direction:column;gap:4px;' +
                'padding:8px 10px;background:rgba(0,0,0,.28);border:1px solid rgba(255,255,255,.12);border-radius:6px';
            const seen = {};
            ordered.forEach((a) => {
                const role = roleOf(a.name);
                if (!role || seen[role]) return;
                seen[role] = 1;
                const note = updateRoleNote(role);
                if (!note) return;
                const line = document.createElement('div');
                line.style.cssText = 'line-height:1.45';
                const lb = document.createElement('b');
                lb.textContent = updateRoleLabel(role, a.name);
                lb.style.cssText = 'color:rgba(255,255,255,.9);font-weight:600';
                const ds = document.createElement('span');
                ds.textContent = ' — ' + note;
                line.appendChild(lb);
                line.appendChild(ds);
                helpBody.appendChild(line);
                helpItems.push({ role: role, labelEl: lb, descEl: ds });
            });
            helpWrap.appendChild(helpBody);
        }

        const footer = document.createElement('div');
        footer.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end';
        const done = updateButton(t('updateDoneBtn'), '#0078d4');
        const skip = updateButton(t('updateSkipBtn'), 'rgba(255,255,255,.12)');
        const later = updateButton(t('updateLaterBtn'), 'rgba(255,255,255,.06)');

        function closeModal() {
            updatePromptRefs = null;
            try { overlay.remove(); } catch (e) { overlay.style.display = 'none'; }
        }
        function dismiss() {
            closeModal();
            notify(t('updateDismissed'));
        }
        function skipThisVersion() {
            closeModal();
            saveSkippedVersion(latest);
            notify(t('updateSkipped', { v: latest }));
        }
        function markDownloaded() {
            closeModal();
            saveSkippedVersion(latest);
            notify(t('updateDoneNoted', { v: latest }));
        }
        close.onclick = dismiss;
        later.onclick = dismiss;
        skip.onclick = skipThisVersion;
        done.onclick = markDownloaded;
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') dismiss();
        });

        footer.appendChild(done);
        footer.appendChild(skip);
        footer.appendChild(later);
        box.appendChild(head);
        box.appendChild(body);
        if (ordered.length) {
            box.appendChild(dlHead);
            box.appendChild(dlList);
            box.appendChild(helpWrap);
        }
        box.appendChild(footer);
        overlay.appendChild(box);
        updatePromptRefs = {
            overlay: overlay, title: title, body: body, close: close,
            done: done, skip: skip, later: later, dlHead: ordered.length ? dlHead : null,
            assetRows: assetRows, hasAssets: ordered.length > 0,
            helpWrap: helpWrap, helpSummary: helpSummary, helpItems: helpItems,
            latest: latest, browserLabel: browserLabel
        };

        (document.body || document.documentElement).appendChild(overlay);
        try {
            const firstBtn = dlList.querySelector('button');
            (firstBtn || later).focus();
        } catch (e) { /* ignore */ }
    }

    // 弹窗打开期间切换语言/浏览器语言变化时，就地重写文案（不重建，焦点与按钮状态都不丢）。
    // When the language changes while the dialog is open, rewrite its text in place -- no rebuild,
    // so focus and button state survive.
    function refreshUpdatePromptLang() {
        const r = updatePromptRefs;
        if (!r || !r.overlay || !r.overlay.isConnected) return;
        r.title.textContent = t('updateTitle', { v: r.latest });
        r.close.title = t('updateCloseTitle');
        r.body.textContent = t('updateBody', {
            current: EXT_VERSION,
            latest: r.latest,
            browser: r.browserLabel,
            directText: r.hasAssets ? t('updateDirectText') : t('updateNoAssetText')
        });
        r.done.textContent = t('updateDoneBtn');
        r.skip.textContent = t('updateSkipBtn');
        r.later.textContent = t('updateLaterBtn');
        if (r.dlHead) r.dlHead.textContent = t('updateAssetsLead', { count: r.assetRows.length });
        (r.assetRows || []).forEach((x) => {
            x.labelEl.textContent = updateRoleLabel(x.role, x.name);
            x.dlBtn.textContent = t('updateAssetDownload');
            x.dlBtn.title = t('updateAssetDownloadTip');
            x.ghBtn.textContent = t('updateAssetGithub');
            x.srcBtn.textContent = t('updateAssetSource');
        });
        if (r.helpSummary) r.helpSummary.textContent = t('updateAssetsHelp');
        (r.helpItems || []).forEach((x) => {
            x.labelEl.textContent = updateRoleLabel(x.role, '');
            x.descEl.textContent = ' — ' + updateRoleNote(x.role);
        });
    }

    // ===================== UI 按钮组 =====================
    // ===================== UI button group =====================
    let collapsed = false;
    function createButtonGroup() {
        if (document.getElementById('bili-dl-btn-group')) return;
        const container = document.createElement('div');
        container.id = 'bili-dl-btn-group';
        Object.assign(container.style, {
            position: 'fixed', bottom: '16px', right: '16px', zIndex: '99999',
            display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '4px',
            backgroundColor: 'rgba(0,0,0,0.65)', padding: '5px', borderRadius: '10px',
            backdropFilter: 'blur(10px)', boxShadow: '0 4px 20px rgba(0,0,0,0.45)'
        });

        const btnWrap = document.createElement('div');
        Object.assign(btnWrap.style, {
            display: 'flex', flexDirection: 'column', gap: '3px', overflow: 'hidden',
            transition: 'max-height .35s ease, opacity .3s ease, margin .3s ease',
            maxHeight: '600px', opacity: '1', marginBottom: '2px'
        });

        // ---- 清晰度 / 音质选择菜单 ----
        // ---- Quality / audio selectors ----
        const menu = document.createElement('div');
        menu.id = 'bili-dl-settings-panel';
        Object.assign(menu.style, {
            display: 'none', flexDirection: 'column', gap: '2px',
            marginTop: '4px', padding: '6px',
            border: '1px solid rgba(255,255,255,.16)', borderRadius: '6px',
            backgroundColor: 'rgba(0,0,0,.28)'
        });

        // ---- 设置按钮：收纳所有调整项 / Settings button: groups every adjustment control ----
        const settingsBtn = document.createElement('button');
        settingsBtn.id = 'bili-dl-settings-btn';
        settingsBtn.textContent = t('settings');
        Object.assign(settingsBtn.style, {
            backgroundColor: 'rgba(255,255,255,.12)', color: '#fff',
            border: '1px solid rgba(255,255,255,.22)', borderRadius: '5px',
            padding: '4px 8px', cursor: 'pointer', fontSize: '10px', fontWeight: '600',
            width: '100%', textAlign: 'center'
        });
        settingsBtn.onclick = () => {
            const open = menu.style.display !== 'none';
            menu.style.display = open ? 'none' : 'flex';
            settingsBtn.textContent = t(open ? 'settings' : 'settingsHide');
        };
        btnWrap.appendChild(settingsBtn);

        // 关键：不声明 color-scheme 的话，下拉弹层会按系统浅色渲染成白底，
        // Critical: without color-scheme the dropdown popup renders on the system's light background,
        // 而我们为了让文字在深色面板上可见设了 color:#fff → 白底白字看不见。
        // while we set color:#fff for the dark panel -> invisible white-on-white text.
        const selectStyle = {
            width: '172px', backgroundColor: 'rgba(28,28,30,.92)', color: '#f0f0f0',
            border: '1px solid rgba(255,255,255,.22)', borderRadius: '5px',
            padding: '3px 4px', fontSize: '10px', cursor: 'pointer', outline: 'none',
            colorScheme: 'dark'
        };

        // ---- 语言选择 / Language selector ----
        const langLabel = document.createElement('label');
        langLabel.id = 'bili-dl-lang-label';
        langLabel.htmlFor = 'bili-dl-lang';
        langLabel.textContent = t('langLabel');
        Object.assign(langLabel.style, {
            fontSize: '9px', color: 'rgba(255,255,255,.6)', fontWeight: '600', letterSpacing: '.3px'
        });
        const langSel = document.createElement('select');
        langSel.id = 'bili-dl-lang';
        langSel.name = 'bili-dl-lang';
        Object.assign(langSel.style, selectStyle);
        [['zh', '中文 / Chinese'], ['en', 'English / 英文']].forEach(([v, text]) => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = text;
            styleOption(o);
            langSel.appendChild(o);
        });
        langSel.value = currentLang();
        langSel.onchange = () => {
            updatePrefs({
                lang: langSel.value === 'en' ? 'en' : 'zh',
                browserLang: detectBrowserLang()   // 记录基线：浏览器语言没变就尊重手动选择，变了才自动跟随
            });
            applyLanguage();
        };
        menu.appendChild(langLabel);
        menu.appendChild(langSel);

        [{ id: 'bili-dl-vq', kind: 'video', key: 'quality' },
        { id: 'bili-dl-aq', kind: 'audio', key: 'audio' }].forEach(({ id, kind, key }) => {
            const label = document.createElement('label');
            label.id = id + '-label';
            label.htmlFor = id;
            label.textContent = t(key);
            Object.assign(label.style, {
                fontSize: '9px', color: 'rgba(255,255,255,.6)', fontWeight: '600', letterSpacing: '.3px'
            });

            const sel = document.createElement('select');
            sel.id = id;
            sel.name = id;
            Object.assign(sel.style, selectStyle);

            const auto = document.createElement('option');
            auto.value = 'auto';
            auto.textContent = t('auto');
            styleOption(auto);
            sel.appendChild(auto);
            sel.value = 'auto';

            sel.onchange = () => {
                savePrefs(currentSelection('video'), currentSelection('audio'));
                const shown = sel.options[sel.selectedIndex];
                console.log(`[bili-dl] ${t(key)}已选：` + (shown ? shown.textContent : sel.value));
            };

            menu.appendChild(label);
            menu.appendChild(sel);
        });

        // ---- 音频格式（m4a / mp3）----
        // ---- Audio format (m4a / mp3) ----
        // 单独的第三个下拉：只影响「🎵 音频」这个按钮，合并下载走的仍是原始 m4a。
        // A third standalone dropdown: it only affects the "audio" button; the merge flow
        // keeps using the original m4a.
        const afmtLabel = document.createElement('label');
        afmtLabel.id = 'bili-dl-afmt-label';
        afmtLabel.htmlFor = 'bili-dl-afmt';
        afmtLabel.textContent = t('format');
        Object.assign(afmtLabel.style, {
            fontSize: '9px', color: 'rgba(255,255,255,.6)', fontWeight: '600', letterSpacing: '.3px'
        });

        const afmtSel = document.createElement('select');
        afmtSel.id = 'bili-dl-afmt';
        afmtSel.name = 'bili-dl-afmt';
        Object.assign(afmtSel.style, selectStyle);
        [['m4a', 'afmtM4a'], ['mp3', 'afmtMp3'], ['wav', 'afmtWav']].forEach(([v, key]) => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = t(key);
            styleOption(o);
            afmtSel.appendChild(o);
        });
        const savedAf = loadPrefs().af;
        afmtSel.value = (savedAf === 'mp3' || savedAf === 'wav') ? savedAf : 'm4a';
        afmtSel.onchange = () => {
            saveAudioFormat(afmtSel.value);
            const shown = afmtSel.options[afmtSel.selectedIndex];
            console.log('[bili-dl] 音频格式已选：' + (shown ? shown.textContent : afmtSel.value));
        };
        menu.appendChild(afmtLabel);
        menu.appendChild(afmtSel);

        // ---- 合并方式（自动 / 仅 FFmpeg / 仅浏览器内）----
        // ---- Merge method (auto / FFmpeg only / in-browser only) ----
        const mmLabel = document.createElement('label');
        mmLabel.id = 'bili-dl-mm-label';
        mmLabel.htmlFor = 'bili-dl-mm';
        mmLabel.textContent = t('merge');
        Object.assign(mmLabel.style, {
            fontSize: '9px', color: 'rgba(255,255,255,.6)', fontWeight: '600', letterSpacing: '.3px'
        });

        const mmSel = document.createElement('select');
        mmSel.id = 'bili-dl-mm';
        mmSel.name = 'bili-dl-mm';
        Object.assign(mmSel.style, selectStyle);
        [['auto', 'mmAuto'], ['ffmpeg', 'mmFfmpeg'], ['mux', 'mmMux']].forEach(([v, key]) => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = t(key);
            styleOption(o);
            mmSel.appendChild(o);
        });
        mmSel.value = (loadPrefs().mm === 'ffmpeg' || loadPrefs().mm === 'mux') ? loadPrefs().mm : 'auto';
        mmSel.onchange = () => {
            saveMergeMethod(mmSel.value);
            const shown = mmSel.options[mmSel.selectedIndex];
            console.log('[bili-dl] 合并方式已选：' + (shown ? shown.textContent : mmSel.value));
        };
        menu.appendChild(mmLabel);
        menu.appendChild(mmSel);

        const refreshBtn = document.createElement('button');
        refreshBtn.id = 'bili-dl-refresh';
        refreshBtn.textContent = t('refresh');
        Object.assign(refreshBtn.style, {
            backgroundColor: 'rgba(102,204,255,.20)', color: '#fff',
            border: '1px solid rgba(102,204,255,.35)', borderRadius: '5px',
            padding: '3px 8px', cursor: 'pointer', fontSize: '9.5px', fontWeight: '600',
            marginTop: '3px', width: '100%'
        });
        refreshBtn.onclick = () => refreshStreamMenu(refreshBtn);
        menu.appendChild(refreshBtn);

        const pathBtn = document.createElement('button');
        pathBtn.id = 'bili-dl-path';
        pathBtn.textContent = t('path');
        Object.assign(pathBtn.style, {
            backgroundColor: 'rgba(255,255,255,.10)', color: '#fff',
            border: '1px solid rgba(255,255,255,.25)', borderRadius: '5px',
            padding: '3px 8px', cursor: 'pointer', fontSize: '9.5px', fontWeight: '600',
            marginTop: '3px', width: '100%'
        });
        pathBtn.onclick = () => detectDownloadPath(pathBtn);
        menu.appendChild(pathBtn);

        const hostHint = document.createElement('div');
        hostHint.id = 'bili-dl-host-hint';
        hostHint.style.cssText = 'display:none;gap:3px;align-items:center;margin-top:3px';
        const hostBtn = document.createElement('button');
        hostBtn.id = 'bili-dl-host-download';
        hostBtn.textContent = t('hostDownload');
        hostBtn.title = t('hostBtnTitle');
        Object.assign(hostBtn.style, {
            flex: '1', backgroundColor: 'rgba(255,153,0,.18)', color: '#ffd28a',
            border: '1px solid rgba(255,153,0,.45)', borderRadius: '5px',
            padding: '3px 6px', cursor: 'pointer', fontSize: '9.5px', fontWeight: '600'
        });
        hostBtn.onclick = () => downloadNativeHost(hostBtn);
        const hostClose = document.createElement('button');
        hostClose.id = 'bili-dl-host-dismiss';
        hostClose.textContent = '✕';
        hostClose.title = t('hostCloseTitle');
        Object.assign(hostClose.style, {
            width: '20px', flex: '0 0 20px', backgroundColor: 'transparent',
            color: 'rgba(255,255,255,.55)', border: '1px solid rgba(255,255,255,.18)',
            borderRadius: '5px', padding: '2px 0', cursor: 'pointer', fontSize: '9px'
        });
        hostClose.onclick = () => {
            hideHostHint();
            notify(t('hostCloseToast'));
        };
        hostHint.appendChild(hostBtn);
        hostHint.appendChild(hostClose);
        menu.appendChild(hostHint);

        // ---- 手动检查更新 / Manual update check ----
        // 自动检查受「本页只提示一次」和「这个版本先不更新」两条限制；这个按钮是用户主动问，
        // 两条都绕开（见 checkForUpdate 的 force 参数），已忽略的版本也会照常提示。
        // The automatic check obeys once-per-page and the skip record; this button is an explicit
        // request, so it bypasses both (see checkForUpdate's force argument) -- even a previously
        // skipped version is reported again.
        const checkBtn = document.createElement('button');
        checkBtn.id = 'bili-dl-check-update';
        checkBtn.textContent = t('checkUpdate');
        checkBtn.title = t('checkUpdateTitle');
        Object.assign(checkBtn.style, {
            backgroundColor: 'rgba(255,255,255,.10)', color: '#fff',
            border: '1px solid rgba(255,255,255,.25)', borderRadius: '5px',
            padding: '3px 8px', cursor: 'pointer', fontSize: '9.5px', fontWeight: '600',
            marginTop: '3px', width: '100%'
        });
        checkBtn.onclick = async () => {
            checkBtn.disabled = true;
            checkBtn.textContent = t('checkingUpdate');
            try { await checkForUpdate('手动检查', true); }
            finally {
                checkBtn.disabled = false;
                checkBtn.textContent = t('checkUpdate');
            }
        };
        menu.appendChild(checkBtn);

        btnWrap.appendChild(menu);

        const buttons = [
            { id: 'bili-dl-audio', text: t('btnAudio'), color: '#66ccff', hover: '#44aadd', action: downloadAudio },
            { id: 'bili-dl-video', text: t('btnVideo'), color: '#EE0000', hover: '#cc0000', action: downloadVideoOnly },
            { id: 'bili-dl-merge', text: t('btnMerge'), color: '#ff6600', hover: '#dd5500', action: downloadVideoWithAudio }
        ];

        buttons.forEach(({ id, text, color, hover, action }) => {
            const btn = document.createElement('button');
            btn.id = id; btn.textContent = text;
            Object.assign(btn.style, {
                backgroundColor: color, color: '#fff', border: 'none', borderRadius: '5px',
                padding: '5px 12px', cursor: 'pointer', fontSize: '11px', fontWeight: '600',
                whiteSpace: 'nowrap', transition: 'background .2s, transform .15s',
                boxShadow: '0 2px 4px rgba(0,0,0,.3)', width: '100%', minWidth: '92px', textAlign: 'center'
            });
            btn.onmouseenter = () => { btn.style.backgroundColor = hover; btn.style.transform = 'scale(1.03)'; };
            btn.onmouseleave = () => { btn.style.backgroundColor = color; btn.style.transform = 'scale(1)'; };
            btn.onclick = () => action(btn);
            btnWrap.appendChild(btn);
        });

        // ---- 暂停 / 取消 ----
        // ---- Pause / cancel ----
        const ctrlRow = document.createElement('div');
        Object.assign(ctrlRow.style, {
            display: 'flex', gap: '3px', marginTop: '5px', paddingTop: '5px',
            borderTop: '1px solid rgba(255,255,255,.14)'
        });

        const ctrlBtnStyle = {
            flex: '1', border: 'none', borderRadius: '5px', padding: '4px 6px',
            cursor: 'pointer', fontSize: '10px', fontWeight: '600', color: '#fff',
            whiteSpace: 'nowrap', transition: 'background .2s'
        };

        const pauseBtn = document.createElement('button');
        pauseBtn.id = 'bili-dl-pause';
        pauseBtn.textContent = t('pause');
        Object.assign(pauseBtn.style, ctrlBtnStyle);
        pauseBtn.style.backgroundColor = 'rgba(255,255,255,.18)';
        pauseBtn.onmouseenter = () => { if (!pauseBtn.disabled) pauseBtn.style.backgroundColor = 'rgba(255,255,255,.30)'; };
        pauseBtn.onmouseleave = () => { pauseBtn.style.backgroundColor = 'rgba(255,255,255,.18)'; };
        pauseBtn.onclick = () => togglePause();

        const cancelBtn = document.createElement('button');
        cancelBtn.id = 'bili-dl-cancel';
        cancelBtn.textContent = t('cancel');
        Object.assign(cancelBtn.style, ctrlBtnStyle);
        cancelBtn.style.backgroundColor = 'rgba(255,80,80,.55)';
        cancelBtn.onmouseenter = () => { if (!cancelBtn.disabled) cancelBtn.style.backgroundColor = 'rgba(255,80,80,.75)'; };
        cancelBtn.onmouseleave = () => { cancelBtn.style.backgroundColor = 'rgba(255,80,80,.55)'; };
        cancelBtn.onclick = () => cancelDownload();

        ctrlRow.appendChild(pauseBtn);
        ctrlRow.appendChild(cancelBtn);
        btnWrap.appendChild(ctrlRow);

        const toggleBtn = document.createElement('button');
        toggleBtn.textContent = '▲';
        Object.assign(toggleBtn.style, {
            backgroundColor: 'rgba(102,204,255,0.28)', color: '#fff', border: 'none', borderRadius: '5px',
            padding: '2px 10px', cursor: 'pointer', fontSize: '9px', fontWeight: '700', alignSelf: 'center'
        });
        toggleBtn.onclick = () => {
            collapsed = !collapsed;
            btnWrap.style.maxHeight = collapsed ? '0px' : '600px';
            btnWrap.style.opacity = collapsed ? '0' : '1';
            toggleBtn.style.transform = collapsed ? 'rotate(180deg)' : 'rotate(0deg)';
        };

        container.appendChild(btnWrap);
        container.appendChild(toggleBtn);
        document.body.appendChild(container);

        refreshControlButtons();   // 无下载在跑时，「暂停 / 取消」先置灰 / grey out pause/cancel while nothing is downloading

        // 面板建好后顺手把可选档位拉回来，用户不必手动点 ↻
        // Once the panel exists, pull the available tiers in so nobody has to click the refresh button
        // （延后一点，避开刚进页面时播放器自己那一波请求）
        //   (delayed slightly to dodge the burst of requests the player fires on page load)
        setTimeout(() => autoLoadStreamMenu('页面加载'), 1800);
        setTimeout(() => refreshNativeHostHint(), 2500);
        setTimeout(() => checkForUpdate('页面加载'), 5000);
    }

    function ensureButtonGroupExists() {
        if (!document.getElementById('bili-dl-btn-group')) createButtonGroup();
    }

    if (document.readyState === 'complete') ensureButtonGroupExists();
    else window.addEventListener('load', ensureButtonGroupExists);

    const observer = new MutationObserver(ensureButtonGroupExists);
    observer.observe(document.body, { childList: true, subtree: true });

    let lastPath = location.pathname + location.search;
    setInterval(() => {
        const current = location.pathname + location.search;
        if (current !== lastPath) {
            lastPath = current;
            setTimeout(ensureButtonGroupExists, 1500);
            // B 站是单页应用，切分P只改 URL 不刷新 → 这里补一次自动读取
            // Bilibili is a SPA: switching parts only changes the URL, so trigger another auto-load here
            setTimeout(() => autoLoadStreamMenu('切换分P'), 2600);
        }
    }, 800);
})();
