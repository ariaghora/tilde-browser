#!/usr/bin/env swift
//
//  generate-icons.swift
//  Tilde macOS app icon generator
//
//  Reads the exact icon geometry, gradients and colors from Frame "7 · App icon"
//  in design/browser-visuals.design.json, then renders:
//    - assets/icons/Tilde.iconset/ (10 standard macOS iconset PNGs)
//    - assets/icons/Tilde.icns    (compiled with /usr/bin/iconutil)
//    - assets/icons/icon-512.png  (development / Electron dock icon)
//    - assets/icons/icon-1024.png
//    - assets/icons/tilde-icon.svg (clean vector, large optical weight)
//
//  Optical tilde weights on the 1024 canvas (Frame 7):
//    Large  (256, 512, 1024 px): 56 units
//    Medium (64, 128 px):        76 units
//    Small  (16, 32 px):         104 units
//
//  Run from the repository root:
//    /usr/bin/swift assets/icons/generate-icons.swift
//

import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

// MARK: - Constants

let canvasSize: CGFloat = 1024.0
let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

/// Optical stroke widths in 1024-viewBox units. Derived from Frame 7:
/// 0.75 px strokes at 16/32/64/128 pt and 1.25 px at 512 pt; 256 px is
/// interpolated at 1 px, and 1024 px matches the 512 pt drawing at 2x.
let opticalStrokeUnits: [Int: CGFloat] = [
    16: 48.0,         // 0.75 px at 16 px
    32: 24.0,         // 0.75 px at 32 px
    64: 12.0,         // 0.75 px at 64 px
    128: 6.0,         // 0.75 px at 128 px
    256: 4.0,         // 1.00 px at 256 px
    512: 2.5,         // 1.25 px at 512 px
    1024: 2.5         // 2.50 px at 1024 px
]

// MARK: - Small helpers

func number(_ value: Any?) -> CGFloat? {
    if let n = value as? NSNumber { return CGFloat(n.doubleValue) }
    if let d = value as? Double { return CGFloat(d) }
    if let i = value as? Int { return CGFloat(i) }
    return nil
}

func color(_ hex: String, alphaOverride: CGFloat? = nil) -> CGColor {
    var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasPrefix("#") { s.removeFirst() }
    var r: CGFloat = 0
    var g: CGFloat = 0
    var b: CGFloat = 0
    var a: CGFloat = 1
    if let value = UInt64(s, radix: 16) {
        if s.count == 8 {
            r = CGFloat((value >> 24) & 0xFF) / 255.0
            g = CGFloat((value >> 16) & 0xFF) / 255.0
            b = CGFloat((value >> 8) & 0xFF) / 255.0
            a = CGFloat(value & 0xFF) / 255.0
        } else if s.count == 6 {
            r = CGFloat((value >> 16) & 0xFF) / 255.0
            g = CGFloat((value >> 8) & 0xFF) / 255.0
            b = CGFloat(value & 0xFF) / 255.0
        }
    }
    if let override = alphaOverride { a = override }
    return CGColor(colorSpace: srgb, components: [r, g, b, a])!
}

func hexComponents(_ hex: String) -> (base: String, alpha: CGFloat) {
    var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasPrefix("#") { s.removeFirst() }
    if s.count == 8 {
        let base = "#" + String(s.prefix(6)).lowercased()
        let alpha = CGFloat(UInt64(String(s.suffix(2)), radix: 16) ?? 255) / 255.0
        return (base, alpha)
    }
    return ("#" + s.lowercased(), 1.0)
}

func format(_ value: CGFloat) -> String {
    let d = Double(value)
    if abs(d - d.rounded()) < 0.00001 {
        return String(Int(d.rounded()))
    }
    var text = String(format: "%.5f", d)
    while text.hasSuffix("0") { text.removeLast() }
    if text.hasSuffix(".") { text.removeLast() }
    return text
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(("generate-icons: " + message + "\n").data(using: .utf8)!)
    exit(1)
}

// MARK: - SVG path parser (M/L/H/V/C/S/Q/T/Z, absolute and relative)

func parseSVGPath(_ d: String) -> CGPath {
    let path = CGMutablePath()
    let pattern = try! NSRegularExpression(
        pattern: "[MmLlHhVvCcSsQqTtZz]|[-+]?(?:\\d*\\.\\d+|\\d+\\.?\\d*)(?:[eE][-+]?\\d+)?"
    )
    let ns = d as NSString
    let matches = pattern.matches(in: d, range: NSRange(location: 0, length: ns.length))
    let tokens: [String] = matches.map { ns.substring(with: $0.range) }
    var index = 0
    var current = CGPoint.zero
    var subpathStart = CGPoint.zero
    var lastControl: CGPoint?
    var previousCommand: Character = " "
    var command: Character = " "

    func nextNumber() -> CGFloat {
        guard index < tokens.count, let value = Double(tokens[index]) else {
            fail("malformed SVG path near token \(index)")
        }
        index += 1
        return CGFloat(value)
    }

    while index < tokens.count {
        let token = tokens[index]
        if let first = token.first, first.isLetter {
            command = first
            index += 1
            if command == "Z" || command == "z" {
                path.closeSubpath()
                current = subpathStart
                lastControl = nil
                previousCommand = command
                continue
            }
        } else if command == " " {
            index += 1
            continue
        }

        switch command {
        case "M", "m":
            let x = nextNumber()
            let y = nextNumber()
            let point = command == "m" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
            path.move(to: point)
            current = point
            subpathStart = point
            lastControl = nil
            command = command == "m" ? "l" : "L"
        case "L", "l":
            let x = nextNumber()
            let y = nextNumber()
            let point = command == "l" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
            path.addLine(to: point)
            current = point
            lastControl = nil
        case "H", "h":
            let x = nextNumber()
            let point = CGPoint(x: command == "h" ? current.x + x : x, y: current.y)
            path.addLine(to: point)
            current = point
            lastControl = nil
        case "V", "v":
            let y = nextNumber()
            let point = CGPoint(x: current.x, y: command == "v" ? current.y + y : y)
            path.addLine(to: point)
            current = point
            lastControl = nil
        case "C", "c":
            let x1 = nextNumber(), y1 = nextNumber()
            let x2 = nextNumber(), y2 = nextNumber()
            let x = nextNumber(), y = nextNumber()
            let c1: CGPoint
            let c2: CGPoint
            let end: CGPoint
            if command == "c" {
                c1 = CGPoint(x: current.x + x1, y: current.y + y1)
                c2 = CGPoint(x: current.x + x2, y: current.y + y2)
                end = CGPoint(x: current.x + x, y: current.y + y)
            } else {
                c1 = CGPoint(x: x1, y: y1)
                c2 = CGPoint(x: x2, y: y2)
                end = CGPoint(x: x, y: y)
            }
            path.addCurve(to: end, control1: c1, control2: c2)
            lastControl = c2
            current = end
        case "S", "s":
            let x2 = nextNumber(), y2 = nextNumber()
            let x = nextNumber(), y = nextNumber()
            let c1: CGPoint
            if let last = lastControl, previousCommand == "C" || previousCommand == "c" || previousCommand == "S" || previousCommand == "s" {
                c1 = CGPoint(x: current.x * 2 - last.x, y: current.y * 2 - last.y)
            } else {
                c1 = current
            }
            let c2 = command == "s" ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
            let end = command == "s" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
            path.addCurve(to: end, control1: c1, control2: c2)
            lastControl = c2
            current = end
        case "Q", "q":
            let x1 = nextNumber(), y1 = nextNumber()
            let x = nextNumber(), y = nextNumber()
            let control = command == "q" ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
            let end = command == "q" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
            path.addQuadCurve(to: end, control: control)
            lastControl = control
            current = end
        case "T", "t":
            let x = nextNumber(), y = nextNumber()
            let control: CGPoint
            if let last = lastControl, previousCommand == "Q" || previousCommand == "q" || previousCommand == "T" || previousCommand == "t" {
                control = CGPoint(x: current.x * 2 - last.x, y: current.y * 2 - last.y)
            } else {
                control = current
            }
            let end = command == "t" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
            path.addQuadCurve(to: end, control: control)
            lastControl = control
            current = end
        default:
            index += 1
        }
        previousCommand = command
    }
    return path
}

// MARK: - Design document model

struct Node {
    let raw: [String: Any]
    var name: String? { raw["name"] as? String }
    var children: [Node] { (raw["children"] as? [[String: Any]] ?? []).map(Node.init) }

    func findDescendant(named target: String) -> Node? {
        if name == target { return self }
        for child in children {
            if let found = child.findDescendant(named: target) { return found }
        }
        return nil
    }
}

struct GradientStop {
    let color: String
    let at: CGFloat
}

enum FillKind: String {
    case solid
    case linear
    case radial
}

struct FillSpec {
    let kind: FillKind
    let color: String?
    let stops: [GradientStop]
    let angle: CGFloat?
}

struct StrokeSpec {
    let paint: FillSpec
    let width: CGFloat
    let align: String
}

struct ShadowEffect {
    let color: String
    let x: CGFloat
    let y: CGFloat
    let blur: CGFloat
    let spread: CGFloat
}

enum TemplateLayerKind {
    case shadow(rect: CGRect, cornerRadius: CGFloat, fills: [FillSpec], effect: ShadowEffect?)
    case path(d: String, fills: [FillSpec], strokes: [StrokeSpec])
    case radialFrame(rect: CGRect, fills: [FillSpec])
}

struct TemplateLayer {
    let name: String
    let kind: TemplateLayerKind
}

struct IconTemplate {
    let sourceWidth: CGFloat
    let layers: [TemplateLayer]
}

enum RenderLayerKind {
    case shadow(rect: CGRect, cornerRadius: CGFloat, fills: [FillSpec], effect: ShadowEffect?)
    case path(path: CGPath, fills: [FillSpec], strokes: [StrokeSpec])
    case radialFrame(rect: CGRect, fills: [FillSpec])
}

struct RenderLayer {
    let name: String
    let originalD: String?
    let kind: RenderLayerKind
}

struct RenderTemplate {
    let layers: [RenderLayer]
}

func parseFill(_ raw: [String: Any]) -> FillSpec? {
    guard let type = raw["type"] as? String else { return nil }
    let kind = FillKind(rawValue: type) ?? .solid
    if kind == .solid {
        return FillSpec(kind: .solid, color: raw["color"] as? String ?? "#000000", stops: [], angle: nil)
    }
    let rawStops = raw["stops"] as? [[String: Any]] ?? []
    let stops = rawStops.map {
        GradientStop(color: $0["color"] as? String ?? "#000000", at: number($0["at"]) ?? 0)
    }
    let angle = number(raw["angle"])
    return FillSpec(kind: kind, color: nil, stops: stops, angle: angle)
}

func parseFills(_ value: Any?) -> [FillSpec] {
    let rawFills = value as? [[String: Any]] ?? []
    return rawFills.compactMap(parseFill)
}

func parseStrokes(_ value: Any?) -> [StrokeSpec] {
    let rawStrokes = value as? [[String: Any]] ?? []
    return rawStrokes.compactMap { raw in
        guard let paintRaw = raw["paint"] as? [String: Any], let paint = parseFill(paintRaw) else { return nil }
        return StrokeSpec(
            paint: paint,
            width: number(raw["width"]) ?? 1,
            align: raw["align"] as? String ?? "center"
        )
    }
}

func parseTemplate(_ node: Node) -> IconTemplate {
    let sourceWidth = number(node.raw["width"]) ?? 1024
    let unit = canvasSize / sourceWidth
    let layers: [TemplateLayer] = node.children.compactMap { child in
        let type = child.raw["type"] as? String ?? ""
        let name = child.raw["name"] as? String ?? ""
        if type == "frame" {
            let rect = CGRect(
                x: (number(child.raw["x"]) ?? 0) * unit,
                y: (number(child.raw["y"]) ?? 0) * unit,
                width: (number(child.raw["width"]) ?? 0) * unit,
                height: (number(child.raw["height"]) ?? 0) * unit
            )
            if name == "Shadow" {
                let radius = (number(child.raw["cornerRadius"]) ?? 0) * unit
                let fills = parseFills(child.raw["fills"])
                let effects = child.raw["effects"] as? [[String: Any]] ?? []
                var shadowEffect: ShadowEffect?
                for effect in effects {
                    guard (effect["type"] as? String) == "shadow" else { continue }
                    if (effect["inset"] as? Bool) == true { continue }
                    shadowEffect = ShadowEffect(
                        color: effect["color"] as? String ?? "#00000080",
                        x: (number(effect["x"]) ?? 0) * unit,
                        y: (number(effect["y"]) ?? 0) * unit,
                        blur: (number(effect["blur"]) ?? 0) * unit,
                        spread: (number(effect["spread"]) ?? 0) * unit
                    )
                    break
                }
                return TemplateLayer(
                    name: name,
                    kind: .shadow(rect: rect, cornerRadius: radius, fills: fills, effect: shadowEffect)
                )
            }
            if name == "Gutter glow" {
                return TemplateLayer(name: name, kind: .radialFrame(rect: rect, fills: parseFills(child.raw["fills"])))
            }
            return nil
        }
        if type == "path" {
            let d = child.raw["d"] as? String ?? ""
            return TemplateLayer(
                name: name,
                kind: .path(d: d, fills: parseFills(child.raw["fills"]), strokes: parseStrokes(child.raw["strokes"]))
            )
        }
        return nil
    }
    return IconTemplate(sourceWidth: sourceWidth, layers: layers)
}

func compileTemplate(_ template: IconTemplate) -> RenderTemplate {
    let layers: [RenderLayer] = template.layers.map { layer in
        let kind: RenderLayerKind
        switch layer.kind {
        case .shadow(let rect, let radius, let fills, let effect):
            kind = .shadow(rect: rect, cornerRadius: radius, fills: fills, effect: effect)
        case .radialFrame(let rect, let fills):
            kind = .radialFrame(rect: rect, fills: fills)
        case .path(let d, let fills, let strokes):
            kind = .path(path: parseSVGPath(d), fills: fills, strokes: strokes)
        }
        return RenderLayer(name: layer.name, originalD: layer.kind.pathString, kind: kind)
    }
    return RenderTemplate(layers: layers)
}

extension TemplateLayerKind {
    var pathString: String? {
        if case .path(let d, _, _) = self { return d }
        return nil
    }
}

// MARK: - Gradient geometry

/// CSS-style linear gradient direction. 0° is up, 90° is right, 180° is down.
/// An omitted angle is the design's default top-to-bottom gradient (180°).
func linearGradientEndpoints(for bounds: CGRect, spec: FillSpec) -> (CGPoint, CGPoint) {
    let angle = spec.angle ?? 180.0
    let radians = angle * .pi / 180.0
    let direction = CGPoint(x: sin(radians), y: -cos(radians))
    let center = CGPoint(x: bounds.midX, y: bounds.midY)
    if abs(direction.x) < 0.000001 && abs(direction.y) < 0.000001 {
        return (center, center)
    }
    let length = abs(bounds.width * direction.x) + abs(bounds.height * direction.y)
    let half = length / 2.0
    let start = CGPoint(x: center.x - direction.x * half, y: center.y - direction.y * half)
    let end = CGPoint(x: center.x + direction.x * half, y: center.y + direction.y * half)
    return (start, end)
}

func makeCGGradient(from spec: FillSpec) -> CGGradient {
    let colors = spec.stops.map { color($0.color) }
    let locations = spec.stops.map { $0.at }
    guard let gradient = CGGradient(colorsSpace: srgb, colors: colors as CFArray, locations: locations) else {
        fail("could not create gradient")
    }
    return gradient
}

func drawPathFills(_ ctx: CGContext, path: CGPath, fills: [FillSpec]) {
    for fill in fills {
        switch fill.kind {
        case .solid:
            guard let hex = fill.color else { continue }
            ctx.saveGState()
            ctx.addPath(path)
            ctx.setFillColor(color(hex))
            ctx.fillPath()
            ctx.restoreGState()
        case .linear:
            let bounds = path.boundingBoxOfPath
            let (start, end) = linearGradientEndpoints(for: bounds, spec: fill)
            let gradient = makeCGGradient(from: fill)
            ctx.saveGState()
            ctx.addPath(path)
            ctx.clip()
            ctx.drawLinearGradient(
                gradient,
                start: start,
                end: end,
                options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
            )
            ctx.restoreGState()
        case .radial:
            break
        }
    }
}

func drawPathStrokes(_ ctx: CGContext, path: CGPath, strokes: [StrokeSpec], lineWidth: CGFloat) {
    for stroke in strokes {
        switch stroke.paint.kind {
        case .solid:
            guard let hex = stroke.paint.color else { continue }
            ctx.saveGState()
            ctx.addPath(path)
            ctx.setLineWidth(lineWidth)
            ctx.setLineJoin(.round)
            ctx.setLineCap(.round)
            ctx.setStrokeColor(color(hex))
            ctx.strokePath()
            ctx.restoreGState()
        case .linear:
            let bounds = path.boundingBoxOfPath
            let (start, end) = linearGradientEndpoints(for: bounds, spec: stroke.paint)
            let gradient = makeCGGradient(from: stroke.paint)
            ctx.saveGState()
            ctx.addPath(path)
            ctx.setLineWidth(lineWidth)
            ctx.setLineJoin(.round)
            ctx.setLineCap(.round)
            ctx.replacePathWithStrokedPath()
            ctx.clip()
            ctx.drawLinearGradient(
                gradient,
                start: start,
                end: end,
                options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
            )
            ctx.restoreGState()
        case .radial:
            break
        }
    }
}

func drawRadialGlowFrame(_ ctx: CGContext, rect: CGRect, fills: [FillSpec]) {
    for fill in fills where fill.kind == .radial && !fill.stops.isEmpty {
        let gradient = makeCGGradient(from: fill)
        let center = CGPoint(x: rect.midX, y: rect.midY)
        let rx = rect.width / 2.0
        let ry = rect.height / 2.0
        guard rx > 0 && ry > 0 else { continue }
        ctx.saveGState()
        ctx.translateBy(x: center.x, y: center.y)
        ctx.scaleBy(x: rx, y: ry)
        ctx.drawRadialGradient(
            gradient,
            startCenter: .zero,
            startRadius: 0,
            endCenter: .zero,
            endRadius: 1,
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
        ctx.restoreGState()
    }
}

func drawShadowLayer(
    _ ctx: CGContext,
    rect: CGRect,
    cornerRadius: CGFloat,
    fills: [FillSpec],
    effect: ShadowEffect?,
    pixels: Int
) {
    let unit = CGFloat(pixels) / canvasSize
    let fillHex = fills.first?.color ?? "#000000"
    let expanded = rect.insetBy(dx: -(effect?.spread ?? 0), dy: -(effect?.spread ?? 0))
    let shadowPath = CGPath(
        roundedRect: expanded,
        cornerWidth: cornerRadius,
        cornerHeight: cornerRadius,
        transform: nil
    )
    ctx.saveGState()
    if let effect = effect {
        // Shadow offsets/blur in Core Graphics are in device pixels. Because the
        // bitmap context is y-flipped to match SVG coordinates, a downward
        // design offset becomes a negative device-space height.
        let shadowColor = color(effect.color)
        ctx.setShadow(
            offset: CGSize(width: effect.x * unit, height: -effect.y * unit),
            blur: max(0.01, effect.blur * unit),
            color: shadowColor
        )
    }
    ctx.addPath(shadowPath)
    ctx.setFillColor(color(fillHex))
    ctx.fillPath()
    ctx.restoreGState()
}

/// True soft Gaussian glow around the tilde. Core Graphics' shadow blur is a
/// real Gaussian, so two passes (wide + tight) produce a luminous periwinkle halo
/// that also lights the inner pane edges around the gutter.
func drawTildeGlow(_ ctx: CGContext, path: CGPath, pixels: Int) {
    let unit = CGFloat(pixels) / canvasSize
    let passes: [(blurUnits: CGFloat, alpha: CGFloat)] = [
        (34.0, 0.62),
        (12.0, 0.50)
    ]
    let glowColor = color("#7aa2ff")
    for pass in passes {
        ctx.saveGState()
        ctx.setBlendMode(.plusLighter)
        ctx.setShadow(
            offset: .zero,
            blur: max(0.4, pass.blurUnits * unit),
            color: color("#7aa2ff", alphaOverride: pass.alpha)
        )
        ctx.addPath(path)
        ctx.setFillColor(glowColor)
        ctx.fillPath()
        ctx.restoreGState()
    }
}

// MARK: - Raster rendering

func weightForPixels(_ pixels: Int) -> Int {
    if pixels <= 32 { return 104 }
    if pixels <= 128 { return 76 }
    return 56
}

func strokeUnits(for pixels: Int) -> CGFloat {
    if let exact = opticalStrokeUnits[pixels] { return exact }
    return max(2.5, 768.0 / CGFloat(pixels))
}

func makeContext(pixels: Int) -> CGContext {
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: pixels,
        height: pixels,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: srgb,
        bitmapInfo: info
    ) else {
        fail("could not create \(pixels)px bitmap context")
    }
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high
    // Map the 1024-unit SVG/design coordinate system (y down) to the bitmap.
    ctx.translateBy(x: 0, y: CGFloat(pixels))
    ctx.scaleBy(x: CGFloat(pixels) / canvasSize, y: -CGFloat(pixels) / canvasSize)
    ctx.clear(CGRect(x: 0, y: 0, width: canvasSize, height: canvasSize))
    return ctx
}

func renderIcon(template: RenderTemplate, pixels: Int) -> CGImage {
    let ctx = makeContext(pixels: pixels)
    let lineWidth = strokeUnits(for: pixels)
    var clippedToBody = false

    for layer in template.layers {
        if layer.name == "Shadow" {
            if case .shadow(let rect, let radius, let fills, let effect) = layer.kind {
                drawShadowLayer(
                    ctx,
                    rect: rect,
                    cornerRadius: radius,
                    fills: fills,
                    effect: effect,
                    pixels: pixels
                )
            }
            continue
        }
        if layer.name == "Body rim" {
            if clippedToBody {
                ctx.restoreGState()
                clippedToBody = false
            }
            if case .path(let path, let fills, let strokes) = layer.kind {
                drawPathFills(ctx, path: path, fills: fills)
                drawPathStrokes(ctx, path: path, strokes: strokes, lineWidth: lineWidth)
            }
            continue
        }
        if layer.name == "Body" {
            if case .path(let path, let fills, let strokes) = layer.kind {
                drawPathFills(ctx, path: path, fills: fills)
                drawPathStrokes(ctx, path: path, strokes: strokes, lineWidth: lineWidth)
                ctx.saveGState()
                ctx.addPath(path)
                ctx.clip()
                clippedToBody = true
            }
            continue
        }
        if layer.name == "Tilde" {
            if case .path(let path, let fills, let strokes) = layer.kind {
                drawTildeGlow(ctx, path: path, pixels: pixels)
                drawPathFills(ctx, path: path, fills: fills)
                drawPathStrokes(ctx, path: path, strokes: strokes, lineWidth: lineWidth)
            }
            continue
        }
        switch layer.kind {
        case .path(let path, let fills, let strokes):
            drawPathFills(ctx, path: path, fills: fills)
            drawPathStrokes(ctx, path: path, strokes: strokes, lineWidth: lineWidth)
        case .radialFrame(let rect, let fills):
            drawRadialGlowFrame(ctx, rect: rect, fills: fills)
        case .shadow:
            break
        }
    }
    if clippedToBody {
        ctx.restoreGState()
    }
    guard let image = ctx.makeImage() else { fail("could not create \(pixels)px image") }
    return image
}

func writePNG(_ image: CGImage, to url: URL) {
    guard let destination = CGImageDestinationCreateWithURL(
        url as CFURL,
        UTType.png.identifier as CFString,
        1,
        nil
    ) else {
        fail("could not create PNG destination for \(url.path)")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
        fail("could not write PNG at \(url.path)")
    }
}

// MARK: - SVG export (large / 56-unit optical weight)

func svgIdentifier(_ name: String) -> String {
    let allowed = CharacterSet.alphanumerics
    let scalars = name.unicodeScalars.filter { allowed.contains($0) }
    let base = String(String.UnicodeScalarView(scalars))
    if base.isEmpty { return "layer" }
    return base.prefix(1).lowercased() + base.dropFirst()
}

func svgStopLines(_ stops: [GradientStop]) -> String {
    return stops.map { stop in
        let parts = hexComponents(stop.color)
        return "    <stop offset=\"\(format(stop.at))\" stop-color=\"\(parts.base)\" stop-opacity=\"\(format(parts.alpha))\"/>"
    }.joined(separator: "\n")
}

func makeSVG(template: RenderTemplate) -> String {
    var defs: [String] = []
    var body: [String] = []
    let strokeWidth = opticalStrokeUnits[1024] ?? 2.5

    defs.append("""
      <filter id="iconShadow" x="-25%" y="-25%" width="150%" height="160%" color-interpolation-filters="sRGB">
        <feGaussianBlur in="SourceAlpha" stdDeviation="20" result="blur"/>
        <feOffset in="blur" dx="0" dy="16" result="offsetBlur"/>
        <feComponentTransfer in="offsetBlur" result="shadow">
          <feFuncA type="linear" slope="0.5"/>
        </feComponentTransfer>
        <feMerge>
          <feMergeNode in="shadow"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>
      <filter id="tildeGlowWide" x="-30%" y="-80%" width="160%" height="260%" color-interpolation-filters="sRGB">
        <feGaussianBlur stdDeviation="17"/>
      </filter>
      <filter id="tildeGlowTight" x="-25%" y="-60%" width="150%" height="220%" color-interpolation-filters="sRGB">
        <feGaussianBlur stdDeviation="6"/>
      </filter>
    """)

    for layer in template.layers {
        let id = svgIdentifier(layer.name)
        switch layer.kind {
        case .shadow(let rect, let radius, let fills, _):
            let fillHex = fills.first?.color ?? "#000000"
            body.append("  <rect x=\"\(format(rect.minX))\" y=\"\(format(rect.minY))\" width=\"\(format(rect.width))\" height=\"\(format(rect.height))\" rx=\"\(format(radius))\" fill=\"\(fillHex)\" filter=\"url(#iconShadow)\"/>")

        case .radialFrame(let rect, let fills):
            guard let fill = fills.first(where: { $0.kind == .radial }) else { continue }
            defs.append("""
              <radialGradient id="\(id)Fill" cx="0.5" cy="0.5" r="0.5">
            \(svgStopLines(fill.stops))
              </radialGradient>
            """)
            body.append("  <rect x=\"\(format(rect.minX))\" y=\"\(format(rect.minY))\" width=\"\(format(rect.width))\" height=\"\(format(rect.height))\" fill=\"url(#\(id)Fill)\"/>")

        case .path(let path, let fills, let strokes):
            let bounds = path.boundingBoxOfPath
            let originalD = layer.originalD ?? ""
            if layer.name == "Tilde" {
                body.append("  <g style=\"mix-blend-mode:screen\">")
                body.append("    <path d=\"\(originalD)\" fill=\"#7aa2ff\" opacity=\"0.62\" filter=\"url(#tildeGlowWide)\"/>")
                body.append("    <path d=\"\(originalD)\" fill=\"#7aa2ff\" opacity=\"0.50\" filter=\"url(#tildeGlowTight)\"/>")
                body.append("  </g>")
            }

            var fillAttribute = "none"
            var fillOpacityAttribute = ""
            if let fill = fills.first {
                switch fill.kind {
                case .solid:
                    let parts = hexComponents(fill.color ?? "#000000")
                    fillAttribute = parts.base
                    if parts.alpha < 0.999 {
                        fillOpacityAttribute = " fill-opacity=\"\(format(parts.alpha))\""
                    }
                case .linear:
                    let gradientId = "\(id)Fill"
                    let (start, end) = linearGradientEndpoints(for: bounds, spec: fill)
                    defs.append("""
                      <linearGradient id="\(gradientId)" gradientUnits="userSpaceOnUse" x1="\(format(start.x))" y1="\(format(start.y))" x2="\(format(end.x))" y2="\(format(end.y))">
                    \(svgStopLines(fill.stops))
                      </linearGradient>
                    """)
                    fillAttribute = "url(#\(gradientId))"
                case .radial:
                    break
                }
            }

            var strokeAttributes = ""
            if let stroke = strokes.first {
                switch stroke.paint.kind {
                case .solid:
                    let parts = hexComponents(stroke.paint.color ?? "#000000")
                    strokeAttributes += " stroke=\"\(parts.base)\""
                    if parts.alpha < 0.999 {
                        strokeAttributes += " stroke-opacity=\"\(format(parts.alpha))\""
                    }
                case .linear:
                    let gradientId = "\(id)Stroke"
                    let (start, end) = linearGradientEndpoints(for: bounds, spec: stroke.paint)
                    defs.append("""
                      <linearGradient id="\(gradientId)" gradientUnits="userSpaceOnUse" x1="\(format(start.x))" y1="\(format(start.y))" x2="\(format(end.x))" y2="\(format(end.y))">
                    \(svgStopLines(stroke.paint.stops))
                      </linearGradient>
                    """)
                    strokeAttributes += " stroke=\"url(#\(gradientId))\""
                case .radial:
                    break
                }
                strokeAttributes += " stroke-width=\"\(format(strokeWidth))\" stroke-linejoin=\"round\" stroke-linecap=\"round\""
            }

            body.append("  <path id=\"\(id)\" d=\"\(originalD)\" fill=\"\(fillAttribute)\"\(fillOpacityAttribute)\(strokeAttributes)/>")
        }
    }

    return """
    <?xml version="1.0" encoding="UTF-8"?>
    <svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" role="img" aria-labelledby="title desc">
      <title id="title">Tilde app icon</title>
      <desc id="desc">Two dark tiled panes separated by a glowing periwinkle tilde gutter.</desc>
      <defs>
    \(defs.joined(separator: "\n"))
      </defs>
    \(body.joined(separator: "\n"))
    </svg>
    """
}

// MARK: - Main

func locateScriptDirectory() -> URL {
    let raw = #filePath
    if raw.hasPrefix("/") {
        return URL(fileURLWithPath: raw).deletingLastPathComponent()
    }
    let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    return cwd.appendingPathComponent(raw).standardizedFileURL.deletingLastPathComponent()
}

func locateDesignFile(scriptDirectory: URL) -> URL {
    let fm = FileManager.default
    let candidates = [
        scriptDirectory.appendingPathComponent("../../design/browser-visuals.design.json").standardizedFileURL,
        URL(fileURLWithPath: fm.currentDirectoryPath).appendingPathComponent("design/browser-visuals.design.json"),
        URL(fileURLWithPath: fm.currentDirectoryPath).appendingPathComponent("../../design/browser-visuals.design.json").standardizedFileURL
    ]
    for candidate in candidates where fm.fileExists(atPath: candidate.path) {
        return candidate
    }
    fail("could not find design/browser-visuals.design.json (looked in \(candidates.map(\.path).joined(separator: ", ")))")
}

let scriptDirectory = locateScriptDirectory()
let outputDirectory = scriptDirectory
let designURL = locateDesignFile(scriptDirectory: scriptDirectory)

guard let designData = try? Data(contentsOf: designURL),
      let rootObject = try? JSONSerialization.jsonObject(with: designData) as? [String: Any],
      let rootNodes = rootObject["nodes"] as? [[String: Any]] else {
    fail("could not read design JSON at \(designURL.path)")
}

let pages = rootNodes.map(Node.init)
var frame7: Node?
for page in pages {
    if let found = page.findDescendant(named: "7 · App icon") {
        frame7 = found
        break
    }
}
guard let appIconFrame = frame7 else { fail("could not find Frame '7 · App icon' in design") }

guard let largeNode = appIconFrame.findDescendant(named: "Tilde icon · 512 pt"),
      let mediumNode = appIconFrame.findDescendant(named: "Tilde icon · 64 pt"),
      let smallNode = appIconFrame.findDescendant(named: "Tilde icon · 32 pt") else {
    fail("could not find the 512/64/32 pt Tilde icon drawings in Frame '7 · App icon'")
}

let rawLarge = parseTemplate(largeNode)
let rawMedium = parseTemplate(mediumNode)
let rawSmall = parseTemplate(smallNode)

let templates: [Int: RenderTemplate] = [
    56: compileTemplate(rawLarge),
    76: compileTemplate(rawMedium),
    104: compileTemplate(rawSmall)
]
let largeRenderTemplate = templates[56]!

let fm = FileManager.default
let iconsetURL = outputDirectory.appendingPathComponent("Tilde.iconset")
let icnsURL = outputDirectory.appendingPathComponent("Tilde.icns")

if fm.fileExists(atPath: iconsetURL.path) {
    try fm.removeItem(at: iconsetURL)
}
try fm.createDirectory(at: iconsetURL, withIntermediateDirectories: true)
try? fm.removeItem(at: icnsURL)

struct IconsetEntry {
    let filename: String
    let pixels: Int
}

let iconsetEntries: [IconsetEntry] = [
    IconsetEntry(filename: "icon_16x16.png", pixels: 16),
    IconsetEntry(filename: "icon_16x16@2x.png", pixels: 32),
    IconsetEntry(filename: "icon_32x32.png", pixels: 32),
    IconsetEntry(filename: "icon_32x32@2x.png", pixels: 64),
    IconsetEntry(filename: "icon_128x128.png", pixels: 128),
    IconsetEntry(filename: "icon_128x128@2x.png", pixels: 256),
    IconsetEntry(filename: "icon_256x256.png", pixels: 256),
    IconsetEntry(filename: "icon_256x256@2x.png", pixels: 512),
    IconsetEntry(filename: "icon_512x512.png", pixels: 512),
    IconsetEntry(filename: "icon_512x512@2x.png", pixels: 1024)
]

var renderedByKey: [String: CGImage] = [:]
func renderedImage(pixels: Int) -> CGImage {
    let weight = weightForPixels(pixels)
    let key = "\(pixels)@\(weight)"
    if let existing = renderedByKey[key] { return existing }
    guard let template = templates[weight] else { fail("missing template for weight \(weight)") }
    let image = renderIcon(template: template, pixels: pixels)
    renderedByKey[key] = image
    return image
}

for entry in iconsetEntries {
    let image = renderedImage(pixels: entry.pixels)
    writePNG(image, to: iconsetURL.appendingPathComponent(entry.filename))
}

writePNG(renderedImage(pixels: 512), to: outputDirectory.appendingPathComponent("icon-512.png"))
writePNG(renderedImage(pixels: 1024), to: outputDirectory.appendingPathComponent("icon-1024.png"))
try makeSVG(template: largeRenderTemplate).write(
    to: outputDirectory.appendingPathComponent("tilde-icon.svg"),
    atomically: true,
    encoding: .utf8
)

// Compile the iconset into Tilde.icns with the native iconutil tool.
let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["-c", "icns", iconsetURL.path, "-o", icnsURL.path]
do {
    try iconutil.run()
} catch {
    fail("could not launch /usr/bin/iconutil: \(error)")
}
iconutil.waitUntilExit()
if iconutil.terminationStatus != 0 {
    fail("/usr/bin/iconutil exited with status \(iconutil.terminationStatus)")
}

let icnsAttributes = try? fm.attributesOfItem(atPath: icnsURL.path)
let icnsSize = (icnsAttributes?[.size] as? NSNumber)?.intValue ?? 0
if icnsSize <= 0 {
    fail("Tilde.icns was not produced")
}

print("Tilde icon pipeline complete:")
for entry in iconsetEntries {
    let weight = weightForPixels(entry.pixels)
    print("  Tilde.iconset/\(entry.filename)  \(entry.pixels)x\(entry.pixels)px  tilde weight \(weight) units")
}
print("  icon-512.png  512x512px  tilde weight 56 units")
print("  icon-1024.png 1024x1024px  tilde weight 56 units")
print("  tilde-icon.svg 1024x1024 viewBox  tilde weight 56 units")
print("  Tilde.icns  \(icnsSize) bytes")
