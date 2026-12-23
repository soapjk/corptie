import SwiftUI
import CorptieClientCore

/// Keep the text mask and its animation confined to the project name.
public struct ProjectTitleLabel: View {
    private let title: ClientProjectTitle
    private let isWorking: Bool
    private let isActive: Bool
    private let fontSize: CGFloat
    private let weight: ConsoleProjectTitleWeight
    private let branchBelowName: Bool
    private let device: ProjectTitleDevice?
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(_ title: ClientProjectTitle, isWorking: Bool = false, isActive: Bool = true,
                fontSize: CGFloat = 13, weight: ConsoleProjectTitleWeight = .regular,
                branchBelowName: Bool = false, device: ProjectTitleDevice? = nil) {
        self.title = title
        self.isWorking = isWorking
        self.isActive = isActive
        self.fontSize = fontSize
        self.weight = weight
        self.branchBelowName = branchBelowName
        self.device = device
    }

    private var name: some View {
        ConsoleProjectTitle(title: title.name, isWorking: isWorking, isActive: isActive,
                            fontSize: fontSize, weight: weight)
            .truncationMode(.middle)
    }

    @ViewBuilder private var badges: some View {
        if let branch = title.badge { ProjectBranchBadge(branch: branch) }
        if let device { ProjectTitleDeviceBadge(device).fixedSize() }
    }

    public var body: some View {
        if title.badge != nil && (branchBelowName || typeSize.isAccessibilitySize) {
            VStack(alignment: .leading, spacing: 2) {
                name
                HStack(spacing: 6) { badges }
            }
        } else if title.badge != nil || device != nil {
            HStack(spacing: 7) {
                name
                badges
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
    private let onAvatar: Bool
    #if os(iOS)
    @Environment(\.projectDeviceSelection) private var selection
    @State private var localSelection: Namespace.ID?
    #endif

    public init(_ device: ProjectTitleDevice, onAvatar: Bool = false) {
        self.device = device
        self.onAvatar = onAvatar
    }

    public var body: some View {
        #if os(iOS)
        ProjectDeviceNameButton(device: device, selection: selection ?? $localSelection, onAvatar: onAvatar)
        #else
        DeviceBadge(id: device.id, icon: device.icon, side: 20)
            .contentShape(Rectangle())
            .accessibilityHidden(false)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(device.name)
            .help(device.name)
        #endif
    }
}

private extension EnvironmentValues {
    @Entry var projectDeviceSelection: Binding<Namespace.ID?>? = nil
}

struct ProjectDeviceNameButton: View {
    let device: ProjectTitleDevice
    @Binding var selection: Namespace.ID?
    var onAvatar = false
    // The same device can appear beside several different projects.
    @Namespace private var badge
    @State private var tap = 0
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var animation: Animation? { reduceMotion ? nil : .easeOut(duration: 0.15) }

    var body: some View {
        let id = badge
        let dark = scheme == .dark
        let icon = DeviceBadge(id: device.id, icon: device.icon, side: onAvatar ? 16 : 20)
        Button {
            tap += 1
            withAnimation(animation) { selection = id }
        } label: {
            Group {
                if selection == id {
                    ViewThatFits {
                        HStack(spacing: 6) {
                            icon
                            Text(verbatim: device.name).font(.footnote.weight(.medium)).lineLimit(1)
                        }
                        .padding(.leading, 3).padding(.trailing, 10).padding(.vertical, 3)
                        .foregroundStyle(dark ? Color(red: 0.88, green: 0.87, blue: 1) : Color(red: 0.26, green: 0.25, blue: 0.49))
                        .background(dark ? Color(red: 0.21, green: 0.20, blue: 0.32) : Color(red: 0.90, green: 0.90, blue: 0.99),
                                    in: Capsule())
                        // Keep the icon centered 22 pt from the original leading edge.
                        .padding(.leading, 9).padding(.trailing, 10)
                        .fixedSize()

                        icon.frame(width: 44, height: 44)
                            .anchorPreference(key: ProjectDeviceHintKey.self, value: .bounds) {
                                ProjectDeviceHintKey.Hint(name: device.name, anchor: $0)
                            }
                    }
                    .task(id: tap) {
                        do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
                        if selection == id { withAnimation(animation) { selection = nil } }
                    }
                } else {
                    icon.offset(x: onAvatar ? 11 : 0, y: onAvatar ? 10 : 0)
                        .frame(width: 44, height: 44)
                }
            }
            .frame(height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityLabel(device.name)
        // Use spare space before the outline's spacer (-1), after the title and controls.
        .layoutPriority(-0.5)
        .onDisappear { if selection == id { selection = nil } }
    }
}

struct ProjectDeviceHintKey: PreferenceKey {
    struct Hint {
        let name: String
        let anchor: Anchor<CGRect>
    }
    static var defaultValue: Hint? { nil }
    static func reduce(value: inout Hint?, nextValue: () -> Hint?) {
        if let next = nextValue() { value = next }
    }
}

public extension View {
    /// Only the compact alternative contributes an anchor. The surrounding
    /// column gives a long name room to wrap without resizing the project row.
    func projectDeviceNameHints(selection: Binding<Namespace.ID?>? = nil) -> some View {
        environment(\.projectDeviceSelection, selection)
            .overlayPreferenceValue(ProjectDeviceHintKey.self) { hint in
                if let hint {
                    GeometryReader { proxy in
                        let icon = proxy[hint.anchor]
                        let width = min(240, proxy.size.width)
                        let x = min(max(0, icon.midX - width / 2), proxy.size.width - width)
                        let above = icon.midY > proxy.size.height / 2
                        Text(verbatim: hint.name)
                            .font(.footnote.weight(.medium))
                            .multilineTextAlignment(.center)
                            .lineLimit(nil)
                            .foregroundStyle(.background)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(Color.primary, in: RoundedRectangle(cornerRadius: 8))
                            .frame(width: width)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(height: above ? max(0, icon.midY - 16) : nil, alignment: .bottom)
                            .offset(x: x, y: above ? 0 : icon.midY + 16)
                    }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
            }
    }
}
