#!/usr/bin/env node
/**
 * Image extractor v3 — mupdf-based.
 *
 * Uses mupdf's StructuredText('preserve-images') to get text blocks and image
 * blocks with correct bounding boxes in a single pass. Renders each page to
 * a pixmap at 2x scale, then crops each image bbox and saves as WebP.
 *
 * Why re-render instead of extracting raw image bytes: mupdf gives us the
 * true on-page appearance (including any overlays/clipping), and bypasses
 * the need to handle every possible PDF image kind.
 *
 * Coordinates: mupdf uses top-left origin (y increases downward).
 */

const fs = require('fs')
const path = require('path')
const https = require('https')
const sharp = require('sharp')

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
const BASE = 'https://wwwq.moex.gov.tw/exam/wHandExamQandA_File.ashx'
const PDF_CACHE = path.join(__dirname, '..', '_tmp', 'pdf-cache')
const IMG_OUT = path.join(__dirname, '..', '..', 'frontend', 'public', 'question-images')
const RENDER_SCALE = 2
const MIN_IMG_DIM = 30 // skip decoratives smaller than this (in PDF points)
const MARGIN = 2 // bbox padding in PDF points to avoid cropping edge pixels

fs.mkdirSync(PDF_CACHE, { recursive: true })
fs.mkdirSync(IMG_OUT, { recursive: true })

// ─── PDF download (cached) ───
function fetchPdf(url, retries = 2) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      rejectUnauthorized: false, timeout: 25000,
      headers: { 'User-Agent': UA, 'Accept': 'application/pdf,*/*', 'Referer': 'https://wwwq.moex.gov.tw/exam/wFrmExamQandASearch.aspx' },
    }, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        const loc = res.headers.location
        if (!loc || !loc.startsWith('http')) { res.resume(); return reject(new Error('bad redirect')) }
        return fetchPdf(loc, retries).then(resolve, reject)
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)) }
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    })
    req.on('error', e => retries > 0 ? setTimeout(() => fetchPdf(url, retries - 1).then(resolve, reject), 1000) : reject(e))
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')) })
  })
}
async function cachedPdf(exam, code, c, s) {
  const key = `${exam}_${code}_c${c}_s${s}.pdf`
  const p = path.join(PDF_CACHE, key)
  if (fs.existsSync(p) && fs.statSync(p).size > 1000) return fs.readFileSync(p)
  const url = `${BASE}?t=Q&code=${code}&c=${c}&s=${s}&q=1`
  const buf = await fetchPdf(url)
  fs.writeFileSync(p, buf)
  return buf
}

// ─── Merge striped image blocks ───────────────────────────────────────────
/*
 * ⚠️ 考選部的 PDF 常把**一張插圖存成一疊等寬的橫向長條**（115 年整批如此，
 * 但 100 年起就零星出現）。mupdf 的 StructuredText 忠實地把每一條當成一個
 * image block 回報，原本的程式就一條切一張 webp —— 於是一張 ASIA 皮節圖
 * 變成 16 張看不懂的碎片（pt 115090 卷一 #55）。
 *
 * 更隱蔽的是下面 MIN_IMG_DIM 的尺寸過濾：條高 11pt 的那種（pt 115090 卷一
 * 第 10 頁有 45 條）會被**整張丟掉**，題目最後一張圖都沒有，而且沒有任何
 * 錯誤訊息。所以合併一定要發生在尺寸過濾**之前**。
 *
 * 判準刻意收緊，寧可漏合併也不要把兩張不相干的圖黏在一起：
 *   - 水平方向要重疊到較窄那張的 60% 以上（同一疊條紋 x/w 幾乎完全相同）
 *   - 垂直間隙 <= 3pt（同一疊是首尾相接的；真正分開的兩張圖間隙都 >100pt）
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

// ─── Extract per-PDF positions via mupdf ───
// Returns: [{pageNum, anchors: [{num, y, x}], images: [{bbox}]}]
async function extractPositions(pdfBuffer, { merge = true } = {}) {
  const mupdf = await import('mupdf')
  const doc = mupdf.Document.openDocument(new Uint8Array(pdfBuffer), 'application/pdf')
  const n = doc.countPages()
  const pages = []
  for (let i = 0; i < n; i++) {
    const pg = doc.loadPage(i)
    const st = pg.toStructuredText('preserve-images')
    const parsed = JSON.parse(st.asJSON())
    const anchors = []
    for (const b of parsed.blocks) {
      if (b.type !== 'text') continue
      for (const ln of (b.lines || [])) {
        const txt = (ln.text || '').trim()
        const m = txt.match(/^(\d{1,3})[.．、]\s*(.*)/)
        if (!m) continue
        const num = parseInt(m[1], 10)
        if (num < 1 || num > 120) continue
        // Skip if what follows looks like a section header, e.g. "1.第一題組"
        const after = m[2]
        if (!after || after.length < 2) continue
        // text 留著給下游做「這份 PDF 對應哪一卷」的題幹命中率驗證
        anchors.push({ num, y: ln.bbox.y, x: ln.bbox.x, text: after })
      }
    }
    anchors.sort((a, b) => a.y - b.y || a.x - b.x)
    // Dedupe: if the same num appears multiple times on a page (e.g. "1." in
    // both an anchor and an option somewhere), keep the earliest (smallest y)
    // which is typically the real question header.
    const dedup = new Map()
    for (const a of anchors) {
      if (!dedup.has(a.num)) dedup.set(a.num, a)
    }
    const uniqAnchors = [...dedup.values()].sort((a, b) => a.y - b.y)

    // 先合併條紋、再套尺寸過濾 —— 順序顛倒會把細條圖整張丟掉（見上方註解）
    // merge:false 只給稽核工具用，用來重現「合併還沒寫出來之前」切出來的圖，
    // 好拿去跟站上的舊檔逐位元組比對；正常抽圖一律要合併。
    const rawBoxes = parsed.blocks.filter(b => b.type === 'image').map(b => b.bbox)
    const images = []
    for (const bb of (merge ? mergeImageBlocks(rawBoxes) : rawBoxes.map(b => ({ ...b, parts: 1 })))) {
      if (bb.w < MIN_IMG_DIM || bb.h < MIN_IMG_DIM) continue
      images.push({ bbox: bb, parts: bb.parts })
    }
    pages.push({ pageNum: i + 1, width: parsed.blocks[0]?.bbox?.w, anchors: uniqAnchors, images, mupdfPage: pg })
  }
  return { doc, pages, mupdf }
}

// Match each image to the closest question anchor above it (same page), or
// fall through to the last question of the previous page.
function matchImageToQuestion(img, page, prevPages) {
  const imgTop = img.bbox.y
  const above = page.anchors.filter(a => a.y <= imgTop + 5).sort((a, b) => b.y - a.y)
  if (above.length) return above[0].num
  // Fall through: use the max question num seen on any previous page
  for (let i = prevPages.length - 1; i >= 0; i--) {
    const p = prevPages[i]
    if (p.anchors.length) return Math.max(...p.anchors.map(a => a.num))
  }
  return null
}

// ─── Render a mupdf page + crop image bbox → webp ───
async function cropImage(mupdf, page, bbox, outPath) {
  const m = mupdf.Matrix.scale(RENDER_SCALE, RENDER_SCALE)
  const pixmap = page.toPixmap(m, mupdf.ColorSpace.DeviceRGB, false)
  const png = Buffer.from(pixmap.asPNG())
  const pw = pixmap.getWidth()
  const ph = pixmap.getHeight()
  const left = Math.max(0, Math.floor((bbox.x - MARGIN) * RENDER_SCALE))
  const top = Math.max(0, Math.floor((bbox.y - MARGIN) * RENDER_SCALE))
  const right = Math.min(pw, Math.ceil((bbox.x + bbox.w + MARGIN) * RENDER_SCALE))
  const bottom = Math.min(ph, Math.ceil((bbox.y + bbox.h + MARGIN) * RENDER_SCALE))
  const width = right - left
  const height = bottom - top
  if (width < 10 || height < 10) return false

  /*
   * ⚠️ .extract() 和 .trim() 不能串在同一條 sharp pipeline 上。
   * trim 會拿**原圖**（整頁）去算要去掉的白邊，然後那個位移又套回 extract，
   * 結果切出來的是「往頁面下方位移約一個頁邊距」的窗口 —— 尺寸看起來對，
   * 內容卻整個偏掉：圖的上半被切掉、下面多出下一段的文字。
   * 這支是全站主力切圖工具，所以它切出來的圖**全部**都帶著這個位移，
   * 一路被當成「圖裁太緊」一題一題手工補（見 [[project_figure_label_markers]]）。
   * 兩段式才正確：先 extract 落地成 buffer，再對那張 buffer 做 trim。
   * （同類陷阱見 [[reference_sharp_stats_trap]]：stats() 也不吃 extract()）
   */
  try {
    const cut = await sharp(png).extract({ left, top, width, height }).png().toBuffer()
    await sharp(cut)
      .trim({
        lineArt: false,
        threshold: 10
      })
      .webp({ quality: 82 })
      .toFile(outPath)
  } catch {
    // trim() can throw if the cropped region is entirely white/transparent;
    // fall back to saving without trim
    try {
      await sharp(png)
        .extract({ left, top, width, height })
        .webp({ quality: 82 })
        .toFile(outPath)
    } catch {
      return false
    }
  }
  return true
}

// ─── Main: extract one PDF → write images + return mapping ───
// Returns: { [paperIdx]: { [questionNum]: ['/question-images/...', ...] } }
async function extractPaper({ exam, code, c, s, paperIdx, dryRun }) {
  const buf = await cachedPdf(exam, code, c, s)
  if (buf.length < 2000) return {}
  const { doc, pages, mupdf } = await extractPositions(buf)
  const mapping = {}
  const perQuestionCounter = new Map()
  try {
    for (let pi = 0; pi < pages.length; pi++) {
      const page = pages[pi]
      const prev = pages.slice(0, pi)
      for (const img of page.images) {
        const num = matchImageToQuestion(img, page, prev)
        if (num == null) continue
        const key = `${num}`
        const idx = perQuestionCounter.get(key) || 0
        perQuestionCounter.set(key, idx + 1)
        const fname = `${exam}_${code}_p${paperIdx}_${num}_${idx}.webp`
        const outPath = path.join(IMG_OUT, fname)
        if (!dryRun) {
          const ok = await cropImage(mupdf, page.mupdfPage, img.bbox, outPath)
          if (!ok) continue
        }
        if (!mapping[num]) mapping[num] = []
        mapping[num].push('/question-images/' + fname)
      }
    }
  } finally {
    for (const p of pages) { try { p.mupdfPage.destroy?.() } catch {} }
    try { doc.destroy?.() } catch {}
  }
  return mapping
}

// ─── Per-session driver ───
// session = { exam, code, papers: [{ c, s }] }
// returns { paperIdx: { num: [urls] } } keyed 0..n-1
async function extractSession(session, { dryRun = false } = {}) {
  const result = {}
  for (let i = 0; i < session.papers.length; i++) {
    const p = session.papers[i]
    console.log(`  paper ${i+1}: c=${p.c} s=${p.s}`)
    try {
      const mapping = await extractPaper({
        exam: session.exam, code: session.code,
        c: p.c, s: p.s, paperIdx: i, dryRun,
      })
      result[i] = mapping
      const total = Object.values(mapping).reduce((a, b) => a + b.length, 0)
      console.log(`    extracted ${total} images across ${Object.keys(mapping).length} questions`)
    } catch (e) {
      console.error(`    error: ${e.message}`)
      result[i] = {}
    }
  }
  return result
}

// ─── Test harness ───
if (require.main === module) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')

  ;(async () => {
    // Test on dental2 110020 (the session we know has images)
    const test = {
      exam: 'dental2', code: '110020',
      papers: [
        { c: '304', s: '33' },
        { c: '304', s: '44' },
        { c: '304', s: '55' },
        { c: '304', s: '66' },
      ],
    }
    console.log(`=== ${test.exam} ${test.code} ===`)
    const r = await extractSession(test, { dryRun })
    console.log('\nFinal mapping:')
    for (const [pi, pm] of Object.entries(r)) {
      console.log(` paper ${pi}:`)
      const keys = Object.keys(pm).map(Number).sort((a, b) => a - b)
      for (const k of keys) console.log(`  Q${k}:`, pm[k])
    }
  })().catch(e => { console.error(e); process.exit(1) })
}

module.exports = { extractSession, extractPaper, extractPositions, mergeImageBlocks, cropImage, cachedPdf, matchImageToQuestion }
