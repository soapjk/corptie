import SwiftUI

// Shared conversation appearance for native window hosts.
struct IsLiquidGlassEnvironmentKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    @Entry var sessionPageWindow: SessionPageWindow = .main

    var isLiquidGlass: Bool {
        get { self[IsLiquidGlassEnvironmentKey.self] }
        set { self[IsLiquidGlassEnvironmentKey.self] = newValue }
    }
}

