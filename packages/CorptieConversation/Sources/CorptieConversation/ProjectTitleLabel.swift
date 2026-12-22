import SwiftUI
import CorptieClientCore

/// Keep the text mask and its animation confined to the project name.
public struct ProjectTitleLabel: View {
    private let title: ClientProjectTitle
    private let isWorking: Bool
    private let isActive: Bool
    private let fontSize: CGFloat
    private let weight: ConsoleProjectTitleWeight
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(_ title: ClientProjectTitle, isWorking: Bool = false, isActive: Bool = true,
                fontSize: CGFloat = 13, weight: ConsoleProjectTitleWeight = .regular) {
        self.title = title
        self.isWorking = isWorking
        self.isActive = isActive
        self.fontSize = fontSize
        self.weight = weight
    }

    private var name: some View {
        ConsoleProjectTitle(title: title.name, isWorking: isWorking, isActive: isActive,
                            fontSize: fontSize, weight: weight)
            .truncationMode(.middle)
    }

    public var body: some View {
        if let branch = title.badge {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 3) {
                    name
                    ProjectBranchBadge(branch: branch)
                }
            } else {
                HStack(spacing: 7) {
                    name
                    ProjectBranchBadge(branch: branch)
                }
            }
        } else {
            name
        }
    }
}

private struct ProjectBranchBadge: View {
    let branch: String
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric(relativeTo: .caption) private var size: CGFloat = 10.75

    var body: some View {
        let dark = scheme == .dark
        let label = String(localized: "目标分支", bundle: .module) + " " + branch
        HStack(spacing: 3.5) {
            BranchMark()
                .stroke(style: StrokeStyle(lineWidth: size * 0.105, lineCap: .round, lineJoin: .round))
                .frame(width: size, height: size)
            Text(verbatim: branch)
                .font(.system(size: size, weight: .medium, design: .monospaced))
                .lineLimit(1).truncationMode(.middle)
                .frame(maxWidth: branch.dropFirst(17).isEmpty ? nil : size * 10.5, alignment: .leading)
        }
        .padding(.leading, 5.5)
        .padding(.trailing, 7)
        .padding(.vertical, 2)
        .foregroundStyle(dark ? Color(red: 0.81, green: 0.80, blue: 1) : Color(red: 0.32, green: 0.30, blue: 0.59))
        .background(dark ? Color(red: 0.22, green: 0.22, blue: 0.33) : Color(red: 0.91, green: 0.91, blue: 0.98),
                    in: Capsule())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .help(label)
    }
}

/// Three Git nodes distinguish a target from the arrow used for session forks.
private struct BranchMark: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: 4, y: 4.5))
        path.addLine(to: CGPoint(x: 4, y: 11.5))
        path.addCurve(to: CGPoint(x: 12, y: 4.5), control1: CGPoint(x: 5, y: 6.6),
                      control2: CGPoint(x: 12, y: 10))
        for center in [CGPoint(x: 4, y: 2.8), CGPoint(x: 12, y: 2.8), CGPoint(x: 4, y: 13.2)] {
            path.addEllipse(in: CGRect(x: center.x - 1.7, y: center.y - 1.7, width: 3.4, height: 3.4))
        }
        return path.applying(CGAffineTransform(a: rect.width / 16, b: 0, c: 0,
                                               d: rect.height / 16, tx: rect.minX, ty: rect.minY))
    }
}

/// Use the device picker identity for the tint, even if the label changes.
public struct ProjectTitleDevice: Equatable, Sendable {
    public let id: String
    public let icon: DeviceIcon
    public let name: String

    public init(id: String, icon: DeviceIcon, name: String) {
        self.id = id
        self.icon = icon
        self.name = name
    }
}

public struct ProjectTitleDeviceBadge: View {
    private let device: ProjectTitleDevice
    #if os(iOS)
    @State private var showing = false
    #endif

    public init(_ device: ProjectTitleDevice) {
        self.device = device
    }

    public var body: some View {
        let icon = DeviceBadge(id: device.id, icon: device.icon, side: 20)
        #if os(iOS)
        Button { showing = true } label: {
            icon.frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityLabel(device.name)
        .help(device.name)
        .conversationCard(isPresented: $showing) {
            Text(verbatim: device.name)
                .font(.callout).lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14).padding(.vertical, 10)
        }
        #else
        icon.contentShape(Rectangle())
            .accessibilityHidden(false)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(device.name)
            .help(device.name)
        #endif
    }
}
