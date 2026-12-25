import SwiftUI
import CorptieClientCore

struct FoundationModelSettingsView: View {
    @Environment(\.conversationStrings) private var strings
    @Bindable var state: ProviderCommonSettings
    @State private var models: [TaskCreationSettings.Model] = []
    @State private var modelError = false

    private var source: some View {
        CorptiePicker(strings("模型来源"), selection: Binding(get: { state.model.mode }, set: { mode in
            guard mode != state.model.mode else { return }
            state.model.mode = mode
            state.model.model = ""
            state.model.reasoning = ""
            state.apiKey = ""
            state.clearKey = false
        })) {
            Text(strings("默认 Provider")).tag("default")
            Text(strings("指定 Provider")).tag("provider")
            Text(strings("第三方 API")).tag("api").disabled(!state.canEditAPI)
        }
    }

    private var providerFields: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 246), spacing: 16, alignment: .leading)], spacing: 10) {
            CorptiePicker("Provider", selection: Binding(get: { state.model.providerId }, set: {
                state.model.providerId = $0; state.model.model = ""; state.model.reasoning = ""; models = []
            })) {
                Text(strings("请选择")).tag("")
                ForEach((state.catalog?.providers ?? []).filter(\.supportsBackground)) {
                    Text($0.name).tag($0.id)
                }
            }
            CorptiePicker(strings("模型"), selection: Binding(get: { state.model.model }, set: {
                state.model.model = $0; state.model.reasoning = ""
            })) {
                Text(strings("Provider 默认模型")).tag("")
                ForEach(models) { Text($0.name).tag($0.id) }
                if !state.model.model.isEmpty && !models.contains(where: { $0.id == state.model.model }) {
                    Text(state.model.model).tag(state.model.model)
                }
            }
            CorptiePicker(strings("推理强度"), selection: $state.model.reasoning) {
                Text(strings("模型默认")).tag("")
                ForEach(models.first(where: { $0.id == state.model.model })?.reasoningLevels ?? [], id: \.self) {
                    Text(strings(ComposerModelLabel.reasoningTitle($0))).tag($0)
                }
                if !state.model.reasoning.isEmpty && !(models.first(where: { $0.id == state.model.model })?.reasoningLevels ?? []).contains(state.model.reasoning) {
                    Text(state.model.reasoning).tag(state.model.reasoning)
                }
            }
        }
    }

    private var apiFields: some View {
        VStack(alignment: .leading, spacing: 10) {
            LabeledContent {
                TextField(strings("OpenAI-compatible Base URL（例如 https://example.com/v1）"), text: $state.model.baseURL)
                    .accessibilityLabel(strings("API Base URL"))
                    .accessibilityIdentifier("settings.foundation.baseURL")
            } label: { Text(strings("API Base URL")) }
            LabeledContent {
                TextField(strings("模型 ID"), text: $state.model.model)
            } label: { Text(strings("模型 ID")) }
            LabeledContent {
                SecureField(state.model.hasApiKey ? strings("API Key 已保存，留空保持不变") : strings("API Key（本地接口可留空）"), text: $state.apiKey)
            } label: { Text(verbatim: "API Key") }
            Toggle(strings("清除已保存的 API Key"), isOn: $state.clearKey)
            if state.model.baseURL != state.savedAddress && state.model.hasApiKey {
                Text(strings("更换 API 地址会清除原有密钥。需要密钥时请重新输入。"))
                    .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
            }
            LabeledContent {
                TextField(strings("推理强度（可选，例如 low / medium / high）"), text: $state.model.reasoning)
            } label: { Text(strings("推理强度")) }
        }
        .frame(maxWidth: 540, alignment: .leading)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            source
            Text("用于会话标题、任务摘要、帮我写及提交说明等后台文本能力。", bundle: .module)
                .font(.caption).foregroundStyle(.secondary)
            if state.model.mode == "provider" {
                providerFields
                if modelError {
                    Text("模型列表暂不可用，已保留当前选择。", bundle: .module).font(.caption)
                }
            } else if state.model.mode == "api" {
                apiFields.disabled(!state.canEditAPI)
                Text("相关任务文本会发送至此地址。密钥保存在所选设备上，读取配置时不会回显。保存不会发起测试请求。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let error = state.validationError {
                Label(error, systemImage: "exclamationmark.circle").font(.caption)
                    .accessibilityIdentifier("settings.foundation.error")
            }
        }
        .corptieTextField()
        .task(id: state.model.mode + ":" + state.model.providerId) {
            models = []
            modelError = false
            let provider = state.model.providerId
            guard state.model.mode == "provider", !provider.isEmpty else { return }
            do {
                let result = try await state.models(provider)
                guard !Task.isCancelled, state.model.providerId == provider else { return }
                models = result.models
            } catch { if !Task.isCancelled { modelError = true } }
        }
    }
}
