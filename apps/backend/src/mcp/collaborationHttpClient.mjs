import { logError } from "../utils/errorDiagnostics.mjs";
export class CollaborationHttpClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl ?? defaultBackendUrl()).replace(/\/$/, "");
    this.roleId = options.roleId ?? null;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.startupTicket = options.startupTicket;
    this.sessionScope = options.sessionScope ?? {};
  }

  get(path, search = {}, { signal } = {}) {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(search)) {
      if (value == null || value === "") continue;
      for (const entry of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(entry));
    }
    return this.#request(url, { method: "GET", ...(signal ? { signal } : {}) });
  }

  post(path, body = {}) {
    return this.#request(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  patch(path, body = {}) {
    return this.#request(new URL(path, this.baseUrl), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  subscribeCatalogChanges(onChange) {
    const controller = new AbortController();
    let stopped = false;
    const run = async () => {
      while (!stopped) {
        try {
          const response = await this.fetch(new URL("/events", this.baseUrl), { signal: controller.signal });
          if (!response.ok || !response.body) throw new Error(`Event stream returned HTTP ${response.status}.`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!stopped) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
              const frame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              const type = frame.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
              const data = frame.split("\n").filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim()).join("\n");
              if (!data || !["AgentChanged", "SkillChanged"].includes(type)) continue;
              const event = JSON.parse(data);
              const changedAgentId = event?.payload?.entity?.agentId ?? event?.entity?.agentId ?? null;
              if (type === "SkillChanged" || (this.roleId && changedAgentId === this.roleId)) onChange();
            }
          }
        } catch (error) {
          if (stopped || error?.name === "AbortError") break;
          logError("collaboration-http.events", error);
        }
        if (!stopped) await delay(500);
      }
    };
    run().catch((error) => {
      if (!stopped && error?.name !== "AbortError") logError("collaboration-http.events-terminal", error);
    });
    return () => {
      stopped = true;
      controller.abort();
    };
  }

  async #request(url, init) {
    if (this.startupTicket && url.pathname !== "/internal/session/tool/startup") {
      const ticket = this.startupTicket;
      this.pendingExchange ??= this.#request(new URL("/internal/session/tool/startup", this.baseUrl), {
        method: "GET", headers: { "x-corptie-startup-ticket": ticket }
      }).finally(() => { this.pendingExchange = null; });
      const setup = await this.pendingExchange;
      if (setup.route) {
        this.sessionScope = setup.route;
        if (this.startupTicket === ticket && this.listedStartupTools && setup.observeBootstrap !== false) {
          this.bootstrapObservation = ticket;
        }
        this.startupTicket = null;
      } else if (init.method === "GET" && url.pathname.startsWith("/internal/session/tool/catalog")) {
        if (url.pathname === "/internal/session/tool/catalog") this.listedStartupTools = true;
        return setup;
      } else {
        throw Object.assign(new Error("Session binding is still being prepared."), { code: "SESSION_BINDING_PENDING" });
      }
    }
    const observation = init.method === "POST" && url.pathname === "/internal/session/tool"
      ? this.bootstrapObservation : null;
    if (observation) this.bootstrapObservation = null;
    let response;
    try {
      response = await this.fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          ...(observation ? { "x-corptie-bootstrap-call": observation } : {}),
          ...(this.roleId ? { "x-corptie-role-id": this.roleId } : {}),
          ...(this.sessionScope.sessionId ? { "x-corptie-session-id": this.sessionScope.sessionId } : {}),
          ...(this.sessionScope.providerBindingId ? { "x-corptie-provider-binding-id": this.sessionScope.providerBindingId } : {}),
          ...(this.sessionScope.projectId ? { "x-corptie-project-id": this.sessionScope.projectId } : {}),
          ...(this.sessionScope.taskId ? { "x-corptie-task-id": this.sessionScope.taskId } : {})
        }
      });
    } catch (error) {
      logError("collaboration-http.request", error, { ...this.sessionScope, bindingId: this.sessionScope.providerBindingId, method: init.method, stage: "fetch" });
      const wrapped = new Error(`Corptie backend is unavailable at ${this.baseUrl}: ${error.message}`);
      wrapped.code = "BACKEND_UNAVAILABLE";
      throw wrapped;
    }
    const text = await response.text();
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { error: text || `HTTP ${response.status}` };
    }
    if (!response.ok) {
      const error = new Error(payload.error || `Corptie backend returned HTTP ${response.status}.`);
      error.code = payload.code || "BACKEND_ERROR";
      error.status = response.status;
      if (payload.details && typeof payload.details === "object") error.details = payload.details;
      throw error;
    }
    // A successful bound list supersedes any cached startup definitions.
    if (init.method === "GET" && url.pathname === "/internal/session/tool/catalog") this.bootstrapObservation = null;
    return payload;
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}

function defaultBackendUrl() {
  const environment = String(process.env.CORPTIE_ENV ?? "production").trim().toLowerCase();
  const port = process.env.CORPTIE_BACKEND_PORT ?? (environment === "development" ? "47322" : "47321");
  return process.env.CORPTIE_BACKEND_URL ?? `http://127.0.0.1:${port}`;
}
