import CorptieConversation
import SwiftUI
import UIKit

struct MobileCloudLogin: View {
    let connection: PadConnection
    var recoveryEmail: String? = nil
    var onClose: (@MainActor () -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var pairing: PadConnection?

    var body: some View {
        CloudLoginView(recoveryEmail: recoveryEmail, configuration: PadConnection.cloudConfiguration,
                       signIn: { email, password in
                           try await connection.signInCloud(email: email, password: password,
                                                            deviceName: UIDevice.current.name)
                       },
                       close: {
                           if let onClose { onClose() } else { dismiss() }
                       },
                       pair: {
                           pairing = connection.connected ? PadConnection(additionalHost: true) : connection
                       })
        .sheet(isPresented: Binding(get: { pairing != nil }, set: { if !$0 { pairing = nil } })) {
            if let pairing {
                PairingLANView(connection: pairing, start: .scanner)
                    .onChange(of: pairing.connected) { _, connected in
                        if connected { dismiss() }
                    }
            }
        }
    }
}
