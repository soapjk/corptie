import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { ACCOUNT_JS, BROWSER_HTTP_JS } from "../src/websiteAssets.js";
import { authPageResponse } from "../src/authPages.js";

// Tests browser control logic with plain objects, not a browser, renderer or
// accessibility automation session. No real account or screen is accessed.
class Element {
  textContent = "";
  value = "";
  open = false;
  close() { this.open = false; }
  showModal() { this.open = true; }
  focus() {}
  get content() { return this; }
  cloneNode() { return new Element(); }
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  children: Element[] = [];
  listeners = new Map<string, (...args: any[]) => unknown>();
  attributes = new Map<string, string>();
  elements = new Map<string, Element>();
  querySelector(selector: string) { return this.elements.get(selector); }
  querySelectorAll(_selector: string) { return [new Element()]; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(name: string, action: (...args: any[]) => unknown) { this.listeners.set(name, action); }
  replaceChildren(...children: Element[]) { this.children = children; }
  append(...children: Element[]) { this.children.push(...children); }
  reset() {}
}

const session = (name = "Example") => ({ sub: "account:test", name, email: "example@example.test", email_verified: true, created_at: "2026-10-01T00:00:00Z" });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function harness(fetcher: (path: string, options: RequestInit) => Promise<Response>) {
  const root = new Element();
  for (const name of ["account-status", "device-status", "profile", "retry", "device-retry", "sign-out", "devices", "name", "email", "verified", "created", "editor", "login", "file", "edit", "display-name", "scope", "scope-dialog",
    "device-hint", "icon-mac", "icon-mobile", "icon-tablet", "icon-phone", "avatar", "initial", "preview", "placeholder", "manage", "count", "save", "edit-error", "choose", "default", "cancel", "refresh", "date-label"]) root.elements.set(`[data-${name}]`, new Element());
  root.elements.get("[data-profile]")!.hidden = true;
  const events = new Map<string, (...args: any[]) => unknown>();
  const navigations: string[] = [];
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const context = {
    URL, AbortController, Error, console,
    window: { confirm: () => true, location: { origin: "https://cloud.example.test", replace: (path: string) => navigations.push(path), assign: (path: string) => navigations.push(path) }, addEventListener: (name: string, callback: (...args: any[]) => unknown) => events.set(name, callback) },
    document: { querySelector: () => root, createElement: () => new Element() },
    fetch: async (url: string, options: RequestInit) => { const path = new URL(url).pathname; calls.push({ path, options }); return fetcher(path, options); }
  };
  runInNewContext(BROWSER_HTTP_JS + ACCOUNT_JS, context);
  return { root, events, calls, navigations, window: context.window };
}

test("account loads only the current Cookie session, displays escaped text and fetches devices once", async () => {
  const h = harness(async path => Response.json(path.endsWith("/v1/account") ? session("<script>example</script>") : { devices: [{ id: "device:1", accountId: "account:test", displayName: "<img>", kind: "mac", updatedAt: "2026-10-01", revokedAt: null }] }));
  await settle();
  assert.deepEqual(h.calls.map(c => c.path), ["/v1/account", "/v1/devices"]);
  assert.ok(h.calls.every(c => c.options.credentials === "same-origin" && c.options.cache === "no-store"));
  assert.equal(h.root.elements.get("[data-name]")!.textContent, "<script>example</script>");
  assert.equal(h.root.elements.get("[data-profile]")!.hidden, false);
  assert.equal(h.root.elements.get("[data-devices]")!.children[0]!.children[1]!.textContent, "<img>");
  assert.equal(h.root.attributes.has("aria-busy"), false);
});

test("account overview counts all active devices but previews only three", async () => {
  const devices = ["mac","tablet","phone","mobile","revoked"].map((kind, i) => ({
    id: String(i), accountId: "account:test", displayName: "Shared",
    kind: kind === "mac" ? kind : "mobile", formFactor: kind, revokedAt: i === 4 ? "2026-10-01" : null
  }));
  const h = harness(async path => Response.json(path === "/v1/account" ? session() : { devices }));
  await settle();
  const el = (key: string) => h.root.elements.get("[data-" + key + "]")!;
  assert.equal(el("count").textContent, "4");
  assert.equal(el("devices").children.length, 3);
  assert.match(el("device-hint").textContent, /前 3 台/);
  assert.equal(el("devices").children[0]!.children[1]!.textContent, "Shared · 0");
  el("manage").listeners.get("click")!();
  assert.equal(el("devices").children.length, 4);
  assert.doesNotMatch(el("device-hint").textContent, /前 3 台/);
});

test("cancel does nothing and confirming a duplicate name removes only the selected ID once", async () => {
  const devices = ["11111111", "22222222", "33333333"].map(prefix => ({
    id: prefix + "-0000-4000-8000-000000000000", accountId: "account:test", displayName: "Studio", kind: "mac"
  }));
  const h = harness(async (path, options) => {
    if (options.method === "DELETE") return Response.json({ device: { ...devices[1], revokedAt: "today" } });
    return Response.json(path === "/v1/account" ? session() : { devices });
  });
  await settle();
  const el = (key: string) => h.root.elements.get("[data-" + key + "]")!;
  el("manage").listeners.get("click")!();
  const click = el("devices").children[1]!.children.at(-1)!.listeners.get("click")!;
  h.window.confirm = () => false;
  await click();
  assert.equal(h.calls.length, 2);
  h.window.confirm = () => true;
  await click();
  assert.deepEqual(h.calls.filter(c => c.options.method === "DELETE").map(c => c.path), ["/v1/devices/" + devices[1]!.id]);
  assert.deepEqual(el("devices").children.map(row => row.children[1]!.textContent), ["Studio · 11111111", "Studio · 33333333"]);
  assert.deepEqual(h.navigations, []);
});

test("denied profile write preserves the draft and does not open login", async () => {
  const h = harness(async (path, options) => {
    if (options.method === "POST") return Response.json({ code: "AUTHORIZATION_DENIED" }, { status: 403 });
    return Response.json(path === "/v1/account" ? session() : { devices: [] });
  });
  await settle();
  const el = (key: string) => h.root.elements.get("[data-" + key + "]")!;
  el("edit").listeners.get("click")!();
  el("display-name").value = "New";
  el("display-name").listeners.get("input")!();
  await el("save").listeners.get("click")!();
  assert.ok(el("editor").open && el("login").hidden);
  assert.equal(el("display-name").value, "New");
  assert.match(el("edit-error").textContent, /无权/);
  assert.deepEqual(h.navigations, []);
});

test("anonymous account redirects without requesting any device data", async () => {
  const h = harness(async () => Response.json({code:"AUTHENTICATION_REQUIRED"}, {status:401})); await settle();
  assert.deepEqual(h.navigations, ["/auth/sign-in"]);
  assert.equal(h.calls.length, 1); assert.equal(h.root.elements.get("[data-profile]")!.hidden, true);
});

test("account errors support retry and device failures do not hide an authenticated profile", async () => {
  let attempts = 0;
  const h = harness(async path => {
    if (path.endsWith("/v1/account")) return ++attempts === 1 ? Response.json({ message: "private SQL error" }, { status: 503 }) : Response.json(session());
    return Response.json({ message: "private device error" }, { status: 503 });
  }); await settle();
  assert.equal(h.root.elements.get("[data-retry]")!.hidden, false);
  assert.doesNotMatch(h.root.elements.get("[data-account-status]")!.textContent, /private/);
  h.root.elements.get("[data-retry]")!.listeners.get("click")!(); await settle();
  assert.equal(h.root.elements.get("[data-profile]")!.hidden, false);
  assert.equal(h.root.elements.get("[data-device-retry]")!.hidden, false);
});

test("leaving the page aborts loading and ignores a late session response", async () => {
  let deliver!: (value: Response) => void;
  const h = harness(() => new Promise(resolve => { deliver = resolve; }));
  h.events.get("pagehide")!(); deliver(Response.json(session())); await settle();
  assert.equal(h.calls[0]!.options.signal!.aborted, true);
  assert.equal(h.root.elements.get("[data-profile]")!.hidden, true);
  assert.equal(h.calls.length, 1);
});

test("sign out uses the existing browser endpoint and never invokes device revocation", async () => {
  const h = harness(async path => Response.json(path.endsWith("/v1/account") ? session() : path === "/v1/devices" ? { devices: [] } : { success: true })); await settle();
  h.root.elements.get("[data-sign-out]")!.listeners.get("click")!(); await settle();
  assert.deepEqual(h.navigations, ["/"]);
  assert.equal(h.calls.at(-1)!.path, "/api/auth/sign-out");
  assert.equal(h.calls.at(-1)!.options.method, "POST");
  assert.ok(h.calls.every(c => c.options.method !== "DELETE"));
});

test("account editor sends only editable fields and waits for verified read-back", async () => {
  let saved = false;
  const h = harness(async (path, options) => {
    if (path === "/v1/devices") return Response.json({devices: []});
    if (options.method === "POST") {
      assert.deepEqual(JSON.parse(String(options.body)), { subject: "account:test", name: "Grace" });
      saved = true;
      return Response.json(session("Grace"));
    }
    return Response.json(session(saved ? "Grace" : "Ada"));
  });
  await settle();
  const el = (k: string) => h.root.elements.get("[data-" + k + "]")!;
  el("edit").listeners.get("click")!();
  el("display-name").value = "  Grace ";
  el("display-name").listeners.get("input")!();
  await el("save").listeners.get("click")!();
  assert.equal(el("name").textContent,"Grace");
  assert.equal(el("editor").open, false);
  assert.equal(h.calls.length,4);
  assert.equal(h.calls.at(-1)?.options.method,"GET");
  el("scope").listeners.get("click")!();
  assert.equal(el("scope-dialog").open, true);
  h.events.get("pagehide")!();
  assert.equal(el("name").textContent, "");
  assert.equal(el("scope-dialog").open, false);
});

test("account switching during a directory read hides both sets of data", async () => {
  const h = harness(async path => Response.json(path === "/v1/account" ? session() :
    {devices:[{accountId:"different", displayName:"private"}]}));
  await settle();
  assert.equal(h.root.elements.get("[data-profile]")!.hidden,true);
  assert.equal(h.root.elements.get("[data-devices]")!.children.length,0);
});

test("website login ignores external destinations while native login preserves signed OAuth context", async () => {
  const script = await (await authPageResponse(new Request("https://cloud.example.test/auth/assets/auth.js"), { verifyOAuthPageQuery: async () => false }))!.text();
  for (const oauth of [false, true]) {
    const root = new Element(); root.dataset = { page: "sign-in", ...(oauth ? { oauthQuery: "client_id=native&sig=valid" } : {}) };
    const form = new Element(), status = new Element(); const navigations: string[] = []; let body: any;
    const context = {
      Error,
      document: { querySelector: (selector: string) => selector === "form" ? form : selector === "[data-status]" ? status : root },
      CorptieWeb: { requestJson: async (_path: string, options: any) => { body = options.body; return { redirect_uri: oauth ? "corptie://oauth/callback?code=test" : "https://evil.example.test" }; } },
      window: { location: { origin: "https://cloud.example.test", assign: (url: string) => navigations.push(url), replace: (url: string) => navigations.push(url) } },
      FormData: class { get(key: string) { return key === "email" ? "test@example.test" : "password"; } }
    };
    runInNewContext(script, context);
    await form.listeners.get("submit")!({ preventDefault() {}, submitter: {} });
    assert.equal(navigations[0], oauth ? "corptie://oauth/callback?code=test" : "/account");
    assert.equal(body.oauth_query, oauth ? "client_id=native&sig=valid" : undefined);
    assert.equal(body.callbackURL, oauth ? undefined : "https://cloud.example.test/account");
    assert.equal(form.attributes.has("aria-busy"), false);
  }
});
