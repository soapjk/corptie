import AppKit
import CorptieClientCore

extension ConversationProcessState {
        var color: NSColor {
            switch self {
            case .sending, .waiting, .confirmingDelivery: .secondaryLabelColor
            case .running, .completed: .secondaryLabelColor
            case .failed: .systemRed
            case .cancelled: .secondaryLabelColor
            }
        }
}

