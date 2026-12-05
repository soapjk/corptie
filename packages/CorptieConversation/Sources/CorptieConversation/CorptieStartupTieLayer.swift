import CoreGraphics
import Foundation
import QuartzCore

/// Startup-only artwork in the approved icon's 256-point, top-down coordinates.
public final class CorptieStartupTieLayer: CALayer {
    public static let designSize: CGFloat = 256
    private var movingShapes: [CAShapeLayer] = []

    public override init() {
        super.init()
        bounds = CGRect(x: 0, y: 0, width: Self.designSize, height: Self.designSize)
        let tile = CAGradientLayer()
        tile.frame = bounds.insetBy(dx: 16, dy: 16)
        tile.cornerRadius = 48
        tile.colors = [color(0x207D94), color(0x1C3E66), color(0x302054)]
        tile.locations = [0, 0.46, 1]
        tile.startPoint = .zero
        tile.endPoint = CGPoint(x: 0.82, y: 1)
        addSublayer(tile)

        let tie = CALayer()
        tie.frame = bounds
        tie.setAffineTransform(CGAffineTransform(rotationAngle: 8 * .pi / 180))
        addSublayer(tie)

        let tail = CGMutablePath()
        tail.addLines(between: [.init(x: 127, y: 74), .init(x: 139, y: 76), .init(x: 158, y: 155),
                                .init(x: 149, y: 170), .init(x: 138, y: 162)])
        tail.closeSubpath()
        tie.addSublayer(shape(tail, fill: color(0xBBA68D)))

        let blade = CGMutablePath()
        blade.move(to: .init(x: 117, y: 81))
        blade.addQuadCurve(to: .init(x: 140, y: 82), control: .init(x: 126, y: 77))
        blade.addCurve(to: .init(x: 151, y: 172), control1: .init(x: 138, y: 110), control2: .init(x: 148, y: 147))
        blade.addQuadCurve(to: .init(x: 148, y: 180), control: .init(x: 151, y: 177))
        blade.addLine(to: .init(x: 125, y: 209))
        blade.addQuadCurve(to: .init(x: 120, y: 209), control: .init(x: 123, y: 212))
        blade.addLine(to: .init(x: 98, y: 184))
        blade.addQuadCurve(to: .init(x: 96, y: 176), control: .init(x: 95, y: 181))
        blade.addCurve(to: .init(x: 117, y: 81), control1: .init(x: 99, y: 145), control2: .init(x: 113, y: 108))
        blade.closeSubpath()
        let fabric = CALayer()
        fabric.frame = bounds
        fabric.backgroundColor = color(0xF4E6CD)
        fabric.mask = shape(blade, fill: color(0))
        tie.addSublayer(fabric)

        func stripe(offset: CGFloat) -> CGPath {
            let path = CGMutablePath()
            path.move(to: .init(x: 90, y: 145 + offset))
            path.addQuadCurve(to: .init(x: 156, y: 109 + offset), control: .init(x: 121, y: 134 + offset))
            path.addLine(to: .init(x: 156, y: 122 + offset))
            path.addQuadCurve(to: .init(x: 90, y: 158 + offset), control: .init(x: 121, y: 147 + offset))
            path.closeSubpath()
            return path
        }
        fabric.addSublayer(shape(stripe(offset: 0), fill: color(0xD97757)))
        let codex = CAGradientLayer()
        codex.frame = bounds
        codex.colors = [color(0x498EF8), color(0x8959D5)]
        codex.startPoint = CGPoint(x: 100/256.0, y: 154/256.0)
        codex.endPoint = CGPoint(x: 146/256.0, y: 145/256.0)
        codex.mask = shape(stripe(offset: 18), fill: color(0))
        fabric.addSublayer(codex)

        let knot = CGMutablePath()
        knot.move(to: .init(x: 103, y: 46))
        knot.addQuadCurve(to: .init(x: 110, y: 41), control: .init(x: 103, y: 41))
        knot.addLine(to: .init(x: 151, y: 44))
        knot.addQuadCurve(to: .init(x: 153, y: 50), control: .init(x: 155, y: 45))
        knot.addLine(to: .init(x: 141, y: 76))
        knot.addQuadCurve(to: .init(x: 130, y: 82), control: .init(x: 138, y: 81))
        knot.addLine(to: .init(x: 120, y: 80))
        knot.addQuadCurve(to: .init(x: 114, y: 75), control: .init(x: 116, y: 80))
        knot.closeSubpath()
        tie.addSublayer(shape(knot, fill: color(0xFFF1D8), moves: false))
    }

    public override init(layer: Any) { super.init(layer: layer) }
    public required init?(coder: NSCoder) { nil }

    private func color(_ rgb: Int) -> CGColor {
        CGColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }

    private func shape(_ path: CGPath, fill: CGColor, moves: Bool = true) -> CAShapeLayer {
        let layer = CAShapeLayer()
        layer.frame = bounds
        layer.path = path
        layer.fillColor = fill
        if moves { movingShapes.append(layer) }
        return layer
    }

    public func setAnimating(_ animated: Bool) {
        for shape in movingShapes {
            if !animated {
                shape.removeAnimation(forKey: "flutter")
                continue
            }
            guard shape.animation(forKey: "flutter") == nil, let path = shape.path else { continue }
            let motion = CAKeyframeAnimation(keyPath: "path")
            motion.values = (0...24).map { frame in
                Self.warp(path, phase: 2 * .pi * CGFloat(frame % 24) / 24)
            }
            motion.duration = 1.6
            motion.repeatCount = .infinity
            shape.add(motion, forKey: "flutter")
        }
    }

    private static func warp(_ path: CGPath, phase: CGFloat) -> CGPath {
        let result = CGMutablePath()
        path.applyWithBlock { pointer in
            let element = pointer.pointee
            func point(_ index: Int) -> CGPoint {
                let p = element.points[index]
                let u = min(1, max(0, (p.y - 81) / 131))
                let angle = phase - 1.8 * u
                return CGPoint(x: p.x + 16 * pow(u, 1.45) * sin(angle),
                               y: p.y - 2.1 * u * u * (1 - cos(angle)))
            }
            switch element.type {
            case .moveToPoint: result.move(to: point(0))
            case .addLineToPoint: result.addLine(to: point(0))
            case .addQuadCurveToPoint: result.addQuadCurve(to: point(1), control: point(0))
            case .addCurveToPoint: result.addCurve(to: point(2), control1: point(0), control2: point(1))
            case .closeSubpath: result.closeSubpath()
            @unknown default: break
            }
        }
        return result
    }
}
