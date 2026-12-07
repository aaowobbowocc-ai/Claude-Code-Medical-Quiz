#!/usr/bin/env node
/**
 * 切學測／分科（大考中心）**選項本身是圖**的題。
 *
 * 跟 crop-option-images-vector.js 的差別有兩個，所以不共用：
 *   1. 卷子來源不同（大考中心 PDF，網址在 scrape-ceec.js 的 REGISTRY，
 *      下載後快取在 _tmp/ceec-pdf），不是考選部的 postback 流程。
 *   2. **五選一**。那支寫死 A-D，學測是 (A)~(E)，而且常排成 3+2 兩列：
 *
 *        (A)            (B)            (C)
 *        [圖]           [圖]           [圖]
 *        (D)            (E)
 *        [圖]           [圖]
 *
 * 選項標記在圖的**左上角**，圖畫在標記下方；最後一列切到下一題題號為止。
 * 切完一律用像素統計驗證：整片接近純白就整題放棄——那代表座標算錯了。
 *
 * ⚠️ 題庫裡這種題常常只有 A-D 四格（第五格整格沒被收進來，見
 *    project_ceec_fifth_option），所以這支會**把選項補成五格**，
 *    而不是假設題庫既有的格數是對的。
 *
 *   node scripts/crop-option-images-ceec.js --exam gsat --show
 *   node scripts/crop-option-images-ceec.js --exam gsat --apply
 */
const fs = require('fs')
const path = require('path')
const https = require('https')
const sharp = require('sharp')
sharp.cache(false)
const { REGISTRY, BASE } = require('./scrape-ceec')

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d }
const EXAM = arg('--exam', 'gsat')
const APPLY = process.argv.includes('--apply')
const SHOW = process.argv.includes('--show')
const BK = path.join(__dirname, '..')
const OUT = path.join(BK, '..', 'frontend', 'public', 'question-images')
const CACHE = path.join(BK, '_tmp', 'ceec-pdf')
const SCALE = 3
const LETTERS = 'ABCDE'
const MIN_H = 36          // 一格至少要這麼高才塞得下圖
const ROW_TOL = 10        // 同一列的標記 y 容差

// 題庫的中文科目名 → REGISTRY 的 tag（跟 extract-ceec-figures.js 同一套）
const SUBJ = {
  國文: 'zh', 英文: 'en', 社會: 'social', 自然: 'science',
  歷史: 'history', 地理: 'geography', 公民: 'civics', 公民與社會: 'civics',
  物理: 'physics', 化學: 'chemistry', 生物: 'biology', 數學甲: 'mathA', 數學乙: 'mathB',
}

const OPT_MARK = /^\(([A-E])\)/
const numOf = (t, x) => {
  if (x >= 140) return null
  const m = /^\s*(\d{1,3})\s*[.．、]/.exec(t)
  if (!m) return null
  const n = Number(m[1])
  return n >= 1 ? n : null
}

const get = (url) => new Promise((res, rej) => {
  https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 120000 }, r => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
      r.resume(); return res(get(new URL(r.headers.location, url).href))
    }
    if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)) }
    const cs = []; r.on('data', c => cs.push(c)); r.on('end', () => res(Buffer.concat(cs)))
  }).on('error', rej)
})

async function pdfFor(exam, year, tag) {
  fs.mkdirSync(CACHE, { recursive: true })
  const fp = path.join(CACHE, `${exam}_${year}_${tag}.pdf`)
  if (fs.existsSync(fp)) return fs.readFileSync(fp)
  const rel = REGISTRY[exam]?.years?.[String(year)]?.[tag]?.q
  if (!rel) return null
  const buf = await get(BASE + rel)
  fs.writeFileSync(fp, buf)
  return buf
}

;(async () => {
  const mupdf = await import('mupdf')
  fs.mkdirSync(OUT, { recursive: true })
  const FILE = path.join(BK, REGISTRY[EXAM].outputFile)
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  const arr = raw.questions || raw
  const targets = arr.filter(q => q.incomplete === 'image_options' && !q.option_images)
  if (!targets.length) { console.log('沒有待處理的題'); return }

  let done = 0, skipped = 0
  for (const q of targets) {
    const year = String(q.exam_code || '').replace(/^\D+/, '') || String(q.roc_year)
    const tag = SUBJ[q.subject]
    const label = `${EXAM} ${year} ${q.subject} #${q.number}`
    if (!tag) { console.log(`  ✖ ${label}: 不認得科目`); skipped++; continue }
    let buf = null
    try { buf = await pdfFor(EXAM, year, tag) } catch (e) { console.log(`  ✖ ${label}: 取卷失敗 ${e.message}`) }
    if (!buf) { skipped++; continue }

    const doc = mupdf.Document.openDocument(new Uint8Array(buf), 'application/pdf')
    let hit = null
    for (let p = 0; p < doc.countPages() && !hit; p++) {
      const pg = doc.loadPage(p)
      const st = JSON.parse(pg.toStructuredText('preserve-images').asJSON())
      const lines = []
      for (const b of st.blocks || []) {
        if (b.type === 'image') continue
        for (const l of b.lines || []) {
          const t = String(l.text || '').trim()
          if (t) lines.push({ y: l.bbox.y, x: l.bbox.x, h: l.bbox.h, w: l.bbox.w, t })
        }
      }
      lines.sort((a, b) => a.y - b.y || a.x - b.x)
      const i = lines.findIndex(l => numOf(l.t, l.x) === Number(q.number))
      if (i >= 0) hit = { p, pg, lines, i, bb: pg.getBounds() }
    }
    if (!hit) { console.log(`  ✖ ${label}: 卷上找不到題號`); skipped++; continue }

    // 收標記（每個字母取第一次出現），下一題題號就停
    const { lines, i, bb, pg } = hit
    const seen = new Map()
    let qEnd = bb[3]
    for (let k = i + 1; k < lines.length; k++) {
      const l = lines[k]
      if (numOf(l.t, l.x) !== null && seen.size) { qEnd = l.y - 2; break }
      const m = OPT_MARK.exec(l.t)
      if (m && !seen.has(m[1])) seen.set(m[1], { y: l.y, x: l.x, h: l.h, w: l.w })
    }
    const marks = []
    for (const L of LETTERS) if (seen.has(L)) marks.push({ L, ...seen.get(L) })
    if (marks.length < 4) { console.log(`  ✖ ${label}: 只找到 ${marks.length} 個選項標記`); skipped++; continue }

    // 分列（3+2 或 1×5…），同列依 x 排
    const rows = []
    for (const m of marks) {
      const last = rows[rows.length - 1]
      if (last && Math.abs(last.y - m.y) <= ROW_TOL) last.items.push(m)
      else rows.push({ y: m.y, items: [m] })
    }
    for (const r of rows) r.items.sort((a, b) => a.x - b.x)

    const px = pg.toPixmap(mupdf.Matrix.scale(SCALE, SCALE), mupdf.ColorSpace.DeviceRGB, false, true)
    const png = Buffer.from(px.asPNG())
    const meta = await sharp(png).metadata()

    const paths = {}, pending = []
    let bad = false
    for (let ri = 0; ri < rows.length && !bad; ri++) {
      const row = rows[ri], nextRow = rows[ri + 1]
      for (let ci = 0; ci < row.items.length; ci++) {
        const cur = row.items[ci]
        const top = cur.y + cur.h + 1               // 圖畫在標記底下
        const bottom = nextRow ? nextRow.y - 2 : qEnd
        if (bottom - top < MIN_H) { console.log(`  ✖ ${label} ${cur.L}: 整格只有 ${Math.round(bottom - top)}pt`); bad = true; break }
        // 欄界：左界是標記本身，右界是同列下一個標記（最後一欄用等欄距推）
        const pitch = row.items.length > 1 ? row.items[1].x - row.items[0].x : bb[2]
        const right = row.items[ci + 1]
        const x0 = Math.max(0, Math.round((cur.x - 4) * SCALE))
        const x1 = Math.min(meta.width, Math.round(((right ? right.x : cur.x + pitch) - 3) * SCALE))
        const y0 = Math.max(0, Math.round(top * SCALE))
        const y1 = Math.min(meta.height, Math.round(bottom * SCALE))
        if (x1 - x0 < 30 || y1 - y0 < 30) { console.log(`  ✖ ${label} ${cur.L}: 框算出來太小`); bad = true; break }
        try {
          // sharp 的 stats() 不吃前面的 extract，要先落成 buffer 再量；
          // extract 也不能跟 trim 串在同一條 pipeline（見 reference_sharp_stats_trap）
          const region = await sharp(png).extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 }).png().toBuffer()
          const st = await sharp(region).stats()
          if (st.channels.every(c => c.stdev < 3)) { console.log(`  ✖ ${label} ${cur.L}: 切到的範圍整片空白`); bad = true; break }
          const cut = await sharp(region).trim().webp({ quality: 88 }).toBuffer()
          // 學測的 id 本身就以 exam 開頭（gsat_100_science_029），不要再前綴一次
          const stem = String(q.id).startsWith(EXAM + '_') ? String(q.id) : `${EXAM}_${q.id}`
          const name = `${stem}_opt${cur.L}.webp`
          pending.push({ name, cut })
          paths[cur.L] = '/question-images/' + name
        } catch (e) { console.log(`  ✖ ${label} ${cur.L}: ${e.message}`); bad = true; break }
      }
    }
    if (bad) { skipped++; continue }

    console.log(`  ✔ ${label} → ${pending.length} 張選項圖（${Object.keys(paths).join('')}）`)
    if (SHOW) console.log(`      ${String(q.question).slice(0, 60)}`)
    if (APPLY) {
      // ⚠️ 不要邊切邊寫；四／五張都成功才一起落地，免得留下孤兒檔
      for (const w of pending) fs.writeFileSync(path.join(OUT, w.name), w.cut)
      q.options = {}
      for (const L of Object.keys(paths)) q.options[L] = '(圖)'
      q.option_images = paths
      delete q.incomplete
    }
    done++
  }

  if (APPLY && done) {
    if (raw.metadata) raw.metadata.last_updated = new Date().toISOString()
    fs.writeFileSync(FILE, JSON.stringify(raw, null, 2) + String.fromCharCode(10))
  }
  console.log(`\n切出 ${done} 題的選項圖，跳過 ${skipped} 題${APPLY ? '（已寫入）' : '（dry-run）'}`)
})()
