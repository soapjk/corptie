import AppKit
import CorptieClientCore

extension ConversationProcessState {
        var color: NSColor {
            switch self {
            case .sending, .waiting, .confirmingDelivery: .secondaryLabelColor
            case .running: .controlAccentColor
            case .completed: .systemGreen
            case .failed: .systemRed
            case .cancelled: .secondaryLabelColor
            }
        }
}

