import CorptieClientCore
import SwiftUI
import Observation
import CorptieConversation

@MainActor @Observable
final class FoundationModelDraft {
    var value = FoundationModelConfiguration() { didSet { clearStaleStatus() } }
    var apiKey = "" { didSet { if !apiKey.isEmpty { clearKey = false }; clearStaleStatus() } }
    var clearKey = false { didSet { if clearKey { apiKey = "" }; clearStaleStatus() } }
    var models: [CodexModel] = []
    var status = ""
    var failed = false
    var busy = false
    var loaded = false
    var readOnly = false
    var showValidation = false
    private(set) var savedValue = FoundationModelConfiguration()
    private var modelGeneration = 0
    private let api: ClientFoundationModelAPI
    private let catalog: ClientProviderCatalogAPI

    convenience init() {
        self.init(baseURL: CorptieAppEnvironment.backendBaseURL, catalog: BackendClient.shared.modelCatalog.api)
    }

    init(baseURL: URL, session: URLSession = .shared, catalog: ClientProviderCatalogAPI? = nil) {
        api = ClientFoundationModelAPI(baseURL: baseURL, session: session)
        self.catalog = catalog ?? ClientProviderCatalogAPI(baseURL: baseURL, urlSession: session)
    }

    var isDirty: Bool { loaded && (value != savedValue || !apiKey.isEmpty || clearKey) }
    var validationError: String? {
        if value.mode == "provider" && value.providerId.isEmpty { return L10n("Choose a Provider.") }
        guard value.mode == "api" else { return nil }
        guard let url = URLComponents(string: value.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)) else {
            return L10n("Use HTTPS without credentials or query parameters. HTTP is allowed only for localhost.")
        }
        return value.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? L10n("API model is required.") : nil
    }

    private func clearStaleStatus() {
        if loaded && !busy { status = ""; failed = false }
    }

    func discard() {
        value = savedValue
        apiKey = ""
        clearKey = false
        status = ""
        showValidation = false
    }

    func load() async {
        guard !loaded, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            value = try await api.configuration()
            savedValue = value
            loaded = true
        } catch { status = "读取模型设置失败"; failed = true }
    }

    func loadModels() async {
        modelGeneration += 1
        let generation = modelGeneration
        guard value.mode == "provider", !value.providerId.isEmpty else { models = []; return }
        let provider = value.providerId
        do {
            let result = try await catalog.models(for: provider, forceRefresh: false)
            guard !Task.isCancelled, modelGeneration == generation, value.providerId == provider else { return }
            models = result.models
        } catch {
            guard !Task.isCancelled, modelGeneration == generation else { return }
            models = []; status = "模型列表暂不可用，已保存的选择保持不变"; failed = true
        }
    }

    func save() async {
        showValidation = true
        guard loaded, isDirty, !busy, !readOnly, validationError == nil else { return }
        busy = true
        failed = false
        defer { busy = false }
        do {
            value = try await api.save(value, apiKey: clearKey ? "" : (apiKey.isEmpty ? nil : apiKey))
            savedValue = value
            apiKey = ""; clearKey = false; status = "已保存，仅对后台文本能力生效"
        } catch ClientConnectionError.httpStatus(let statusCode) {
            failed = true
            readOnly = statusCode == 403
            status = readOnly ? "只浏览预览模式不能保存设置" : "保存失败，请检查配置"
        } catch { status = "保存失败"; failed = true }
    }
}

struct FoundationModelSettingsView: View {
    @ObservedObject var modelCatalog: ProviderCatalogStore
    @Bindable var draft: FoundationModelDraft

    private var source: some View {
        CorptiePicker(L10n("模型来源"), selection: $draft.value.mode) {
            Text(L10n("默认 Provider")).tag("default")
            Text(L10n("指定 Provider")).tag("provider")
            Text(L10n("第三方 API")).tag("api")
        }
        .disabled(draft.readOnly)
    }

    private var providerFields: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 246), spacing: 16, alignment: .leading)], spacing: 10) {
            CorptiePicker("Provider", selection: Binding(get: { draft.value.providerId }, set: {
                draft.value.providerId = $0; draft.value.model = ""; draft.value.reasoning = ""; draft.models = []
            })) {
                Text(L10n("请选择")).tag("")
                ForEach(modelCatalog.agentProviders.filter { $0.supports("background.prompt") }) {
                    Text($0.displayName).tag($0.id)
                }
            }
            CorptiePicker(L10n("模型"), selection: Binding(get: { draft.value.model }, set: {
                draft.value.model = $0; draft.value.reasoning = ""
            })) {
                Text(L10n("Provider 默认模型")).tag("")
                ForEach(draft.models) { Text($0.name).tag($0.id) }
                if !draft.value.model.isEmpty && !draft.models.contains(where: { $0.id == draft.value.model }) {
                    Text(draft.value.model).tag(draft.value.model)
                }
            }
            CorptiePicker(L10n("推理强度"), selection: $draft.value.reasoning) {
                Text(L10n("模型默认")).tag("")
                ForEach(draft.models.first(where: { $0.id == draft.value.model })?.reasoningLevels ?? [], id: \.self) {
                    Text(L10n(ComposerModelLabel.reasoningTitle($0))).tag($0)
                }
                if !draft.value.reasoning.isEmpty && !(draft.models.first(where: { $0.id == draft.value.model })?.reasoningLevels ?? []).contains(draft.value.reasoning) {
                    Text(draft.value.reasoning).tag(draft.value.reasoning)
                }
            }
        }
    }

    private var apiFields: some View {
        VStack(alignment: .leading, spacing: 10) {
            LabeledContent {
                TextField(L10n("OpenAI-compatible Base URL（例如 https://example.com/v1）"), text: $draft.value.baseURL)
                    .accessibilityLabel(L10n("API Base URL"))
                    .accessibilityIdentifier("settings.foundation.baseURL")
            } label: { Text(L10n("API Base URL")) }
            LabeledContent {
                TextField(L10n("模型 ID"), text: $draft.value.model)
            } label: { Text(L10n("模型 ID")) }
            LabeledContent {
                SecureField(draft.value.hasApiKey ? L10n("API Key 已保存，留空保持不变") : L10n("API Key（本地接口可留空）"), text: $draft.apiKey)
            } label: { Text(verbatim: "API Key") }
            Toggle(L10n("清除已保存的 API Key"), isOn: $draft.clearKey)
            if draft.value.baseURL != draft.savedValue.baseURL && draft.value.hasApiKey {
                Text(L10n("Changing the API address clears the saved key unless you enter a replacement."))
                    .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
            }
            LabeledContent {
                TextField(L10n("推理强度（可选，例如 low / medium / high）"), text: $draft.value.reasoning)
            } label: { Text(L10n("推理强度")) }
        }
        .frame(maxWidth: 540, alignment: .leading)
    }

    var body: some View {
        ProviderSettingsRow(L10n("底层能力模型")) {
            VStack(alignment: .leading, spacing: 10) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 24) { source.frame(width: 244); HStack { modelActions } }
                    VStack(alignment: .leading, spacing: 8) {
                        source
                        ViewThatFits(in: .horizontal) {
                            HStack { modelActions }
                            VStack(alignment: .leading, spacing: 8) { modelActions }
                        }
                    }
                }
                Text(L10n("用于 Task 摘要、帮我写及提交说明等后台文本能力，不改变普通会话模型或任务修改权限。")
                     + " " + L10n("Saved separately; not included in Save Settings."))
                    .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                if draft.value.mode == "provider" {
                    providerFields.disabled(draft.readOnly)
                    Text(L10n("摘要仍要求 Provider 支持安全的无工具后台执行；不支持时会明确失败，不自动换 Provider。"))
                        .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                } else if draft.value.mode == "api" {
                    apiFields.disabled(draft.readOnly)
                    Text(L10n("兼容 Chat Completions；摘要要求支持 JSON Schema。保存后后台能力按此配置运行，相关任务文本会发送到此地址，不额外发起测试请求。密钥仅保存在本机受限配置文件中，不回显；第三方的数据留存由该服务决定。"))
                        .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                }
                if draft.readOnly {
                    Label(L10n("Read-only preview. Shared settings cannot be saved."), systemImage: "lock")
                        .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                }
                if draft.isDirty, let error = draft.validationError {
                    Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                        .font(WorkbenchTypography.font(for: .help))
                        .accessibilityIdentifier("settings.foundation.error")
                }
                if !draft.status.isEmpty {
                    Label(draft.status, systemImage: draft.failed ? "exclamationmark.circle" : "checkmark.circle")
                        .font(WorkbenchTypography.font(for: .help))
                        .foregroundStyle(draft.failed ? Color.red : Color.secondary)
                }
            }
        }
        .corptieTextField()
        .disabled(draft.busy)
        .task { await draft.load() }
        .task(id: draft.value.mode + ":" + draft.value.providerId) { await draft.loadModels() }
    }

    @ViewBuilder private var modelActions: some View {
        Button(L10n("Save Background Model")) { Task { await draft.save() } }.buttonStyle(.corptieAction)
            .disabled(draft.busy || !draft.loaded || !draft.isDirty || draft.readOnly || draft.validationError != nil)
            .accessibilityIdentifier("settings.foundation.save")
        if draft.isDirty {
            Button(L10n("Discard Model Changes")) { draft.discard() }.buttonStyle(.corptieAction)
        }
        if !draft.loaded && !draft.busy {
            Button(L10n("Retry")) { Task { await draft.load() } }.buttonStyle(.corptieAction)
        }
        if draft.busy { ProgressView().controlSize(.small) }
    }
}
