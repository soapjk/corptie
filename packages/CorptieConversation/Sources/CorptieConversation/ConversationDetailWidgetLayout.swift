import SwiftUI

public enum ConversationDetailWidgetMetrics {
    public static let referenceUnit: CGFloat = 144
    public static let spacing: CGFloat = 12
    public static let railWidth: CGFloat = referenceUnit * 2 + spacing + 24
}

enum DetailCardViewport {
    case content, provider, pagedCollection
}

private struct DetailCardViewportKey: EnvironmentKey {
    static let defaultValue: DetailCardViewport? = nil
}

extension EnvironmentValues {
    var detailCardViewport: DetailCardViewport? {
        get { self[DetailCardViewportKey.self] }
        set { self[DetailCardViewportKey.self] = newValue }
    }
}
