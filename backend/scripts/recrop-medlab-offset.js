#!/usr/bin/env node
/**
 * 就地重切 medlab 被 sharp 的 extract().trim() 位移過的向量圖。
 *
 * 跟 recrop-offset-figures.js 同一個根因、同一套證明（見該檔檔頭與
 * [[reference_sharp_stats_trap]]）：trim 拿整頁去算白邊、位移再套回
 * extract，切出來的尺寸完全正確、內容卻整個偏掉。
 *
 * 犯案的是 _rebuild-medlab-images.js 的**向量圖**那條路徑（心電圖那類，
 * PDF 裡沒有 image 物件，靠「題內最大文字空隙」抓 band 再去白邊）。
 * 點陣圖那條只有 extract 沒有 trim，位置本來就對，不在範圍內。
 *
 * ── 偵測 ──
 * 不靠檔名、不靠題庫、不猜哪一題是向量圖。把舊的錯誤寫法原樣重現一次
 * （`extractPdfImages(..., { withLegacyVector: true })` 會多吐一份
 * vectorLegacy），用它的 SHA1 當索引，去對磁碟上每一個 medlab 圖檔：
 *
 *     sha1(disk) === sha1(vectorLegacy)  →  這個檔案就是那個 band 用壞寫法切的
 *
 * 位元組相同是證明不是估計，所以：
 *   - 不可能把 A 卷的圖蓋到 B 卷
 *   - 承上題沿用同一份 buffer 寫成兩個檔名的情況會自動一起換掉
 *     （兩個檔的位元組本來就一樣，查同一把 key）
 *   - 點陣圖、別支工具切的圖，查不到 key，碰都不會碰
 *
 * 檔名不變、questions-medlab.json 一個字不動。重跑是 no-op。
 *
 * ── 2026-12-21 跑完的結論：medlab 一張都沒中 ──
 * 這裡的 crop 幾乎是整頁寬，trim 先把整頁白邊切掉之後 extract 的座標就超界，
 * 舊寫法**每一次都丟 `extract_area: bad extract area`**，不是切偏。
 * 所以向量路徑從來沒有產出過檔案，磁碟上的 medlab 圖全部來自點陣路徑
 * （只有 extract 沒有 trim，位置本來就對）。
 * 正向驗證：391 張 `_rebuild` 命名的檔案裡有 369 張位元組等於點陣路徑的輸出，
 * 其餘 22 張（含 hematology/serology 這種現行 SUBJ_CODE 沒有的科目碼）是別支
 * 工具後來重切的，目視抽查過都是完整的圖。
 * 這支留著當證據，也可以在改過抽圖邏輯之後重跑確認沒有退步。
 *
 * 用法:
 *   node scripts/recrop-medlab-offset.js            # 乾跑
 *   node scripts/recrop-medlab-offset.js --apply    # 就地覆寫
 *   node scripts/recrop-medlab-offset.js --sample=12
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const sharp = require('sharp')
const rb = require('./_rebuild-medlab-images.js')

const ROOT = path.join(__dirname, '..')
const PREVIEW = path.join(ROOT, '_tmp', 'remedlab')
const LEDGER = path.join(ROOT, '_tmp', 'recrop-medlab.json')
const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const SAMPLE = +((args.find(a => a.startsWith('--sample=')) || '').split('=')[1] || 0)
fs.mkdirSync(PREVIEW, { recursive: true })

const sha = b => crypto.createHash('sha1').update(b).digest('hex')

;(async () => {
  const mupdf = await import('mupdf')
  const index = JSON.parse(fs.readFileSync(rb.PDF_INDEX, 'utf8'))

  // 題庫只拿來決定「哪些 PDF 值得掃」，不會寫回去
  const questions = JSON.parse(fs.readFileSync(rb.QJSON, 'utf8'))
  const match = rb.buildPdfMatcher(index)
  const wanted = new Set()
  for (const q of questions) {
    if (!q.images || !q.images.length) continue
    const f = match(q.exam_code, q.subject)
    if (f) wanted.add(f)
  }
  console.log(`要掃的 medlab PDF: ${wanted.size} 份${APPLY ? '  [--apply 會就地覆寫]' : '  (乾跑)'}`)

  // 1. 建「舊寫法輸出的 SHA1 → 新寫法輸出」對照表
  const fixByOld = new Map()
  let scanned = 0, vecCount = 0
  for (const file of [...wanted].sort()) {
    scanned++
    if (scanned % 25 === 0) console.log(`  …${scanned}/${wanted.size}  向量 band ${vecCount}`)
    let byQ
    try {
      byQ = await rb.extractPdfImages(path.join(rb.PDF_DIR, file), mupdf, { withLegacyVector: true })
    } catch (e) { console.log(`  ✗ 解析失敗 ${file}: ${e.message}`); continue }
    for (const [n, hit] of Object.entries(byQ)) {
      if (!hit.vectorLegacy) continue
      vecCount++
      // 新寫法那張可能沒過尺寸閘（trim 收得更緊）；沒有就不能換，記下來
      fixByOld.set(sha(hit.vectorLegacy), { fixed: hit.vector || null, pdf: file, num: +n })
    }
  }
  console.log(`舊寫法切得出來的向量 band: ${vecCount}（去重後 ${fixByOld.size}）`)

  // 2. 掃磁碟上所有 medlab 圖檔，位元組對得上就換
  const files = fs.readdirSync(rb.IMG_OUT).filter(f => /^medlab_/.test(f))
  const hits = [], noFixed = [], samples = []
  for (const f of files) {
    const p = path.join(rb.IMG_OUT, f)
    const disk = fs.readFileSync(p)
    const m = fixByOld.get(sha(disk))
    if (!m) continue
    if (!m.fixed) { noFixed.push({ file: f, pdf: m.pdf, num: m.num }); continue }
    if (m.fixed.equals(disk)) continue              // 已經是新寫法了
    if (APPLY) fs.writeFileSync(p, m.fixed)
    hits.push({ file: f, pdf: m.pdf, num: m.num, before: disk.length, after: m.fixed.length })
    if (SAMPLE && samples.length < SAMPLE) {
      samples.push(f)
      const stem = f.replace(/\.webp$/, '')
      await sharp(disk).png().toFile(path.join(PREVIEW, `${stem}__before.png`))
      await sharp(m.fixed).png().toFile(path.join(PREVIEW, `${stem}__after.png`))
    }
  }

  console.log(`\n磁碟上 medlab 圖檔 ${files.length} 張`)
  console.log(`確認帶位移、${APPLY ? '已重切' : '可重切'}: ${hits.length} 張`)
  console.log(`比中但新寫法過不了尺寸閘（不敢動，要人看）: ${noFixed.length} 張`)
  for (const n of noFixed.slice(0, 20)) console.log(`  ? ${n.file}  ${n.pdf} #${n.num}`)
  fs.writeFileSync(LEDGER, JSON.stringify({ applied: APPLY, hits, noFixed }, null, 1))
  console.log(`帳本: ${path.relative(ROOT, LEDGER)}`)
  if (SAMPLE) console.log(`前後對照 PNG: ${path.relative(ROOT, PREVIEW)}/`)
})().catch(e => { console.error(e); process.exit(1) })
