export const WEBSITE_THEME_CSS = `
:root{color-scheme:light dark;font:16px/1.65 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--bg:#f6f7f9;--text:#1a1f21;--muted:#58636c;--accent:#365f94;--line:rgba(37,54,74,.14);--surface:rgba(255,255,255,.78);--solid:#fff;--nav:rgba(255,255,255,.88);--tint:#e9eff7;--shadow:0 12px 36px rgba(32,51,77,.055);--radius:20px}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 80% 0%,rgba(175,199,232,.23),transparent 45rem),var(--bg);color:var(--text)}a{color:var(--accent);text-underline-offset:4px}a,button{touch-action:manipulation}a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid Highlight;outline-offset:4px}[hidden]{display:none!important}
.wrap{width:min(1080px,calc(100% - 48px));margin-inline:auto}.site-header{padding-top:20px}.nav-shell{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:56px;padding:8px 18px;background:var(--solid);border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow)}.brand{display:inline-flex;align-items:center;gap:9px;font-size:1.05rem;font-weight:650;letter-spacing:-.04em;text-decoration:none;color:var(--text)}.brand-symbol{display:grid;place-items:center;width:28px;height:28px;border:1px solid var(--line);border-radius:9px;background:var(--tint);color:var(--accent);font-size:17px}.site-header nav,.site-footer nav{display:flex;flex-wrap:wrap;align-items:center;gap:4px 20px}.site-header nav a{display:inline-flex;align-items:center;min-height:40px;font-size:.85rem;color:var(--muted);text-decoration:none}.site-header nav a:hover,.site-header nav a[aria-current]{color:var(--text)}.site-header nav a[aria-current]{text-decoration:underline}.skip{position:absolute;z-index:2;top:8px;left:8px;transform:translateY(-200%);padding:8px 16px;background:var(--solid)}.skip:focus{transform:none}
.button,button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 20px;border:1px solid var(--line);border-radius:12px;background:var(--solid);color:var(--text);font:inherit;font-size:.95rem;font-weight:550;text-decoration:none;cursor:pointer}.primary{background:var(--text);color:var(--bg)}.button:hover,button:hover{border-color:var(--accent)}button:disabled{opacity:.6;cursor:wait}.panel{border:1px solid var(--line);border-radius:var(--radius);padding:28px;background:var(--surface);box-shadow:var(--shadow)}.muted,.tag{color:var(--muted)}.tag{font-size:.8rem}.status{color:var(--muted);min-height:26px}.status[data-error="true"]{color:#b42318}p{overflow-wrap:anywhere}.site-footer{border-top:1px solid var(--line);padding:28px 0;color:var(--muted);font-size:.8rem}.site-footer .wrap{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px}.site-footer a{color:var(--muted)}
@supports ((backdrop-filter:blur(12px)) or (-webkit-backdrop-filter:blur(12px))){.nav-shell{background:var(--nav);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}}
@media(prefers-color-scheme:dark){:root{--bg:#111518;--text:#f0f5f5;--muted:#a7b4c0;--accent:#9cbbe2;--line:rgba(202,220,240,.17);--surface:rgba(30,37,44,.88);--solid:#1c232a;--nav:rgba(28,35,42,.9);--tint:#273747;--shadow:0 12px 36px rgba(0,0,0,.12)}body{background:radial-gradient(ellipse at 80% 0%,rgba(66,94,128,.17),transparent 45rem),var(--bg)}.status[data-error="true"]{color:#ffb4ab}}
@media(prefers-reduced-transparency:reduce),(prefers-contrast:more){:root{--surface:var(--solid)}body{background:var(--bg)}.panel,.nav-shell{background:var(--solid);-webkit-backdrop-filter:none;backdrop-filter:none;box-shadow:none}}
@media(prefers-contrast:more){:root{--line:currentColor;--muted:var(--text)}}
@media(forced-colors:active){.panel,.nav-shell,.button,button{border:1px solid CanvasText;box-shadow:none}.nav-shell{-webkit-backdrop-filter:none;backdrop-filter:none}.brand-symbol{background:Canvas;color:CanvasText}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
@media(max-width:700px){.wrap{width:calc(100% - 32px)}.site-header{padding-top:12px}.nav-shell{flex-wrap:wrap;padding:10px 14px;gap:4px 20px}.site-header nav{gap:0 16px}.site-header nav a{min-height:44px}.panel{padding:22px}}
`;

export const SITE_CSS = `
main{padding:88px 0 96px}.eyebrow{font-size:.76rem;font-weight:600;letter-spacing:.12em;color:var(--accent);margin:0 0 18px}h1{font-size:clamp(2.125rem,5.8vw,4rem);font-weight:550;line-height:1.2;letter-spacing:-.055em;max-width:18ch;margin:0 0 24px;text-wrap:balance}h2{font-size:clamp(1.6rem,3vw,2.25rem);font-weight:550;line-height:1.3;letter-spacing:-.04em;margin:0 0 20px}h3{font-size:1.12rem;font-weight:600;margin:0 0 12px}p{margin:0 0 20px}.lead{font-size:1.1rem;max-width:58ch;color:var(--muted)}.actions{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:28px 0}.hero{text-align:center}.hero h1,.hero .lead{margin-inline:auto}.hero .actions{justify-content:center}.hero h1{max-width:19ch}.hero>.tag{margin-bottom:36px}main>section+section{margin-top:96px}.section-intro{max-width:62ch;margin-bottom:32px}.section-intro p{color:var(--muted)}.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px}.grid p{color:var(--muted);margin-bottom:0}.feature-number{display:block;color:var(--accent);font-size:.8rem;margin-bottom:24px}.steps{padding-left:24px;max-width:70ch}.steps li{padding:8px 0 8px 8px}.workflow{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:24px;padding:0;list-style:none}.workflow li{border-top:1px solid var(--line);padding-top:20px}.workflow span{display:block;color:var(--accent);font-size:.8rem;margin-bottom:12px}.workflow p{font-size:.9rem;color:var(--muted);margin-bottom:0}.platforms{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px}.platforms h2{margin-top:20px}.platforms .actions{margin-bottom:18px}.platform-label{font-size:.8rem;color:var(--accent)}.narrow{max-width:800px}.account-title{font-size:clamp(2rem,5vw,3rem)}[data-profile]>section+section{margin-top:28px}dl{display:grid;grid-template-columns:110px minmax(0,1fr);gap:0 24px;margin:0}dt,dd{padding:14px 0;border-bottom:1px solid var(--line)}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}.devices{padding:0;list-style:none;margin:0}.devices li{padding:16px 0;border-bottom:1px solid var(--line)}.devices p{margin:4px 0 0;font-size:.9rem;color:var(--muted)}.closing{text-align:center}.closing .actions{justify-content:center}.closing p{color:var(--muted)}
.product-preview{margin:0;text-align:left}.preview-caption{font-size:.75rem;color:var(--muted);text-align:center;margin-top:16px}.workspace-preview{border:1px solid var(--line);border-radius:24px;overflow:hidden;background:var(--surface);box-shadow:var(--shadow)}.preview-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:14px 22px;border-bottom:1px solid var(--line);font-size:.8rem;color:var(--muted)}.preview-toolbar strong{color:var(--text);font-weight:550}.preview-layout{display:grid;grid-template-columns:190px minmax(0,1fr)}.preview-sidebar{padding:26px 20px;border-right:1px solid var(--line);font-size:.8rem}.preview-sidebar p{padding:9px 12px;margin-bottom:8px;border-radius:9px}.preview-sidebar .selected{background:var(--tint);color:var(--accent)}.preview-content{padding:30px}.preview-content h3{font-size:1.2rem}.preview-columns{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:24px}.preview-task{padding:18px;border:1px solid var(--line);border-radius:14px;background:var(--solid)}.preview-task p{font-size:.85rem;color:var(--muted);margin:12px 0 0}.preview-task strong{font-size:.9rem;font-weight:550}.badge{display:inline-block;font-size:.7rem;color:var(--accent);background:var(--tint);padding:3px 9px;border-radius:6px;margin-bottom:12px}.preview-task ol{padding-left:20px;margin-bottom:0;color:var(--muted);font-size:.85rem}.preview-task li{margin-top:10px}.cross-device{display:grid;grid-template-columns:1fr 1fr;gap:56px;align-items:center}.cross-device .product-preview{max-width:320px;margin-inline:auto;width:100%}.phone-preview{padding:22px;border:1px solid var(--line);border-radius:28px;background:var(--surface);box-shadow:var(--shadow)}.phone-preview>p{font-size:.85rem;color:var(--muted)}.phone-preview .preview-task+.preview-task{margin-top:12px}
[data-account-page]{max-width:736px;padding:34px 0 64px;font-size:15px;--accent:var(--text)}
[data-account-page] .account-symbols{position:absolute}
[data-account-page] dt,[data-account-page] button{gap:8px}
[data-account-page] .devices svg,.account-icon{flex:none}
[data-account-page] .account-title{font-size:26px;margin:0;letter-spacing:-.02em}
[data-account-page] h2{font-size:17px;letter-spacing:0;margin:0 0 12px}
[data-account-page] .panel{background:var(--solid);border-radius:16px;box-shadow:none;padding:0 20px}
[data-account-page] .status:empty,[data-account-page] [role=alert]:empty{display:none}
[data-account-page] .status{margin:16px 0}
.account-row{display:flex;align-items:center;justify-content:space-between;gap:14px}
[data-account-page] .account-hero{padding:22px;margin-top:14px}
.account-hero>div{flex:1;min-width:0;overflow-wrap:anywhere}
[data-account-page] [data-name]{font-size:23px;margin:0 0 4px}
[data-email],[data-count]{color:var(--muted);font-weight:400}
[data-verified]{font-size:13px;margin-left:5px;color:var(--muted)}
[data-verified][data-valid=true]{color:#14754e}
@media(prefers-color-scheme:dark){[data-verified][data-valid=true]{color:#73d4a8}}
.portrait{display:grid;place-content:center;overflow:hidden;width:72px;height:72px;flex:none;background:var(--tint);border-radius:50%;font-weight:600;font-size:24px}
.portrait img{width:72px;height:72px;object-fit:cover}
[data-account-page] dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:0}
[data-account-page] dt,[data-account-page] dd{display:flex;align-items:center;min-height:54px;padding:4px 0;color:var(--text);border-bottom:1px solid var(--line)}
[data-account-page] dd{justify-content:flex-end;color:var(--muted)}
[data-account-page] a{display:inline-flex;align-items:center;gap:4px;min-height:44px;color:inherit;text-decoration:none}
[data-account-page] a:hover{text-decoration:underline}
[data-account-page] dl button,[data-refresh],[data-manage]{border:0;background:none;color:inherit;padding:0}
[data-account-page] button{font-size:14px;border-radius:9px;padding:8px 13px}
[data-account-page] [data-scope],[data-account-page] [data-manage]{padding-inline:0}
[data-account-page] button:focus-visible,[data-account-page] a:focus-visible{background:var(--tint);color:var(--text);outline:none;text-decoration:underline}
[data-account-page] dl>*:nth-last-child(-n+2),[data-account-page] .devices li:last-child{border:0}
[data-account-page] .devices li{display:flex;gap:10px;align-items:center;min-height:61px;padding:8px 0}
.devices li strong{flex:1;min-width:0;overflow-wrap:anywhere;font-weight:500}
.devices li p{margin:0;white-space:nowrap;font-size:13px}
[data-account-page] .tag{margin:10px 0 24px}
[data-sign-out],[data-account-page] [role=alert]{color:#ba372b}
@media(prefers-color-scheme:dark){[data-sign-out],[data-account-page] [role=alert]{color:#ffaca1}}
[data-account-page] dialog{border:1px solid var(--line);color:var(--text);background:var(--solid);border-radius:18px;padding:24px;width:min(440px,94vw);font-size:14px}
[data-account-page] dialog::backdrop{background:rgba(0,0,0,.32)}
[data-account-page] dialog .account-row{justify-content:flex-start;flex-wrap:wrap;margin:18px 0}
[data-account-page] input[type=text]{display:block;font:inherit;padding:10px;width:100%;border-radius:9px;border:1px solid var(--line);margin:7px 0 12px}
[data-account-page] dialog .actions{justify-content:flex-end;margin:15px 0 0}
@media(max-width:540px){[data-account-page] .account-hero{padding:15px;gap:10px;flex-wrap:wrap}
.account-hero>div{flex-basis:calc(100% - 76px)}.portrait,.portrait img{width:58px;height:58px}
[data-account-page] .devices li{flex-wrap:wrap}.devices li strong{min-width:110px}
[data-account-page] dialog{padding:17px}[data-account-page] dialog .account-row{gap:7px}}
@media(max-width:700px){main{padding:52px 0 64px}main>section+section{margin-top:56px}.grid,.platforms,.cross-device{grid-template-columns:1fr}.workflow{grid-template-columns:repeat(2,minmax(0,1fr));gap:24px 20px}.preview-layout{grid-template-columns:1fr}.preview-sidebar{display:none}.preview-content{padding:20px}.preview-columns{grid-template-columns:1fr}.preview-toolbar{padding:12px 18px}.cross-device{gap:28px}dl{grid-template-columns:1fr;gap:0}dt{padding-bottom:0;border-bottom:0}dd{padding-top:4px}.hero h1{max-width:17ch}}
`;

export const BROWSER_HTTP_JS = `
globalThis.CorptieWeb = Object.freeze({
  async requestJson(path, options = {}) {
    const url = new URL(path, window.location.origin);
    if (!path.startsWith("/") || path.startsWith("//") || url.origin !== window.location.origin) throw new Error("请求地址无效。");
    const response = await fetch(url.href, {
      method: options.method || "GET", credentials: "same-origin", cache: "no-store", signal: options.signal,
      headers: options.body === undefined ? {} : { "content-type": "application/json" },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
    });
    let payload;
    try { payload = await response.json(); } catch { throw new Error("服务器响应无效，请稍后重试。"); }
    if (!response.ok) {
      const message = response.status >= 500 ? "服务暂不可用，请稍后重试。" : payload?.message;
      const error = new Error(typeof message === "string" ? message.slice(0, 400) : "请求未完成，请稍后重试。");
      error.code = payload?.code; error.status = response.status;
      throw error;
    }
    return payload;
  }
});
`;

export const ACCOUNT_JS = String.raw`
(() => {
  const root = document.querySelector("[data-account-page]");
  if (!root) return;
  const el = key => root.querySelector("[data-" + key + "]");
  const status = el("account-status"), directory = el("device-status"), editor = el("editor");
  const profile = el("profile"), list = el("devices"), file = el("file"), field = el("display-name");
  let controller, current, busy = false, saving = false, selecting = false;
  let selected, selection = 0, devices = [], managing = false;
  function message(node, text, failed = false) {
    node.textContent = text;
    node.dataset.error = String(failed);
  }
  function date(value) {
    const d = new Date(value);
    return value && Number.isFinite(d.getTime()) ? d.toLocaleDateString("zh-CN", { dateStyle: "long" }) : "";
  }
  function portrait(image, fallback, name, url) {
    if (url && image.src === url && !image.hidden) return;
    image.hidden = true;
    fallback.hidden = false;
    fallback.textContent = Array.from(name || "我")[0];
    image.removeAttribute("src");
    if (typeof url === "string" && url.startsWith("data:image/jpeg;base64,") && url.length <= 60023) {
      image.onerror = () => { image.hidden = true; fallback.hidden = false; };
      image.hidden = false;
      fallback.hidden = true;
      image.src = url;
    }
  }
  function clearEdit() {
    selection++;
    selecting = false;
    selected = undefined;
    field.value = file.value = "";
    el("preview").removeAttribute("src");
    el("placeholder").textContent = "";
    editor.close();
  }
  function clear() {
    current = undefined;
    devices = [];
    managing = false;
    profile.hidden = el("refresh").hidden = true;
    list.replaceChildren();
    el("avatar").removeAttribute("src");
    for (const key of ["name","email","verified","created","initial","count","placeholder"]) el(key).textContent = "";
    clearEdit();
    el("scope-dialog").close();
  }
  function expire(error) {
    if (error.status !== 401 && error.status !== 403) return false;
    clear();
    if (error.status === 401) window.location.replace("/auth/sign-in");
    else {
      message(status, "没有读取资料的权限。请重新登录并检查授权。", true);
      el("login").hidden = false;
    }
    return true;
  }
  function renderUser(user) {
    current = user;
    el("name").textContent = user.name || "我的账号";
    el("email").textContent = user.email || "";
    el("verified").textContent = !user.email || typeof user.email_verified !== "boolean" ? "" :
      (user.email_verified ? "✓ 已验证" : "尚未验证");
    el("verified").dataset.valid = String(user.email_verified === true);
    portrait(el("avatar"), el("initial"), user.name, user.picture);
    const created = date(user.created_at);
    el("created").textContent = created;
    el("created").hidden = el("date-label").hidden = !created;
    profile.hidden = el("refresh").hidden = false;
    el("login").hidden = true;
    el("edit").disabled = el("sign-out").disabled = false;
  }
  function renderDevices() {
    el("count").textContent = String(devices.length);
    el("manage").hidden = !devices.length;
    el("manage").textContent = managing ? "完成" : "管理设备 ›";
    el("manage").setAttribute("aria-label", managing ? "完成" : "管理设备");
    el("device-hint").hidden = !devices.length;
    el("device-hint").textContent = managing ? "撤销授权会中断该设备的 Cloud 远程连接，独立的局域网配对会保留。" :
      (devices.length > 3 ? "仅显示前 3 台。" : "") + "如果设备丢失，可在“管理设备”中撤销授权。";
    const names = new Set(), duplicates = new Set();
    for (const device of devices) {
      if (names.has(device.displayName)) duplicates.add(device.displayName);
      names.add(device.displayName);
    }
    const rows = devices.slice(0, managing ? devices.length : 3).map(device => {
      const row = document.createElement("li"), title = document.createElement("strong");
      title.textContent = device.displayName + (duplicates.has(device.displayName) ? " · " + device.id.slice(0,8) : "");
      const detail = document.createElement("p");
      detail.textContent = date(device.createdAt) ? date(device.createdAt) + "登记" : "已登记";
      const kind = device.kind === "mac" ? "mac" :
        device.formFactor === "tablet" || device.formFactor === "phone" ? device.formFactor : "mobile";
      row.append(el("icon-" + kind).content.cloneNode(true), title, detail);
      if (managing) {
        const remove = document.createElement("button");
        remove.textContent = "撤销授权";
        remove.addEventListener("click", () => revoke(device, title.textContent));
        row.append(remove);
      }
      return row;
    });
    list.replaceChildren(...rows);
    list.hidden = !devices.length;
    message(directory, devices.length ? "" : "还没有登记设备。");
  }
  async function loadDevices(signal) {
    el("device-hint").hidden = el("device-retry").hidden = el("manage").hidden = list.hidden = true;
    el("count").textContent = "";
    list.replaceChildren();
    message(directory, "正在加载设备…");
    try {
      const result = await CorptieWeb.requestJson("/v1/devices", { signal });
      if (signal.aborted) return;
      if (!Array.isArray(result?.devices)) throw new Error();
      if (result.devices.some(d => d.accountId !== current.sub)) {
        clear(); message(status, "账号已变化，请重新加载。", true); el("retry").hidden = false; return;
      }
      devices = result.devices.filter(d => !d.revokedAt);
      renderDevices();
    } catch (error) {
      if (signal.aborted || (error.status === 401 && expire(error))) return;
      message(directory, "暂时无法加载设备，请稍后重试。", true);
      el("device-retry").hidden = false;
    }
  }
  async function initialize() {
    if (busy || editor.open) return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    el("retry").hidden = el("login").hidden = true;
    el("refresh").disabled = el("edit").disabled = true;
    message(status, current ? "正在刷新…" : "正在加载账号资料…");
    root.setAttribute("aria-busy", "true");
    try {
      const user = await CorptieWeb.requestJson("/v1/account", { signal });
      if (signal.aborted) return;
      if (typeof user?.sub !== "string" || !user.sub.trim()) { clear(); throw new Error(); }
      if (current?.sub !== user.sub) clear();
      renderUser(user);
      message(status, "");
      await loadDevices(signal);
    } catch (error) {
      if (signal.aborted || expire(error)) return;
      clear();
      message(status, "暂时无法加载资料，请稍后重试。", true);
      el("retry").hidden = false;
    } finally {
      if (!signal.aborted) { root.removeAttribute("aria-busy"); el("refresh").disabled = false; }
    }
  }
  async function revoke(device, label) {
    if (busy || !current || !window.confirm("撤销“" + label + "”的授权？该设备的 Cloud 远程连接会中断。")) return;
    const signal = controller.signal;
    busy = true;
    try {
      const reply = await CorptieWeb.requestJson("/v1/devices/" + encodeURIComponent(device.id), { signal, method: "DELETE" });
      if (signal.aborted) return;
      if (reply?.device?.id !== device.id || !reply.device.revokedAt) throw new Error();
      devices = devices.filter(d => d.id !== device.id);
      renderDevices();
    } catch (error) {
      if (signal.aborted || (error.status === 401 && expire(error))) return;
      const verify = error.code === "RECENT_AUTHENTICATION_REQUIRED";
      el("login").hidden = !verify;
      message(directory, verify ? "请重新登录后再确认撤销。" : "未能确认撤销结果，请刷新设备核对。", true);
      el("device-retry").hidden = false;
    } finally { busy = false; }
  }
  function updateDraft() {
    if (!current) return;
    const canSave = !selecting && !saving;
    el("save").disabled = !canSave || (field.value.trim() === (current.name || "") && selected === undefined);
    el("choose").disabled = el("default").disabled = field.disabled = el("cancel").disabled = saving;
    portrait(el("preview"), el("placeholder"), field.value.trim(), selected === undefined ? current.picture : selected);
  }
  async function selectPhoto() {
    const f = file.files?.[0];
    if (!f || saving) return;
    const ticket = ++selection;
    file.value = "";
    selecting = true;
    updateDraft();
    let bitmap;
    try {
      if (f.size > 8 * 1024 * 1024 || !["image/png","image/webp","image/jpeg"].includes(f.type)) throw new Error();
      bitmap = await createImageBitmap(f);
      if (ticket !== selection) return;
      const square = document.createElement("canvas");
      square.width = square.height = 192;
      const side = Math.min(bitmap.width, bitmap.height);
      square.getContext("2d").drawImage(bitmap, (bitmap.width-side)/2, (bitmap.height-side)/2, side, side, 0, 0, 192, 192);
      const jpeg = square.toDataURL("image/jpeg", .82);
      if (jpeg.length > 60023) throw new Error();
      selected = jpeg;
      message(el("edit-error"), "");
    } catch {
      if (ticket === selection) message(el("edit-error"), "请选择 8 MB 以内的 JPG、PNG 或 WebP 图片。", true);
    } finally {
      bitmap?.close();
      if (ticket === selection) { selecting = false; updateDraft(); }
    }
  }
  async function save() {
    if (busy || selecting || !current) return;
    const name = field.value.trim(), subject = current.sub, signal = controller.signal;
    if (!name || Array.from(name).length > 100 || /[\p{Cc}\u2028\u2029]/u.test(name)) {
      message(el("edit-error"), "请填写 1 到 100 个字符的单行显示名。", true); return;
    }
    busy = saving = true;
    updateDraft();
    let submitted = false;
    try {
      const receipt = await CorptieWeb.requestJson("/v1/account", { signal, method: "POST", body: { subject, name, picture: selected } });
      if (signal.aborted) return;
      submitted = true;
      const updated = await CorptieWeb.requestJson("/v1/account", { signal });
      if (signal.aborted) return;
      if (updated.sub !== subject || receipt.sub !== subject) { clear(); throw new Error(); }
      if (updated.name !== name || receipt.name !== name || updated.picture !== receipt.picture ||
          (selected === undefined && updated.picture !== current.picture) ||
          (selected === null && updated.picture) || (selected && !updated.picture?.startsWith("data:image/jpeg;base64,"))) throw new Error();
      renderUser(updated);
      clearEdit();
      message(status, "资料已保存。");
    } catch (error) {
      if (signal.aborted || (error.status === 401 && expire(error))) return;
      if (!submitted && error.code === "RECENT_AUTHENTICATION_REQUIRED") {
        message(el("edit-error"), "请重新登录同一账号后再编辑。草稿不会保存。", true);
        el("verify").hidden = false;
      } else if (error.status === 403) {
        expire(error);
      } else if (!submitted && error.status >= 400 && error.status < 500) {
        message(el("edit-error"), "未能保存，请检查显示名和图片。", true);
      } else {
        clearEdit(); el("edit").disabled = true; el("retry").hidden = false;
        message(status, "未能确认保存结果，请刷新核对后再编辑。", true);
      }
    } finally {
      busy = saving = false;
      if (editor.open && !signal.aborted) updateDraft();
    }
  }
  async function signOut() {
    if (busy || !window.confirm("退出当前浏览器的登录？云端资料和已登记设备会保留。")) return;
    busy = true;
    controller?.abort();
    clear();
    try {
      const reply = await CorptieWeb.requestJson("/api/auth/sign-out", { method: "POST", body: {} });
      if (reply?.success !== true) throw new Error();
      window.location.replace("/");
    } catch {
      message(status, "无法确认退出结果，请重新加载账号。", true);
      el("retry").hidden = false;
    } finally { busy = false; }
  }
  el("scope").addEventListener("click", () => el("scope-dialog").showModal());
  el("edit").addEventListener("click", () => {
    if (!current || busy) return;
    field.value = current.name || "";
    message(el("edit-error"), "");
    el("verify").hidden = true;
    updateDraft(); editor.showModal(); field.focus();
  });
  el("choose").addEventListener("click", () => file.click());
  file.addEventListener("change", selectPhoto);
  field.addEventListener("input", updateDraft);
  el("default").addEventListener("click", () => {
    selection++; selecting = false; selected = current.picture ? null : undefined; updateDraft();
  });
  editor.addEventListener("cancel", event => { event.preventDefault(); if (!saving) clearEdit(); });
  el("cancel").addEventListener("click", clearEdit);
  el("save").addEventListener("click", save);
  el("manage").addEventListener("click", () => { managing = !managing; renderDevices(); });
  el("retry").addEventListener("click", initialize);
  el("refresh").addEventListener("click", initialize);
  el("device-retry").addEventListener("click", () => { if (current && !busy) void loadDevices(controller.signal); });
  el("sign-out").addEventListener("click", signOut);
  window.addEventListener("pagehide", () => { controller?.abort(); clear(); });
  window.addEventListener("pageshow", event => { if (event.persisted) void initialize(); });
  void initialize();
})();
`;
