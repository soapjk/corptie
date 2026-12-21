#if os(iOS)
import SwiftUI
import CorptieClientCore
import CorptieConversation

/// Static artwork. Only the welcome illustration includes the local mobile device.
struct PairingArtwork: View {
    var icon: DeviceIcon?
    var wide = false
    var compact = false
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let scale: CGFloat = compact ? 0.72 : (wide ? 1.5 : 1)
        Group {
            switch icon {
            case nil, .macbook, .macBookAir, .macBookPro, .macBookNeo:
                laptop(scale)
            case let .some(model):
                DeviceBadge.image(for: model).resizable().scaledToFit()
                    .frame(width: 230 * scale, height: 192 * scale)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 164 * scale)
        .background {
            LoginWeave()
                .stroke(.secondary.opacity(scheme == .dark ? 0.19 : 0.24), lineWidth: 0.62)
                .frame(height: 196 * scale)
        }
        .clipped()
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    private func laptop(_ scale: CGFloat) -> some View {
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        let pairedIllustration = icon == nil
        let width = 240 * scale
        return ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                wallpaper
                    .overlay(alignment: .top) {
                        UnevenRoundedRectangle(bottomLeadingRadius: 2 * scale, bottomTrailingRadius: 2 * scale)
                            .fill(.black).frame(width: width * 0.16, height: 6 * scale)
                    }
                    .overlay { if pairedIllustration { CorptieLoginIcon(side: 40 * scale) } }
                    .frame(width: width * 0.80, height: width * 0.51)
                    .clipShape(RoundedRectangle(cornerRadius: 5 * scale))
                    .padding(4 * scale)
                    .background(.black, in: RoundedRectangle(cornerRadius: 9 * scale))
                    .overlay(RoundedRectangle(cornerRadius: 9 * scale).stroke(.gray, lineWidth: 1.25 * scale))
                UnevenRoundedRectangle(bottomLeadingRadius: 6 * scale, bottomTrailingRadius: 6 * scale)
                    .fill(LinearGradient(colors: [.white, .gray, .black], startPoint: .top, endPoint: .bottom))
                    .frame(width: width, height: 7 * scale)
                    .overlay(alignment: .top) {
                        Capsule().fill(.gray).frame(width: width / 5, height: 3 * scale)
                    }
            }
            .padding(.trailing, pairedIllustration ? (tablet ? 42 : 24) * scale : 0)
            if pairedIllustration {
                wallpaper
                    .frame(width: (tablet ? 72 : 46) * scale, height: 101 * scale)
                    .overlay { CorptieLoginIcon(side: (tablet ? 22 : 17) * scale) }
                    .overlay(alignment: .top) {
                        if !tablet {
                            Capsule().fill(.black).frame(width: 14 * scale, height: 4 * scale).padding(.top, 2 * scale)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: (tablet ? 4 : 9) * scale))
                    .padding((tablet ? 4 : 2) * scale)
                    .background(.black, in: RoundedRectangle(cornerRadius: (tablet ? 7 : 11) * scale))
                    .overlay(RoundedRectangle(cornerRadius: (tablet ? 7 : 11) * scale).stroke(.gray, lineWidth: 1.4 * scale))
                    .offset(y: 6 * scale)
            }
        }
    }

    private var wallpaper: some View {
        let dark = scheme == .dark
        return Canvas { context, size in
            context.scaleBy(x: size.width / 600, y: size.height / 384)
            func draw(_ path: Path, _ colors: [Int], from: CGPoint, to: CGPoint) {
                let gradient = Gradient(colors: colors.map {
                    Color(red: Double($0 >> 16) / 255, green: Double(($0 >> 8) & 255) / 255,
                          blue: Double($0 & 255) / 255)
                })
                context.fill(path, with: .linearGradient(gradient, startPoint: from, endPoint: to))
            }
            draw(Path(CGRect(x: 0, y: 0, width: 600, height: 384)),
                 dark ? [0x1c162a, 0x453364, 0x987bb4, 0xe1c5d8] : [0x7e70b3, 0xd8c6e7, 0xf9ece6, 0xe8d7f6],
                 from: CGPoint(x: 24, y: 345), to: CGPoint(x: 522, y: 8))
            func wave(_ colors: [Int], _ start: CGPoint, _ controls: [CGPoint]) {
                var path = Path()
                path.move(to: start)
                for i in stride(from: 0, to: controls.count, by: 3) {
                    path.addCurve(to: controls[i + 2], control1: controls[i], control2: controls[i + 1])
                }
                path.addLine(to: CGPoint(x: start.x < 0 ? 640 : -20, y: 400))
                path.addLine(to: CGPoint(x: start.x, y: 400))
                path.closeSubpath()
                draw(path, colors, from: CGPoint(x: 240, y: start.y - 20), to: CGPoint(x: 350, y: start.y + 175))
            }
            wave(dark ? [0x402968, 0x8e6dc4, 0x251b3d] : [0x967dc2, 0xd2bfe6, 0x6d5d97],
                 .init(x: -1, y: 82), [.init(x: 214, y: 62), .init(x: 313, y: 274), .init(x: 610, y: 247)])
            wave(dark ? [0xeee3f7, 0xa18bc4, 0x452c81] : [0xf9ecf6, 0xcfc1ea, 0x9281bd],
                 .init(x: 610, y: -14), [.init(x: 423, y: 14), .init(x: 408, y: 237), .init(x: 158, y: 206),
                                        .init(x: 63, y: 193), .init(x: 46, y: 122), .init(x: -11, y: 105)])
            wave(dark ? [0xe1c6f6, 0x5a4585, 0x18142f] : [0xf9ecf6, 0xbcacdd, 0x8174b9],
                 .init(x: -5, y: 127), [.init(x: 128, y: 184), .init(x: 108, y: 237), .init(x: 297, y: 238),
                                       .init(x: 514, y: 240), .init(x: 487, y: 361), .init(x: 600, y: 370)])
            wave(dark ? [0x33234b, 0x7e5cab, 0xbc95dc] : [0x9884ca, 0xab94d6, 0xeedcfa],
                 .init(x: 628, y: 60), [.init(x: 506, y: 63), .init(x: 460, y: 150), .init(x: 373, y: 247),
                                       .init(x: 220, y: 411), .init(x: 69, y: 296), .init(x: -8, y: 382)])
            wave(dark ? [0xd9c7e7, 0x8b79b4, 0x110f20] : [0xf9effa, 0xd9caed, 0x6d66a2],
                 .init(x: 681, y: 170), [.init(x: 523, y: 184), .init(x: 508, y: 279), .init(x: 357, y: 255),
                                        .init(x: 164, y: 224), .init(x: 114, y: 298), .init(x: -19, y: 335)])
            wave(dark ? [0x5c4385, 0x352c54, 0x1b152e] : [0xb5a1d6, 0xead8ee, 0x8271af],
                 .init(x: -8, y: 314), [.init(x: 144, y: 320), .init(x: 176, y: 409), .init(x: 392, y: 311),
                                        .init(x: 530, y: 246), .init(x: 597, y: 308), .init(x: 630, y: 348)])
        }
    }
}
#endif
