#!/usr/bin/env node
/**
 * 就地重切「被 sharp 的 extract().trim() 位移過」的插圖。
 *
 * 根因（已修在 extract-images-v3.js 的 cropImage）：
 *   sharp(png).extract(box).trim()  ← 串在同一條 pipeline
 * trim 會先對**整頁**算白邊、把整頁往左上縮，extract 的座標才套上去，
 * 於是切出來的窗口尺寸完全正確、內容卻整個位移了一個頁邊距：圖的左上角
 * 被切掉、下緣多出下一段的圖說或選項文字。尺寸是對的，所以當初所有
 * 「太小 / 太扁 / 全白」的閘門都放行了，一張都沒攔下來。
 *
 * ── 怎麼確定某個檔案中招、而且確定它來自哪一頁哪一個 bbox ──
 * 不猜卷序、不靠題庫 id、不用檔名推。**把舊的錯誤寫法原樣重現一次**，
 * 跟磁碟上的檔案逐位元組比對：
 *
 *     disk.equals( sharp(png).extract(box).trim().webp() )
 *
 * 位元組完全相同 = 這個檔案就是這份 PDF、這一頁、這個 bbox 用舊寫法切出來的。
 * 這是證明不是推論，所以不可能把 A 卷的圖蓋到 B 卷，也不會動到別支工具切的圖。
 * 比不中的一律跳過（可能是別支工具切的、trim 當初拋例外走了未裁邊的備援、
 * 或是已經被今天的合併流程換成 _m<n> 了）。
 *
 * 檔名不變、題庫不動 —— 只換檔案內容，所以沒有孤兒、沒有承上題共用圖組的坑。
 * 重跑安全：改完之後 disk 就不再等於舊寫法的輸出，第二次跑是 no-op。
 *
 * 用法:
 *   node scripts/recrop-offset-figures.js                 # 乾跑，只統計
 *   node scripts/recrop-offset-figures.js --apply         # 就地覆寫
 *   node scripts/recrop-offset-figures.js --exam=dental1  # 限定一個考試
 *   node scripts/recrop-offset-figures.js --limit=50      # 限定處理前 N 份 PDF
 *   node scripts/recrop-offset-figures.js --sample=12     # 另存 N 組前後對照 PNG
 */
const fs = require('fs')
const path = require('path')
const sharp = require('sharp')
const v3 = require('./extract-images-v3.js')

const ROOT = path.join(__dirname, '..')
const PDF_CACHE = path.join(ROOT, '_tmp', 'pdf-cache')
const IMG_OUT = path.join(ROOT, '..', 'frontend', 'public', 'question-images')
const PREVIEW = path.join(ROOT, '_tmp', 'reoffset')
const LEDGER = path.join(ROOT, '_tmp', 'recrop-offset' + (process.argv.includes('--legacy') ? '-legacy' : '') + '.json')
const RENDER_SCALE = 2
const MARGIN = 2

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const EXAM = (args.find(a => a.startsWith('--exam=')) || '').split('=')[1]
const LIMIT = +((args.find(a => a.startsWith('--limit=')) || '').split('=')[1] || 0)
const SAMPLE = +((args.find(a => a.startsWith('--sample=')) || '').split('=')[1] || 0)
/*
 * --legacy：用「條紋合併還沒寫出來之前」的框來列舉。
 * 2026-12-20 的合併修復改變了某些頁的 image block 分組，那些頁上的舊檔案
 * 用現在的框當然比不中，會被歸到「比不中」而漏掉。開這個旗標就能把它們
 * 撈出來——而且切的時候用的是**同一個未合併的框**，所以只有位移被修掉，
 * 圖的範圍不變（合併是另一件事，已經在 fix-fragmented-figures.js 做過了）。
 */
const LEGACY = args.includes('--legacy')
fs.mkdirSync(PREVIEW, { recursive: true })

// ─── 磁碟上現有的 v3 型檔名 ───────────────────────────────────────────────
/*
 * 檔名中間那一格有**三種**寫法，當初不同批次的驅動程式各寫各的：
 *   dental2_100020_p1_64_0.webp   ← v3 原生的 p<卷序>
 *   dental1_110020_1_30_0.webp    ← 後來 remap 過、p 被拿掉
 *   rt_105020_22_58_0.webp        ← 直接用考選部的 s 碼（11/22/33/44/55/66）
 * 所以不要去「列舉卷序」猜檔名（我第一版列 0..12，整批 s 碼的全漏掉），
 * 而是反過來拿磁碟上現有的檔名建索引，用 exam|code|題號|序號 查。
 */
const onDisk = new Set(fs.readdirSync(IMG_OUT))
const NAME_RE = /^(.+?)_(\d{5,6})_([A-Za-z]?\d+)_(\d+)_(\d+)\.webp$/
const prefixes = new Set()
const nameIndex = new Map()
for (const f of onDisk) {
  const m = f.match(NAME_RE)
  if (!m) continue
  prefixes.add(`${m[1]}_${m[2]}`)
  const k = `${m[1]}|${m[2]}|${+m[4]}|${+m[5]}`
  if (!nameIndex.has(k)) nameIndex.set(k, [])
  nameIndex.get(k).push(f)
}

function cropBox(bbox, pw, ph) {
  const left = Math.max(0, Math.floor((bbox.x - MARGIN) * RENDER_SCALE))
  const top = Math.max(0, Math.floor((bbox.y - MARGIN) * RENDER_SCALE))
  const right = Math.min(pw, Math.ceil((bbox.x + bbox.w + MARGIN) * RENDER_SCALE))
  const bottom = Math.min(ph, Math.ceil((bbox.y + bbox.h + MARGIN) * RENDER_SCALE))
  return { left, top, width: right - left, height: bottom - top }
}

// 舊的（錯的）寫法：extract 與 trim 串同一條 pipeline
async function oldWay(png, box) {
  try {
    return await sharp(png).extract(box).trim({ lineArt: false, threshold: 10 }).webp({ quality: 82 }).toBuffer()
  } catch { return null }
}
// 新的（對的）寫法：extract 先落地成 buffer，再對那張 buffer 去白邊
async function newWay(png, box) {
  const cut = await sharp(png).extract(box).png().toBuffer()
  try {
    return await sharp(cut).trim({ lineArt: false, threshold: 10 }).webp({ quality: 82 }).toBuffer()
  } catch {
    return await sharp(cut).webp({ quality: 82 }).toBuffer()
  }
}

;(async () => {
  const mupdf = await import('mupdf')
  let pdfs = fs.readdirSync(PDF_CACHE).filter(f => f.endsWith('.pdf'))
  pdfs = pdfs.filter(f => {
    const m = f.match(/^(.+?)_(\d{5,6})_c/)
    if (!m) return false
    if (EXAM && m[1] !== EXAM) return false
    return prefixes.has(`${m[1]}_${m[2]}`)
  })
  if (LIMIT) pdfs = pdfs.slice(0, LIMIT)
  console.log(`要掃的 PDF: ${pdfs.length} 份${LEGACY ? '  [--legacy 用未合併的框]' : ''}${APPLY ? '  [--apply 會就地覆寫]' : '  (乾跑)'}`)

  const hits = []          // 確認中招、可重切
  const already = []       // 已經是新寫法的輸出
  const untrimmed = []     // 比中的是「沒套 trim」那版輸出（trim 進 v3 之前切的，或 catch 備援）→ 沒位移
  const unmatched = []     // 檔名在、但兩種寫法都比不中 → 別支工具切的，不碰
  const samples = []
  let scanned = 0, rendered = 0, ambiguous = 0

  for (const pdfName of pdfs) {
    scanned++
    if (scanned % 100 === 0) console.log(`  …${scanned}/${pdfs.length}  命中 ${hits.length}`)
    const m = pdfName.match(/^(.+?)_(\d{5,6})_c([^_]+)_s(.+)\.pdf$/)
    const [, exam, code] = m
    let buf
    try { buf = fs.readFileSync(path.join(PDF_CACHE, pdfName)) } catch { continue }
    if (buf.length < 2000) continue

    let doc, pages
    try { ({ doc, pages } = await v3.extractPositions(buf, { merge: !LEGACY })) } catch { continue }
    try {
      const counter = new Map()
      for (let pi = 0; pi < pages.length; pi++) {
        const page = pages[pi]
        const prev = pages.slice(0, pi)
        let png = null, pw = 0, ph = 0
        for (const img of page.images) {
          const num = v3.matchImageToQuestion(img, page, prev)
          if (num == null) continue
          const idx = counter.get(String(num)) || 0
          counter.set(String(num), idx + 1)

          // 先用檔名便宜地篩（中間那格三種寫法都在索引裡）
          const names = nameIndex.get(`${exam}|${code}|${num}|${idx}`) || []
          if (!names.length) continue

          if (!png) {
            const pm = page.mupdfPage.toPixmap(mupdf.Matrix.scale(RENDER_SCALE, RENDER_SCALE), mupdf.ColorSpace.DeviceRGB, false)
            png = Buffer.from(pm.asPNG()); pw = pm.getWidth(); ph = pm.getHeight()
            rendered++
          }
          const box = cropBox(img.bbox, pw, ph)
          if (box.width < 10 || box.height < 10) continue
          const bad = await oldWay(png, box)
          let fixed = null, plain = null
          const matched = []
          for (const f of names) {
            const disk = fs.readFileSync(path.join(IMG_OUT, f))
            if (!bad || !disk.equals(bad)) {
              // 沒中舊寫法。先看是不是已經是新寫法的輸出（這支跑過第二次就會走這裡）。
              if (!fixed) fixed = await newWay(png, box)
              if (disk.equals(fixed)) { already.push(f); continue }
              // 再試「完全沒 trim」那一版：v3 加上 trim 之前切的圖，
              // 以及 cropImage 在 trim 拋例外時走的備援，都是這個樣子，都沒位移。
              if (!plain) plain = await sharp(png).extract(box).webp({ quality: 82 }).toBuffer()
              if (disk.equals(plain)) untrimmed.push(f)
              else unmatched.push(f)
              continue
            }
            matched.push(f)
            if (!fixed) fixed = await newWay(png, box)
            if (fixed.equals(disk)) { already.push(f); continue }   // 舊寫法剛好等於新寫法 = 沒位移
            if (APPLY) fs.writeFileSync(path.join(IMG_OUT, f), fixed)
            hits.push({ file: f, pdf: pdfName, page: pi + 1, num, idx, parts: img.parts,
                        before: disk.length, after: fixed.length })
            if (SAMPLE && samples.length < SAMPLE) {
              samples.push(f)
              await sharp(disk).png().toFile(path.join(PREVIEW, `${f.replace(/\.webp$/, '')}__before.png`))
              await sharp(fixed).png().toFile(path.join(PREVIEW, `${f.replace(/\.webp$/, '')}__after.png`))
            }
          }
          if (matched.length > 1) { ambiguous++; console.log(`  ⚠ 一個 bbox 對到多個檔: ${matched.join(' ')}`) }
        }
      }
    } finally {
      for (const p of pages) { try { p.mupdfPage.destroy?.() } catch {} }
      try { doc.destroy?.() } catch {}
    }
  }

  console.log(`\n掃過 PDF ${scanned} 份，渲染頁面 ${rendered} 次`)
  console.log(`確認帶位移、${APPLY ? '已重切' : '可重切'}: ${hits.length} 張`)
  console.log(`已經是新寫法的輸出（先前跑過/沒位移）: ${already.length} 張`)
  console.log(`是「沒套 trim」那版輸出（trim 進 v3 之前切的/備援，沒位移）: ${untrimmed.length} 張`)
  console.log(`檔名在但兩種寫法都比不中（別支工具切的，不碰）: ${unmatched.length} 張`)
  if (ambiguous) console.log(`一個 bbox 對到多個檔名: ${ambiguous} 次`)
  const byExam = {}
  for (const h of hits) { const e = h.file.match(/^(.+?)_\d{5,6}_/)[1]; byExam[e] = (byExam[e] || 0) + 1 }
  console.log('依考試:', byExam)
  fs.writeFileSync(LEDGER, JSON.stringify({ applied: APPLY, hits, already, untrimmed, unmatched }, null, 1))
  console.log(`帳本: ${path.relative(ROOT, LEDGER)}`)
  if (SAMPLE) console.log(`前後對照 PNG: ${path.relative(ROOT, PREVIEW)}/`)
})().catch(e => { console.error(e); process.exit(1) })
