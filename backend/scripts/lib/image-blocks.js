/**
 * 考選部 PDF 的圖片區塊合併。
 *
 * 同一張插圖常被存成**一疊等寬橫條**（pt 115020 #76 的義肢圖是 18 條、每條
 * 只有 22pt 高）。一條切一張就會得到一疊碎片；更糟的是，很多工具會先用
 * 「高度太小的是小圖示／印章」把它們整批濾掉，於是整張圖憑空消失。
 *
 * ⚠️ 合併一定要在**尺寸過濾之前**做（project_fragmented_figures 的教訓）。
 *
 * 原本只住在 extract-images-v3.js 裡，但那支頂端設了
 * NODE_TLS_REJECT_UNAUTHORIZED='0'，別的腳本一 require 就會把 TLS 驗證
 * 一起關掉，所以把純計算的部分抽到這裡共用。
 */
const MERGE_VGAP = 3      // pt，條與條之間允許的垂直間隙
const MERGE_HOVERLAP = 0.6 // 水平重疊比例下限（相對於較窄的一張）

function hOverlapRatio(a, b) {
  const lo = Math.max(a.x, b.x)
  const hi = Math.min(a.x + a.w, b.x + b.w)
  const ov = hi - lo
  if (ov <= 0) return 0
  return ov / Math.min(a.w, b.w)
}

/** @param {{x:number,y:number,w:number,h:number}[]} bboxes */
function mergeImageBlocks(bboxes) {
  const sorted = [...bboxes].sort((p, q) => p.y - q.y || p.x - q.x)
  const out = []
  for (const bb of sorted) {
    const last = out[out.length - 1]
    if (last) {
      const gap = bb.y - (last.y + last.h)
      if (gap <= MERGE_VGAP && hOverlapRatio(last, bb) >= MERGE_HOVERLAP) {
        const x0 = Math.min(last.x, bb.x), y0 = Math.min(last.y, bb.y)
        const x1 = Math.max(last.x + last.w, bb.x + bb.w)
        const y1 = Math.max(last.y + last.h, bb.y + bb.h)
        last.x = x0; last.y = y0; last.w = x1 - x0; last.h = y1 - y0
        last.parts += 1
        continue
      }
    }
    out.push({ x: bb.x, y: bb.y, w: bb.w, h: bb.h, parts: 1 })
  }
  return out
}

module.exports = { mergeImageBlocks, hOverlapRatio, MERGE_VGAP, MERGE_HOVERLAP }
