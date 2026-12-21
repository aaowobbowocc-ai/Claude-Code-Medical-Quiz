#!/usr/bin/env node
/**
 * medlab 含圖題圖片整批重建
 *
 * 背景：questions-medlab.json 內 380 題含 images，但圖片連結大範圍錯亂
 *（指到別題的圖、甚至指到 PDF 純文字裁切）。原因是舊抓圖腳本的題↔圖
 * 連結邏輯壞掉。本腳本從考選部原始 PDF 以座標式重新定位每題的圖。
 *
 * 兩種圖：
 *   A. 點陣圖（顯微照片/超音波/電泳膠）— preserve-images 取得 image 物件
 *   B. 向量圖（心電圖等）— PDF 內無 image 物件，靠「題內最大文字空隙」偵測，
 *      渲染該band後用 sharp.trim() 去白邊收緊
 *
 * 用法：
 *   node scripts/_rebuild-medlab-images.js index           # 重建 PDF 索引
 *   node scripts/_rebuild-medlab-images.js dry [examcode]   # 試跑（不寫檔），列覆蓋率
 *   node scripts/_rebuild-medlab-images.js run [examcode]   # 正式跑：抓圖 + 回寫 json
 */
const fs = require('fs')
const path = require('path')
const sharp = require('sharp')
const { atomicWriteJson } = require('./lib/atomic-write')

const ROOT = path.join(__dirname, '..')
const PDF_DIR = path.join(ROOT, '_tmp', 'pdf-cache')
const PDF_INDEX = path.join(ROOT, '_tmp', '_medlab-pdf-index.json')
const QJSON = path.join(ROOT, 'questions-medlab.json')
const IMG_OUT = path.join(ROOT, '..', 'frontend', 'public', 'question-images')
const SCALE = 3
const GAP_MIN = 50          // 向量圖：題內文字空隙 ≥ 此值(pt) 才視為圖
const MIN_OUT_PX = 90       // 裁切後最小邊長(px)，太小視為雜訊丟棄

const SUBJ_CODE = {
  '臨床生理學與病理學': 'physio',
  '臨床血液學與血庫學': 'blood',
  '醫學分子檢驗學與臨床鏡檢學': 'molmicro',
  '微生物學與臨床微生物學': 'micro',
  '生物化學與臨床生化學': 'biochem',
  '臨床血清免疫學與臨床病毒學': 'immuno',
}
// 科目別名 → 正規科目名（舊年份 100-102 科目名與現行不同）
const SUBJ_ALIASES = [
  ['臨床生理學與病理學', '臨床生理學與病理學'],
  ['臨床血液學與血庫學', '臨床血液學與血庫學'],
  ['臨床血液學與血庫', '臨床血液學與血庫學'],   // 標頭亂碼截斷（缺「學」）的容錯
  ['醫學分子檢驗學與臨床鏡檢學', '醫學分子檢驗學與臨床鏡檢學'],
  ['臨床鏡檢學', '醫學分子檢驗學與臨床鏡檢學'],        // 舊名
  ['微生物學與臨床微生物學', '微生物學與臨床微生物學'],
  ['微生物學及臨床微生物學', '微生物學與臨床微生物學'],  // 舊名（及）
  ['生物化學與臨床生化學', '生物化學與臨床生化學'],
  ['臨床血清免疫學與臨床病毒學', '臨床血清免疫學與臨床病毒學'],
]
function subjKey(subject) {
  if (!subject) return null
  // NFKC 正規化 — PDF 字型常用 CJK 相容表意字，碼位不同會比對失敗
  const s = String(subject).normalize('NFKC')
  for (const [alias, canon] of SUBJ_ALIASES) {
    if (s.includes(alias)) return canon
  }
  return null
}

// 合併重疊/相鄰的點陣圖塊（處理掃描線碎片 + 多段拼接圖）
function mergeImageBlocks(blocks) {
  let boxes = blocks.filter(b => b.type === 'image').map(b => ({
    x0: b.bbox.x, y0: b.bbox.y, x1: b.bbox.x + b.bbox.w, y1: b.bbox.y + b.bbox.h,
  }))
  let changed = true
  while (changed) {
    changed = false
    outer:
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j]
        const xOverlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > -8
        const yGap = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1)
        if (xOverlap && yGap < 12) {
          a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0)
          a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1)
          boxes.splice(j, 1); changed = true; break outer
        }
      }
    }
  }
  return boxes.filter(g => (g.x1 - g.x0) > 38 && (g.y1 - g.y0) > 22)
            .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)
}

// 抽一份 PDF：回傳 { [題號]: { raster: [webpBuf...], vector: webpBuf|null } }
//
// withLegacyVector：另外用**舊的錯誤寫法**（extract 與 trim 串同一條 pipeline）
// 再切一次向量圖，放在 vectorLegacy。只給稽核／重切工具拿去跟磁碟上的舊檔
// 逐位元組比對用——比中就證明那個檔案是這份 PDF、這一題、這個 band 用壞寫法
// 切出來的。正常抽圖不要開。
/*
 * 這塊裁切裡到底有沒有東西。尺寸閘擋不住「整片白」—— 一條 400x300 的空白
 * band 尺寸完全合格，照樣會被寫成一張圖（102030 #25 就是這樣跑出一張空白）。
 * 直接在**已經產生好的 buffer** 上算，不要串在 extract 後面：
 * sharp 的 stats() 不吃前面的 extract()，會拿整頁去算（見 reference_sharp_stats_trap）。
 */
async function hasInk(buf) {
  try {
    const { data, info } = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true })
    let dark = 0
    for (let i = 0; i < data.length; i++) if (data[i] < 220) dark++
    return dark / (info.width * info.height) >= 0.003
  } catch { return false }
}

async function extractPdfImages(pdfPath, mupdf, { withLegacyVector = false } = {}) {
  const doc = mupdf.Document.openDocument(new Uint8Array(fs.readFileSync(pdfPath)), 'application/pdf')
  const byQ = {}
  const ensure = n => (byQ[n] = byQ[n] || { raster: [], vector: null })
  let lastQ = null

  // 預掃：判定 PDF 是新格式（題號「12.」）或舊格式（題號自成一行純數字）。
  // 只有舊格式才啟用「左欄純數字」題號偵測 — 否則科學記號 10⁹ 的「10」
  // 之類會被誤判成題號、搶走圖片歸屬。
  const sts = []
  let dotCount = 0
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-images').asJSON())
    sts.push(st)
    for (const b of (st.blocks || [])) {
      if (b.type !== 'text') continue
      for (const l of (b.lines || [])) {
        if (/^\d{1,3}\s*[.．、]/.test((l.text || '').trim())) dotCount++
      }
    }
  }
  const oldFormat = dotCount < 20

  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p)
    const bounds = page.getBounds()
    const pageW = bounds[2], pageBottom = bounds[3]
    const st = sts[p]
    const blocks = st.blocks || []

    // 題號行
    const qlines = []
    const textIv = []   // 所有文字行 y 區間
    for (const b of blocks) {
      if (b.type !== 'text') continue
      for (const l of (b.lines || [])) {
        const y0 = l.bbox.y, y1 = l.bbox.y + l.bbox.h
        const t = (l.text || '').trim()
        // 第 3、4 格是給寬鬆版判「這行是不是圖內標籤」用的，嚴格版只看前兩格
        textIv.push([y0, y1, t, l.bbox.w])
        // 新格式「12.題幹」；舊格式（100-102 年）題號自成一行純數字、
        // 位於左欄（x<68），題幹在右側另一行。
        let m = t.match(/^(\d{1,3})\s*[.．、]/)
        if (!m && oldFormat && l.bbox.x < 68) m = t.match(/^(\d{1,3})$/)
        if (m) { const n = parseInt(m[1]); if (n >= 1 && n <= 200) qlines.push({ n, y: y0, y1 }) }
      }
    }
    qlines.sort((a, b) => a.y - b.y)
    textIv.sort((a, b) => a[0] - b[0])

    const rasters = mergeImageBlocks(blocks)
    const needRender = rasters.length > 0 || qlines.length > 0
    let png = null, pngW = 0, pngH = 0
    if (needRender) {
      const pix = page.toPixmap(mupdf.Matrix.scale(SCALE, SCALE), mupdf.ColorSpace.DeviceRGB, false)
      png = Buffer.from(pix.asPNG())
      const m = await sharp(png).metadata()
      pngW = m.width; pngH = m.height
    }
    // 夾限裁切框到實際 png 範圍 — 圖塊 bbox 可能溢出頁緣，未夾限會讓
    // sharp 拋 "bad extract area" 而整份 PDF 解析失敗。
    const clampCrop = (c) => {
      const left = Math.max(0, Math.min(c.left, pngW - 2))
      const top = Math.max(0, Math.min(c.top, pngH - 2))
      return { left, top,
        width: Math.max(1, Math.min(c.width, pngW - left)),
        height: Math.max(1, Math.min(c.height, pngH - top)) }
    }

    // A. 點陣圖 → 歸題
    for (const g of rasters) {
      let owner = null
      for (const q of qlines) { if (q.y < g.y0 + 6) owner = q.n; else break }
      if (owner == null) owner = lastQ
      if (owner == null) continue
      const M = 4
      const crop = clampCrop({
        left: Math.round((g.x0 - M) * SCALE),
        top: Math.round((g.y0 - M) * SCALE),
        width: Math.round((g.x1 - g.x0 + 2 * M) * SCALE),
        height: Math.round((g.y1 - g.y0 + 2 * M) * SCALE),
      })
      try {
        const buf = await sharp(png).extract(crop).webp({ quality: 88 }).toBuffer()
        ensure(owner).raster.push(buf)
      } catch (e) { /* 單張裁切失敗 → 略過，不影響整份 PDF */ }
    }

    // B. 向量圖 → 每題找題內最大文字空隙
    //
    // ⚠️ 用「完全沒有文字」當圖的訊號，碰到**有標註的向量圖就整個失效**：
    // 流式細胞儀散布圖上印著 CD45／Log SSC／1~5 的指標，counting chamber
    // 上印著 A B C D，這些都是 text line，會把空隙切成一截一截全部小於
    // GAP_MIN，於是整張圖消失而且不留任何訊息（101030#70、102030#24 就是
    // 這樣漏掉的）。
    // 作法：嚴格版找不到時，再用寬鬆版重找一次 —— 寬鬆版把「又短又窄」的
    // 行（圖內標籤長這樣）排除在文字之外。只在嚴格版落空時啟用，正常題不受影響。
    const isLabel = ([, , txt, w]) => txt.length <= 8 && w < pageW * 0.22
    for (let i = 0; i < qlines.length; i++) {
      const q = qlines[i]
      const spanBottom = (i + 1 < qlines.length) ? qlines[i + 1].y : pageBottom
      const findGap = (iv) => {
        let prevBottom = q.y1, best = null
        for (const row of iv) {
          const [y0, y1] = row
          if (y0 < q.y1 - 2 || y0 >= spanBottom) continue
          if (y0 - prevBottom > GAP_MIN && (!best || (y0 - prevBottom) > (best.y1 - best.y0))) {
            best = { y0: prevBottom, y1: y0 }
          }
          prevBottom = Math.max(prevBottom, y1)
        }
        if (spanBottom - prevBottom > GAP_MIN &&
            (!best || (spanBottom - prevBottom) > (best.y1 - best.y0))) {
          best = { y0: prevBottom, y1: spanBottom }
        }
        return best
      }
      let bestGap = findGap(textIv), relaxed = false
      if (!bestGap) {
        bestGap = findGap(textIv.filter(r => !isLabel(r)))
        relaxed = true
      }
      /*
       * 寬鬆版會把**選項那一塊**當成圖切下來：選項行「A.2.0」「A.HTLV-1」
       * 又短又窄，正好符合 isLabel，於是被當成圖內標籤濾掉、在選項區開出一個
       * 假空隙。第一次放寬實測 21 張裡有 16 張是這種純文字截圖，而且因為
       * 向量圖的優先序高過承上題沿用，它們會**蓋掉本來正確的題組共用圖**。
       *
       * 判準：帶內容的選項標記（A.2.0）一律否決；光禿禿的標記（A. 後面接的是
       * 圖不是字）保留 —— 選項本身就是四張圖的題目靠這個才留得下來。
       * 圖裡的裸標籤（counting chamber 上的 A B C D、散布圖的 CD45）沒有點號，
       * 本來就不會中。
       */
      if (bestGap && relaxed) {
        const inBand = textIv.filter(r => r[0] >= bestGap.y0 - 1 && r[0] < bestGap.y1)
        const optionish = inBand.filter(r => /^[A-Da-d]\s*[.．、)）]\s*\S/.test(r[2])).length
        if (optionish >= 2) continue
      }
      if (!bestGap || !png) continue
      const crop = clampCrop({
        left: Math.round(28 * SCALE),
        top: Math.round((bestGap.y0 - 2) * SCALE),
        width: Math.round((pageW - 56) * SCALE),
        height: Math.round((bestGap.y1 - bestGap.y0 + 4) * SCALE),
      })
      try {
        // ⚠️ extract 要先落地成 buffer，trim 才會對切出來的那塊做；串在同一條
        //    pipeline 上 trim 會拿整頁去算位移，切出來的內容整個偏掉。
        const cut = await sharp(png).extract(crop).png().toBuffer()
        let img = sharp(cut).trim({ threshold: 18 })   // 去白邊收緊到實際圖形
        const buf = await img.webp({ quality: 88 }).toBuffer()
        const meta = await sharp(buf).metadata()
        if (meta.width >= MIN_OUT_PX && meta.height >= MIN_OUT_PX && await hasInk(buf)) {
          ensure(q.n).vector = buf
        }
      } catch { /* 全白 band → trim 失敗，略過 */ }
      /*
       * ⚠️ 這個 catch 的原註解寫「全白 band → trim 失敗」，整整誤導了很久。
       * 真正的原因是上面那段原本寫成 `sharp(png).extract(crop).trim()` 串一條，
       * 而這裡的 crop 幾乎是整頁寬（left=84、width=(pageW-56)*3≈1618）：
       * trim 先把整頁的白邊切掉之後，extract 的座標就超出範圍，每一次都丟
       * `extract_area: bad extract area`，被這個 catch 無聲吞掉。
       * 也就是說**向量圖那條路徑從頭到尾一張都沒產出過**，而且完全沒有訊息。
       * 2026-12-20 改成兩段式才活過來（實測也只多 1 題，medlab 的圖幾乎全是點陣）。
       * 教訓：catch 裡的註解是猜測就不要寫得像結論，至少要把 e.message 印出來。
       */
      // 舊寫法要**獨立**算：它的尺寸閘要用自己的輸出過，而且上面那條
      // 拋例外的 band 不一定會讓它也拋（反之亦然），綁在同一個 try 裡會漏。
      if (withLegacyVector) {
        try {
          const old = await sharp(png).extract(crop).trim({ threshold: 18 }).webp({ quality: 88 }).toBuffer()
          const om = await sharp(old).metadata()
          if (om.width >= MIN_OUT_PX && om.height >= MIN_OUT_PX) ensure(q.n).vectorLegacy = old
        } catch { /* 跟當初一樣，拋了就沒有這張 */ }
      }
    }

    if (qlines.length) lastQ = qlines[qlines.length - 1].n
    if (process.env.DBG) console.error(`  [p${p}] qlines=[${qlines.map(q => q.n).join(',')}] rasters=${rasters.length} imgs=${rasters.map(g => 'y' + Math.round(g.y0)).join(',')}`)
  }
  return byQ
}

function buildPdfMatcher(index) {
  return (examCode, subject) => {
    const want = subjKey(subject)
    const cands = index.filter(r => {
      // 須以 medlab_ 開頭 — 排除 A_medlab_… 等重複/異常前綴檔
      const m = r.file.match(/^medlab_(\d+)_/)
      return m && m[1] === String(examCode)
    })
    const hit = cands.find(r => subjKey(r.subject) === want)
    return hit ? hit.file : null
  }
}

async function main() {
  const cmd = process.argv[2] || 'dry'
  const filterCode = process.argv[3] || null

  if (cmd === 'index') {
    require('child_process').execSync('node ' + path.join(__dirname, '_index-medlab-pdfs.js'),
      { stdio: 'inherit' })
    return
  }

  const mupdf = await import('mupdf')
  const index = JSON.parse(fs.readFileSync(PDF_INDEX, 'utf8'))
  const match = buildPdfMatcher(index)
  const questions = JSON.parse(fs.readFileSync(QJSON, 'utf8'))

  const groups = {}
  for (const q of questions) {
    if (!q.images || !q.images.length) continue
    if (filterCode && String(q.exam_code) !== String(filterCode)) continue
    const key = q.exam_code + '|' + q.subject
    ;(groups[key] = groups[key] || []).push(q)
  }

  const dry = cmd === 'dry'
  let totalQ = 0, matchedQ = 0, gotRaster = 0, gotVector = 0, gotCarry = 0, noPdf = 0, noImg = 0
  const pdfCache = {}
  const updates = []

  for (const key of Object.keys(groups).sort()) {
    const [examCode, subject] = key.split('|')
    const qs = groups[key]
    totalQ += qs.length
    const pdfFile = match(examCode, subject)
    if (!pdfFile) {
      noPdf += qs.length
      console.log(`✗ 無 PDF: ${key}  (${qs.length} 題)`)
      continue
    }
    matchedQ += qs.length
    if (!pdfCache[pdfFile]) {
      try {
        pdfCache[pdfFile] = await extractPdfImages(path.join(PDF_DIR, pdfFile), mupdf)
      } catch (e) {
        console.log(`✗ 解析失敗 ${pdfFile}: ${e.message}`)
        pdfCache[pdfFile] = {}
      }
    }
    const byQ = pdfCache[pdfFile]
    const sc = SUBJ_CODE[subjKey(subject)] || 'x'
    const numsWithImg = Object.keys(byQ).map(Number)
      .filter(k => byQ[k].raster.length || byQ[k].vector).sort((a, b) => a - b)
    let okHere = 0
    for (const q of qs) {
      const hit = byQ[q.number]
      let bufs = null, kind = null
      if (hit && hit.raster.length) { bufs = hit.raster; kind = 'raster' }
      else if (hit && hit.vector)   { bufs = [hit.vector]; kind = 'vector' }
      // 承上題：本題無圖、題幹為「承上題/上圖」→ 沿用題組首題（前一個有圖的題）
      // 「承上題」有很多種寫法。108100 #39/#40 寫的是「此尿沉渣結果…」
      // 「此尿液之外觀…」，一個關鍵詞都沒中，於是整組題被報成找不到圖。
      // 加上「以此/該開頭」與【題組情境】標記 —— 這條只在本題自己沒有圖、
      // 且同頁前面有圖的時候才會用到，誤判的空間很小。
      if (!bufs && /承上題|上圖|如上|前(一)?題|【題組情境】|^\s*[此該]/.test(q.question || '')) {
        let lead = null
        for (const k of numsWithImg) { if (k < q.number) lead = k; else break }
        if (lead != null) {
          const lh = byQ[lead]
          bufs = lh.raster.length ? lh.raster : [lh.vector]
          kind = 'carry'
        }
      }
      if (!bufs) {
        noImg++
        const near = Object.keys(byQ).map(Number).filter(k => Math.abs(k - q.number) <= 4)
          .sort((a, b) => a - b).map(k => `${k}(${byQ[k].raster.length}r${byQ[k].vector ? '+v' : ''})`)
        console.log(`  ⚠ ${key} 第${q.number}題(id ${q.id}) 找不到圖  [附近byQ:${near.join(',') || '空'}]`)
        continue
      }
      if (kind === 'raster') gotRaster++; else if (kind === 'vector') gotVector++; else gotCarry++
      okHere++
      const names = bufs.map((_, i) => `medlab_${examCode}_${sc}_q${q.number}_${i}.webp`)
      updates.push({ id: q.id, names, bufs })
    }
    console.log(`✓ ${key}  PDF=${pdfFile}  ${qs.length}題 → 抓到 ${okHere}`)
  }

  console.log(`\n─── 覆蓋率 ───`)
  console.log(`含圖題總數: ${totalQ}`)
  console.log(`配到 PDF:   ${matchedQ}   無 PDF: ${noPdf}`)
  console.log(`抓到圖:     ${gotRaster + gotVector + gotCarry}（點陣 ${gotRaster} / 向量 ${gotVector} / 承上題沿用 ${gotCarry}）   找不到: ${noImg}`)

  if (dry) { console.log('\n[dry-run] 未寫檔。'); return }

  console.log(`\n寫入 ${updates.length} 題的圖檔…`)
  const idMap = {}
  for (const u of updates) {
    for (let i = 0; i < u.bufs.length; i++) {
      fs.writeFileSync(path.join(IMG_OUT, u.names[i]), u.bufs[i])
    }
    idMap[u.id] = u.names.map(n => '/question-images/' + n)
  }
  let rewritten = 0
  for (const q of questions) {
    if (idMap[q.id]) { q.images = idMap[q.id]; rewritten++ }
  }
  /*
   * ⚠️ 原本是 JSON.stringify(questions, null, 1) —— 題庫檔是 indent 2，
   * 用 1 寫回去會把整個 25,000 行的檔案重排一遍，14 題的改動淹沒在整檔 diff 裡，
   * 根本沒辦法照 procedure_verify_before_commit 去看新舊並排。
   * 改走 lib/atomic-write：固定 indent 2、保留結尾換行、先寫 .tmp 再 rename
   * （中途當掉不會留半個壞掉的題庫）。
   */
  atomicWriteJson(QJSON, questions)
  console.log(`✓ 完成：寫出圖檔、回寫 ${rewritten} 題 images 欄位`)
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1) })

module.exports = { extractPdfImages, buildPdfMatcher, subjKey, SUBJ_CODE, PDF_DIR, PDF_INDEX, QJSON, IMG_OUT }
