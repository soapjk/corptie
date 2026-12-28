import SwiftUI

/// The selected session's small ring is the only moving status indicator.
struct StatusHalo: View {
    let status: TaskStatus

    var body: some View {
        ZStack {
            StatusHaloGradient(status: status)
            if status == .running { StatusHaloRunningArc() }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct StatusHaloGradient: View {
    let status: TaskStatus

    var body: some View {
        Circle()
            .fill(
                RadialGradient(
                    colors: [
                        baseColor.opacity(innerOpacity),
                        baseColor.opacity(midOpacity),
                        baseColor.opacity(0)
                    ],
                    center: .center,
                    startRadius: 22,
                    endRadius: 38
                )
            )
    }

    private var baseColor: Color {
        switch status {
        case .running:
            CorptiePalette.connected
        case .blocked, .complete:
            Color(nsColor: NSColor(calibratedRed: 1.0, green: 0.58, blue: 0.02, alpha: 1.0))
        case .failed, .cancelled:
            .red
        }
    }

    private var innerOpacity: Double {
        switch status {
        case .running:
            0.32
        case .blocked, .complete:
            0.82
        case .failed, .cancelled:
            0.54
        }
    }

    private var midOpacity: Double {
        switch status {
        case .running:
            0.16
        case .blocked, .complete:
            0.44
        case .failed, .cancelled:
            0.28
        }
    }
}

private struct StatusHaloRunningArc: View {
    var body: some View {
        Circle()
            .trim(from: 0.05, to: 0.28)
            .stroke(
                AngularGradient(
                    colors: [
                        CorptiePalette.connected.opacity(0),
                        CorptiePalette.connected.opacity(0.86),
                        CorptiePalette.connected.opacity(0)
                    ],
                    center: .center
                ),
                style: StrokeStyle(lineWidth: 3, lineCap: .round)
            )
            .blur(radius: 0.6)
            .padding(8)
    }
}
