import type { DownloadCatalog } from "./downloads.js";
import { ACCOUNT_JS, BROWSER_HTTP_JS, SITE_CSS, WEBSITE_THEME_CSS } from "./websiteAssets.js";
import { asset, escapeHtml, renderDocument, renderSiteHeader, renderSiteFooter } from "./websiteHtml.js";

interface WebsiteOptions {
  baseURL: string;
  version: string;
  downloads: DownloadCatalog;
  publicRegistration: boolean;
  environment: "development" | "test" | "production";
}

function layout(content: string, current: "home" | "download" | "account" = "home"): string {
  return `${renderSiteHeader({ current })}${content}${renderSiteFooter()}`;
}

function renderProductPreview(kind: "workspace" | "cross-device"): string {
  const task = `<div class="preview-task"><span class="badge">待检查</span><h3>准备项目发布</h3><p>Session 已完成本轮执行，等待检查结果。</p></div>`;
  const body = kind === "workspace"
    ? `<div class="workspace-preview"><div class="preview-toolbar"><strong>Corptie / 示例项目</strong><span>项目 · 任务 · 执行</span></div><div class="preview-layout"><div class="preview-sidebar" aria-hidden="true"><p>工作空间</p><p class="selected">示例项目</p><p>发布准备</p><p>交付文件</p></div><div class="preview-content"><p class="eyebrow">WORK / 示例项目</p><h3>让每一步，都有清晰的去向。</h3><div class="preview-columns">${task}<div class="preview-task"><strong>执行与交付</strong><ol><li>明确任务与验收标准</li><li>由 Session 推进执行</li><li>检查修改与交付文件</li></ol></div></div></div></div></div>`
    : `<div class="phone-preview"><p>Corptie · 移动端</p><h3>项目进展，随时接续。</h3>${task}<div class="preview-task"><strong>桌面端连接</strong><p>登录同一 Cloud 账号，连接 Mac，查看工作并参与交互。</p></div></div>`;
  return `<figure class="product-preview">${body}<figcaption class="preview-caption">界面示意 · 示例内容，非实际运行状态</figcaption></figure>`;
}

function renderHomeHero(options: { publicRegistration: boolean }): string {
  return `<section class="hero"><p class="eyebrow">CORPTIE · 为持续推进的工作而设计</p><h1>把项目、任务与 AI 执行，<br>放进同一个工作台。</h1><p class="lead">连接本地项目、任务与 Session，让执行、协作和交付有序衔接。在 Mac 上专注工作，在移动端继续参与。</p><div class="actions"><a class="button primary" href="/download">下载 Corptie</a><a class="button" href="#workflow">了解工作流程</a></div><p class="tag">macOS 桌面端 · iPhone 与 iPad 移动端${options.publicRegistration ? ' · <a href="/auth/sign-up">创建账号</a>' : ""}</p>${renderProductPreview("workspace")}</section>`;
}

function renderWorkflowSection(): string {
  const steps = [
    ["01 / WORK", "从项目出发", "关联本地项目，整理背景与长期目标。"],
    ["02 / TASK", "明确这次要做什么", "将目标拆成具体任务，写清验收标准。"],
    ["03 / SESSION", "让执行持续推进", "由 Session 执行，按需协作、审批与跟进。"],
    ["04 / DELIVERY", "检查，然后交付", "查看修改、验证证据与交付文件，再完成合并。"]
  ];
  return `<section id="workflow" aria-labelledby="workflow-title"><div class="section-intro"><p class="eyebrow">从想法到交付</p><h2 id="workflow-title">每一步，都在同一条工作流程里。</h2><p>项目保留背景，任务定义目标，Session 推进执行。结果也有清楚的归处。</p></div><ol class="workflow">${steps.map(([number, title, text]) => `<li><span>${number}</span><h3>${title}</h3><p>${text}</p></li>`).join("")}</ol></section>`;
}

function renderCrossDeviceSection(): string {
  return `<section class="cross-device" aria-labelledby="mobile-title"><div><p class="eyebrow">桌面执行 · 移动参与</p><h2 id="mobile-title">离开桌面，<br>工作也能接续。</h2><p class="lead">Mac 负责本地项目与运行环境。移动端通过 Corptie Cloud 与桌面端建立连接，让你继续查看进展、参与交互。</p><a href="/download">查看平台与安装要求 →</a></div>${renderProductPreview("cross-device")}</section>`;
}

export function renderHomePage(publicRegistration: boolean): string {
  const features = [
    ["项目与任务", "给工作一个清晰的上下文", "用 Work 组织项目与长期背景，用 Task 明确目标与验收标准；资料与交付文件由 Artifacts 管理。"],
    ["执行与协作", "按工作需要，安排执行", "通过 Agent 配置与 Skills 定义工作方式，由 Session 执行任务，并通过授权 Channel 协作。支持不同 Provider 运行环境。"],
    ["代码与交付", "从独立修改，到检查合并", "将任务关联到本地仓库与 Worktree，在独立工作目录中推进修改，检查结果后再合并交付。"]
  ];
  return layout(`<main id="main" class="wrap">${renderHomeHero({ publicRegistration })}${renderWorkflowSection()}<section id="features" aria-labelledby="features-title"><div class="section-intro"><p class="eyebrow">围绕真实工作</p><h2 id="features-title">让工具衔接起来，让注意力留给工作。</h2></div><div class="grid">${features.map(([label, title, text]) => `<article class="panel"><span class="feature-number">${label}</span><h3>${title}</h3><p>${text}</p></article>`).join("")}</div></section>${renderCrossDeviceSection()}<section class="closing panel"><h2>从下一项工作开始。</h2><p>准备你的项目，让想法一步步成为可以交付的结果。</p><div class="actions"><a class="button primary" href="/download">下载 Corptie</a><a href="/account">我的账号 →</a></div></section></main>`);
}

export function renderDownloadPage(catalog: DownloadCatalog): string {
  const mac = catalog.macOS;
  const buttons = [mac.dmgURL ? `<a class="button primary" href="${escapeHtml(mac.dmgURL)}" rel="noopener noreferrer">下载 DMG</a>` : "", mac.pkgURL ? `<a class="button" href="${escapeHtml(mac.pkgURL)}" rel="noopener noreferrer">下载 PKG</a>` : ""].join("");
  return layout(`<main id="main" class="wrap"><section><p class="eyebrow">下载与安装</p><h1>为你的工作设备<br>准备 Corptie。</h1><p class="lead">桌面端运行本地工作，移动端连接桌面端。选择适合设备的版本，并查看安装要求。</p></section><section class="platforms" aria-label="平台下载"><article class="panel"><span class="platform-label">桌面工作台</span><h2>macOS</h2><p class="tag">Apple Silicon · macOS 14 或更高版本</p>${buttons ? `<p>版本 ${escapeHtml(mac.version ?? "")}</p><div class="actions">${buttons}</div><p class="muted">安装包来自 GitHub Releases，点击后将前往官方发布资产。</p>` : '<p class="status">正式安装包暂未开放下载。</p>'}</article><article class="panel"><span class="platform-label">随时参与</span><h2>iPhone 与 iPad</h2>${catalog.iOSURL ? `<p>通过发布页面查看设备兼容性与安装要求。</p><div class="actions"><a class="button" href="${escapeHtml(catalog.iOSURL)}" rel="noopener noreferrer">${new URL(catalog.iOSURL).hostname === "testflight.apple.com" ? "通过 TestFlight 安装" : "前往 App Store"}</a></div>` : '<p class="status">移动端下载入口待发布。</p>'}</article></section><section aria-labelledby="install-title"><h2 id="install-title">开始使用</h2><ol class="steps"><li>下载并安装对应平台的正式版本。</li><li>在 Mac 上准备项目，以及已经完成认证的 Provider 运行环境。</li><li>创建 Work 和 Task，由 Session 推进具体工作。</li><li>需要移动连接时，在桌面端与移动端登录同一 Corptie Cloud 账号。</li></ol>${catalog.notesURL ? `<p><a href="${escapeHtml(catalog.notesURL)}" rel="noopener noreferrer">查看版本发布说明 →</a></p>` : ""}</section></main>`, "download");
}

export function renderAccountPage(): string {
  return layout(`<main id="main" class="wrap narrow" data-account-page>
    <svg width="0" height="0" aria-hidden="true" class="account-symbols">
      <defs>
        <linearGradient id="metal"><stop stop-color="#64686b"/><stop offset=".08" stop-color="#c3c5c5"/><stop offset=".5" stop-color="#edf0f0"/><stop offset=".91" stop-color="#d6d9dc"/><stop offset="1" stop-color="#61656c"/></linearGradient>
        <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#a5c8dd"/><stop offset=".55" stop-color="#e9e6d0"/><stop offset="1" stop-color="#dc9476"/></linearGradient>
        <symbol id="wall" viewBox="0 0 40 24" preserveAspectRatio="none"><path fill="url(#sky)" d="M0 0H40V24H0Z"/><path fill="#f7c199" d="M0 11 20 5 40 19V24H0Z"/><path fill="#6392b2" d="M0 13 9 11l7 2 4-1 8 1 12-7v18H0Z"/><path fill="#35587c" d="m0 7 14 6 4 3 11 2 11-4v10H0Z"/><path fill="#193149" d="m0 15 11 4 10 2 10-3 9-5v11H0Z"/></symbol>
      </defs>
    </svg>
    <template data-icon-windows><svg role="img" aria-label="Windows" viewBox="0 0 48 36" width="42" height="32"><path fill="currentColor" d="M9 4h13v13H9zm15 0h13v13H24zM9 19h13v13H9zm15 0h13v13H24z"/></svg></template>
    <template data-icon-mac><svg role="img" aria-label="Mac" viewBox="0 0 48 36" width="42" height="32"><rect x="4.8" y="3.8" width="38.4" height="26" rx="2.5" fill="#262729" stroke="#96999b" stroke-width=".9"/><use href="#wall" x="6.35" y="5.4" width="35.3" height="22.35"/><rect x="21" y="5" width="6" height="1.4" rx=".6" fill="#14181b"/><path d="M.8 29h46.4q0 3-5 3H5.8q-5 0-5-3Z" fill="url(#metal)" stroke="#73757a" stroke-width=".55"/><path fill="#949697" d="M19 29h10l-1 1h-8Z"/></svg></template>
    <template data-icon-phone><svg role="img" aria-label="手机" viewBox="0 0 48 36" width="42" height="32"><rect x="15.8" y=".9" width="16.4" height="34" rx="4.1" fill="#17191b" stroke="#85868a" stroke-width=".8"/><rect x="17.1" y="2.35" width="13.8" height="31" rx="2.7" fill="#f3c297"/><path d="M17.1 12Q30 19 30.9 4v19q-11 5-13.8-1Z" fill="#d57956"/><path d="M17.1 15q4 8 13.8 1v14q0 3.4-3 3.4h-7.8q-3 0-3-3Z" fill="#92b3c4"/><path d="M17.1 24q10 5 13.8-4v10q0 3.4-3 3.4h-7.8q-3 0-3-3Z" fill="#2e4d6a"/><rect x="21" y="3.5" width="6" height="1.7" rx="1" fill="#191a1d"/></svg></template>
    <template data-icon-tablet><svg role="img" aria-label="平板电脑" viewBox="0 0 48 36" width="42" height="32"><rect x="10.7" y=".95" width="26.6" height="34.1" rx="3" fill="#161718" stroke="#878a90" stroke-width=".8"/><rect x="12.55" y="2.8" width="22.9" height="30.4" rx="1.55" fill="#cee2eb"/><path d="M12.6 5q20-4 22.8 15V31q0 2-1.6 2H14q-1.4 0-1.4-2Z" fill="#83a5ce"/><path d="M12.6 13q15-2 22.8 11v7q0 2-1.6 2H14q-1.4 0-1.4-2Z" fill="#3d5a94"/><path d="M12.6 19q18 0 22.8 12 0 2-1.6 2H14q-1.4 0-1.4-2Z" fill="#23355d"/></svg></template>
    <template data-icon-mobile><svg class="account-icon" role="img" aria-label="移动设备" viewBox="0 0 24 24" width="42" height="28" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="12.6" y="7" width="8.7" height="15" rx="1.8"/><path d="M10 20H4q-2 0-2-2V4q0-2 2-2h11q2 0 2 2m-.9 15.2h1.8"/></svg></template>
    <div class="account-row"><h1 class="account-title">我的账号</h1><button data-refresh hidden aria-label="刷新资料" title="刷新资料"><svg class="account-icon" aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M19.8 9a8 8 0 1 0 .2 6.3M20 3.6v6h-5.9"/></svg></button></div>
    <noscript>此页需要 JavaScript 才能检查登录状态并加载账号资料。<a href="/auth/sign-in">前往登录</a></noscript>
    <p class="status" data-account-status role="status" aria-live="polite">正在检查登录状态…</p>
    <button type="button" data-retry hidden>重试</button>
    <a href="/auth/sign-in" data-login hidden>重新登录</a>
    <div data-profile hidden>
      <section class="panel account-row account-hero" aria-label="个人资料">
        <span class="portrait" aria-hidden="true"><img data-avatar hidden alt=""><span data-initial></span></span>
        <div><h2 data-name></h2><span data-email></span> <span data-verified></span></div>
        <button class="primary" data-edit><svg class="account-icon" aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M17 4.5 5 16.6 3.5 21 8 19.7 20.2 7.6C23.1 4.8 19.9 1.6 17 4.5Zm-2.2 2.2 3.3 3.2"/></svg>编辑资料</button>
      </section>
      <section aria-labelledby="security-title"><h2 id="security-title">账号与安全</h2>
        <dl class="panel">
          <dt><svg class="account-icon" aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 19a5 5 0 0 1-.9-9.9A6.3 6.3 0 0 1 18.4 10a4.5 4.5 0 0 1-.6 9H7Z"/></svg>云端资料</dt><dd><button data-scope>查看保管范围<span aria-hidden="true"> ›</span></button></dd>
          <dt><svg class="account-icon" aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4.7" y="10" width="14.6" height="11" rx="2.5"/><path d="M7.5 10V7a4.5 4.5 0 0 1 9 0v3M12 15v1.5"/></svg>登录密码</dt><dd><a href="/auth/recover">重置密码<span aria-hidden="true"> ↗</span></a></dd>
          <dt data-date-label><svg class="account-icon" aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="16.5" rx="2.5"/><path d="M7.5 2.5v4m9-4v4M3 10h18M7.8 14H8m4 0h.2m4 0h.2m-8.6 3.6H8m4 0h.2"/></svg>注册时间</dt><dd data-created></dd>
        </dl>
      </section>
      <section aria-labelledby="devices-title">
        <div class="account-row"><h2 id="devices-title">账号设备 <span data-count></span></h2><button data-manage hidden>管理设备 ›</button></div>
        <p class="status" data-device-status role="status" aria-live="polite"></p>
        <ul class="panel devices" data-devices hidden></ul>
        <button type="button" data-device-retry hidden>重试</button>
        <p class="tag" data-device-hint hidden></p>
      </section>
      <button data-sign-out disabled><svg class="account-icon" aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H5q-2 0-2 2v12q0 2 2 2h6M9 12h13m-5-5 5 5-5 5"/></svg>退出登录</button>
    </div>
    <dialog aria-labelledby="scope-title" data-scope-dialog>
      <h2 id="scope-title">云端保管范围</h2>
      <h3>个人资料</h3><p>显示名和头像。使用同一账号登录后，各设备都会显示这份资料。</p>
      <h3>账号与安全</h3><p>账号标识、登录邮箱、验证状态和注册时间。密码由登录服务单独管理。</p>
      <h3>设备登记</h3><p>设备名称、类型、登记时间及授权记录，可在“管理设备”中撤销。</p>
      <p class="muted">项目文件、会话、记忆、模型服务密钥和局域网配对不随账号资料同步。</p>
      <form method="dialog"><button class="primary">知道了</button></form>
    </dialog>
    <dialog aria-labelledby="edit-title" data-editor>
      <h2 id="edit-title">编辑资料</h2>
      <div class="account-row">
        <span class="portrait"><img data-preview alt="头像预览" hidden><span data-placeholder></span></span>
        <input type="file" hidden data-file accept="image/jpeg,image/png,image/webp">
        <button data-choose>更换头像</button><button data-default>使用默认头像</button>
      </div>
      <label>显示名<input type="text" data-display-name required autocomplete="off"></label>
      <p class="muted">显示名限 1 到 100 个字符。保存时只上传裁剪后的头像。</p>
      <p data-edit-error role="alert"></p>
      <div class="actions"><button data-cancel>取消</button><button data-save class="primary">确认保存</button></div>
    </dialog>
  </main>`, "account");
}

export function renderRobotsTxt(baseURL: string): string {
  return `User-agent: *\nAllow: /\nDisallow: /account\nDisallow: /auth/\nDisallow: /api/\nDisallow: /v1/\nSitemap: ${baseURL}/sitemap.xml\n`;
}

export function renderSitemap(baseURL: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/", "/download"].map(path => `<url><loc>${escapeHtml(baseURL + path)}</loc></url>`).join("")}</urlset>`;
}

export function createWebsiteHandler(options: WebsiteOptions): (request: Request) => Promise<Response | null> {
  const cache = options.environment === "production" ? "public, max-age=60" : "no-store";
  const assetsCache = options.environment === "production" ? "public, max-age=3600" : "no-store";
  const document = (path: string, title: string, description: string, body: string, account = false) => renderDocument({
    title, description, body, styles: ["/assets/theme.css", "/assets/site.css"],
    account, scripts: account ? ["/assets/web-http.js", "/assets/account.js"] : [],
    ...(account ? { noIndex: true } : { canonicalURL: options.baseURL + path }),
    assetVersion: options.version, cacheControl: account ? "no-store" : cache
  });
  const responses = new Map<string, Response>([
    ["/", document("/", "项目、任务与执行", "Corptie 将项目、任务、Session、Agent 和 Git 工具连接在一起，形成从想法到交付的工作流程。", renderHomePage(options.publicRegistration))],
    ["/download", document("/download", "下载 Corptie", "查看 Corptie 的平台、系统要求、正式下载入口与安装说明。", renderDownloadPage(options.downloads))],
    ["/account", document("/account", "我的账号", "查看 Corptie Cloud 账号资料与已登记设备。", renderAccountPage(), true)],
    ["/assets/theme.css", asset(WEBSITE_THEME_CSS, "text/css; charset=utf-8", assetsCache)],
    ["/assets/site.css", asset(SITE_CSS, "text/css; charset=utf-8", assetsCache)],
    ["/assets/web-http.js", asset(BROWSER_HTTP_JS, "text/javascript; charset=utf-8", assetsCache)],
    ["/assets/account.js", asset(ACCOUNT_JS, "text/javascript; charset=utf-8", assetsCache)],
    ["/robots.txt", asset(renderRobotsTxt(options.baseURL), "text/plain; charset=utf-8", cache)],
    ["/sitemap.xml", asset(renderSitemap(options.baseURL), "application/xml; charset=utf-8", cache)]
  ]);
  // Store encoded bodies, not Response.clone() tee branches: a long-lived
  // unconsumed clone would retain queued stream chunks on every request.
  const encoded = new Map([...responses].map(([path, response]) => [path, {
    headers: response.headers, bytes: response.arrayBuffer()
  }]));
  // Bodies are small immutable byte arrays. Each request gets a fresh stream.
  return async request => {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const path = new URL(request.url).pathname;
    const entry = encoded.get(path);
    if (!entry) return null;
    return new Response(request.method === "HEAD" ? null : await entry.bytes, { headers: entry.headers });
  };
}
