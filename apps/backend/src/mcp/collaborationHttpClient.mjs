import { logError } from "../utils/errorDiagnostics.mjs";
export class CollaborationHttpClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl ?? defaultBackendUrl()).replace(/\/$/, "");
    this.roleId = options.roleId ?? null;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.bindingProof = options.bindingProof;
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

  async #request(url, init) {
    let response;
    try {
      response = await this.fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          ...(this.bindingProof ? { "x-corptie-mcp-binding-proof": this.bindingProof } : {}),
          ...(this.roleId ? { "x-corptie-role-id": this.roleId } : {}),
          ...(this.sessionScope.sessionId ? { "x-corptie-session-id": this.sessionScope.sessionId } : {}),
          ...(this.sessionScope.providerBindingId ? { "x-corptie-provider-binding-id": this.sessionScope.providerBindingId } : {}),
          ...(this.sessionScope.projectId ? { "x-corptie-project-id": this.sessionScope.projectId } : {}),
          ...(this.sessionScope.workerSessionId ? { "x-corptie-worker-session-id": this.sessionScope.workerSessionId } : {})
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
    return payload;
  }
}

function defaultBackendUrl() {
  const environment = String(process.env.CORPTIE_ENV ?? "production").trim().toLowerCase();
  const port = process.env.CORPTIE_BACKEND_PORT ?? (environment === "development" ? "47322" : "47321");
  return process.env.CORPTIE_BACKEND_URL ?? `http://127.0.0.1:${port}`;
}
