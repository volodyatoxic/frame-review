// Умное выделение для редактора вырезок: Apple Vision (macOS 14+).
//
//   visionmask <картинка> <выход.png> <mode> [x y w h] [px py]
//
//   mode   foreground — любые предметы (VNGenerateForegroundInstanceMaskRequest)
//          person     — люди (VNGeneratePersonInstanceMaskRequest)
//   x y w h  — область в пикселях исходника (0 0 0 0 = вся картинка)
//   px py    — точка клика в пикселях исходника: взять только объект под ней;
//              без точки — все найденные объекты в области.
//
// На выходе — мягкая маска (8 бит, белое — объект) размером с область,
// а на stdout — JSON {"instances": N, "picked": [...]}.
// Код выхода 3 — объектов нет или под точкой фон.
import CoreImage
import Foundation
import ImageIO
import Vision

func fail(_ code: Int32, _ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  print("{\"instances\": 0, \"picked\": [], \"error\": \"\(msg)\"}")
  exit(code)
}

let a = CommandLine.arguments
guard a.count >= 4 else { fail(1, "usage: visionmask in out mode [x y w h] [px py]") }
let inURL = URL(fileURLWithPath: a[1])
let outURL = URL(fileURLWithPath: a[2])
let mode = a[3]
let nums = a.dropFirst(4).compactMap { Double($0) }

guard let src = CGImageSourceCreateWithURL(inURL as CFURL, nil),
  let full = CGImageSourceCreateImageAtIndex(src, 0, nil)
else { fail(1, "не открыть картинку") }

var rect = CGRect(x: 0, y: 0, width: full.width, height: full.height)
if nums.count >= 4, nums[2] > 0, nums[3] > 0 {
  rect = CGRect(x: nums[0], y: nums[1], width: nums[2], height: nums[3]).integral
    .intersection(rect)
}
guard let img = full.cropping(to: rect) else { fail(1, "пустая область") }
var point: CGPoint? = nil
if nums.count >= 6 { point = CGPoint(x: nums[4] - rect.minX, y: nums[5] - rect.minY) }

let handler = VNImageRequestHandler(cgImage: img, options: [:])
var obs: VNInstanceMaskObservation?
do {
  if mode == "person" {
    let r = VNGeneratePersonInstanceMaskRequest()
    try handler.perform([r])
    obs = r.results?.first
  } else {
    let r = VNGenerateForegroundInstanceMaskRequest()
    try handler.perform([r])
    obs = r.results?.first
  }
} catch {
  fail(2, "Vision: \(error.localizedDescription)")
}
guard let o = obs, !o.allInstances.isEmpty else { fail(3, "объектов не найдено") }

var picked = o.allInstances
if let p = point {
  // instanceMask — карта номеров объектов в своём разрешении, строки сверху вниз
  let lab = o.instanceMask
  CVPixelBufferLockBaseAddress(lab, .readOnly)
  let w = CVPixelBufferGetWidth(lab), h = CVPixelBufferGetHeight(lab)
  let row = CVPixelBufferGetBytesPerRow(lab)
  let base = CVPixelBufferGetBaseAddress(lab)!.assumingMemoryBound(to: UInt8.self)
  let px = min(w - 1, max(0, Int(p.x / CGFloat(img.width) * CGFloat(w))))
  let py = min(h - 1, max(0, Int(p.y / CGFloat(img.height) * CGFloat(h))))
  // точка может попасть на шов маски — ищем ближайший объект в радиусе пары пикселей
  var label = 0
  search: for r in 0...3 {
    for dy in -r...r {
      for dx in -r...r {
        let x = px + dx, y = py + dy
        if x < 0 || y < 0 || x >= w || y >= h { continue }
        let v = Int(base[y * row + x])
        if v > 0 { label = v; break search }
      }
    }
  }
  CVPixelBufferUnlockBaseAddress(lab, .readOnly)
  if label == 0 { fail(3, "под точкой фон") }
  picked = IndexSet(integer: label)
}

let buf: CVPixelBuffer
do {
  buf = try o.generateScaledMaskForImage(forInstances: picked, from: handler)
} catch {
  fail(2, "маска: \(error.localizedDescription)")
}
var mask = CIImage(cvPixelBuffer: buf)
let sx = CGFloat(img.width) / mask.extent.width
let sy = CGFloat(img.height) / mask.extent.height
if abs(sx - 1) > 0.001 || abs(sy - 1) > 0.001 {
  mask = mask.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
}
let ctx = CIContext()
do {
  try ctx.writePNGRepresentation(
    of: mask, to: outURL, format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
} catch {
  fail(2, "запись: \(error.localizedDescription)")
}
print("{\"instances\": \(o.allInstances.count), \"picked\": [\(picked.map(String.init).joined(separator: ","))], \"x\": \(Int(rect.minX)), \"y\": \(Int(rect.minY)), \"w\": \(img.width), \"h\": \(img.height)}")
