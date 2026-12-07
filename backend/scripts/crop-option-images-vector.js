#!/usr/bin/env node
/**
 * 切「畫出來的」選項圖：化學結構式、供需曲線這種**向量繪圖**的選項。
 *
 * 跟 crop-option-images-geometric.js 的差別：那支讀 PDF 內嵌點陣圖的座標
 * （中藥材照片那種）。但藥師一階的化學結構式整頁 0 張 image block——
 * 它是用線段畫出來的，抓不到 bbox。
 *
 * 這支改用**選項標記當上下界**：版面長這樣（x 是行左緣）
 *   y398 x25  41.下圖化合物為何者的代謝物？
 *   y537 x35  A.            ← 標記之間那 130pt 的空白就是結構式
 *   y666 x35  B.
 *   y794 x35  C.
 *   （D 常在下一頁頂端）
 * 所以 A 的圖 = y537 到 y666，以此類推；最後一個選項到下一題題號為止，
 * 跨頁時接著切下一頁頂端到第一個文字行。
 *
 * 裁完一律用像素統計驗證：整片接近純白就丟掉——那代表切到空白處。
 *
 * 用法：
 *   node scripts/crop-option-images-vector.js --exam pharma1 --show
 *   node scripts/crop-option-images-vector.js --exam pharma1 --apply
 */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
const fs = require('fs')
const path = require('path')
const sharp = require('sharp')
// sharp 會快取解碼後的影像。同一個 buffer 反覆 extract 不同區域時，
// 快取會讓後續的 extract 拿到錯的尺寸資訊，一律回 "bad extract area"
// —— 同樣的參數拿到獨立 process 跑卻成功，就是這個原因。
sharp.cache(false)
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve')
const { leadNumber, OPT_MARK, LETTER_OF } = require('./lib/moex-image-options')
const { warnZero, summary } = require('./lib/coverage-guard')

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d }
const EXAM = arg('--exam')
const APPLY = process.argv.includes('--apply')
const SHOW = process.argv.includes('--show')
if (!EXAM) { console.error('需要 --exam'); process.exit(1) }
const DIR = path.join(__dirname, '..')
const OUT = path.join(DIR, '..', 'frontend', 'public', 'question-images')
const SCALE = 3
const MIN_H = 40          // 選項區塊至少要這麼高才可能是圖
// 選項標記基線之上要留的邊距（pt）。結構式的苯環頂端與上標會超出基線。
// 上緣留白。6pt 不夠：腺嘌呤環、苯環頂端還是會被削掉（doctor1 114020 #77）。
// 設成接近一整行高，剛好讓這一張的上界貼齊上一張的下界（nxt.y - 2），不會互相吃到。
const TOP_PAD = 14

;(async () => {
  const mupdf = await import('mupdf')
  fs.mkdirSync(OUT, { recursive: true })
  const FILE = path.join(DIR, EXAM === 'doctor1' ? 'questions.json' : `questions-${EXAM}.json`)
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  const arr = raw.questions || raw
  const targets = arr.filter(q => q.incomplete === 'image_options' && !q.option_images)
  if (!targets.length) { console.log('沒有待處理的題'); return }

  const byPaper = new Map()
  for (const q of targets) {
    const k = `${q.exam_code}|${q.subject}`
    if (!byPaper.has(k)) byPaper.set(k, [])
    byPaper.get(k).push(q)
  }

  let done = 0, skipped = 0
  for (const [k, list] of byPaper) {
    const [code, subject] = k.split('|')
    const items = arr.filter(q => String(q.exam_code) === code && q.subject === subject)
    let buf = null
    try {
      const cand = await resolvePaper({ exam: EXAM, code, year: items[0]?.roc_year, subject, items })
      if (cand) buf = await fetchSheet('Q', code, cand.c, cand.s)
    } catch {}
    if (!buf) { console.log(`  ${code} ${subject}: 抓不到試題卷`); skipped += list.length; continue }
    const doc = mupdf.Document.openDocument(buf, 'application/pdf')

    // 每頁的文字行 + 該頁的 pixmap（延後產生，用到才算）
    const pages = []
    for (let p = 0; p < doc.countPages(); p++) {
      const pg = doc.loadPage(p)
      const st = JSON.parse(pg.toStructuredText('preserve-whitespace').asJSON())
      const lines = []
      for (const b of st.blocks || []) for (const l of b.lines || []) {
        const t = (l.text || '').trim()
        if (t) lines.push({ y: l.bbox.y, h: l.bbox.h, x: Math.round(l.bbox.x), t })
      }
      // 同一列要再依 x 排。2×2 排版時 A 與 B 的 y 相同，PDF 內容順序卻可能是
      // B 先 A 後，按字母順序收標記就只收得到 3 個，整題靜默跳過（藥師 099010 卷三 #57）。
      lines.sort((a, b) => a.y - b.y || a.x - b.x)
      pages.push({ lines, png: null, w: 0, h: 0 })
    }
    // 用到時才 loadPage 並算 pixmap。先前把 11 頁的 page 物件全握在手上，
    // 之後 toPixmap 出來的 buffer 與 sharp 對不上（extract 一律 bad extract area）。
    const pixmapOf = (pi) => {
      const p = pages[pi]
      if (!p.png) {
        const pg2 = doc.loadPage(pi)
        const px = pg2.toPixmap(mupdf.Matrix.scale(SCALE, SCALE), mupdf.ColorSpace.DeviceRGB, false)
        p.png = Buffer.from(px.asPNG()); p.w = px.getWidth(); p.h = px.getHeight()
      }
      return p
    }

    for (const q of list) {
      // 找題號行。99 年醫事類的題號沒有點（「47 」而不是「47.」），
      // 所以用共用的 leadNumber，別再自己寫一條只認點的 regex。
      let at = null
      for (let pi = 0; pi < pages.length && !at; pi++) {
        const i = pages[pi].lines.findIndex(l => leadNumber(l) === Number(q.number))
        if (i >= 0) at = { pi, i }
      }
      if (!at) { if (SHOW) console.log(`      ✖ #${q.number}: 卷上找不到題號`); skipped++; continue }

      // 從題號往後找四個選項標記（A. B. C. D. 或私用區的 ⒶⒷⒸⒹ），可能跨頁
      const marks = []
      let pi = at.pi, i = at.i + 1
      while (pi < pages.length && marks.length < 4) {
        const lines = pages[pi].lines
        if (i >= lines.length) { pi++; i = 0; continue }
        const l = lines[i]
        const m = OPT_MARK.exec(l.t)
        // 下一題的題號 → 停
        // 只有左邊界（x<70）的數字才算下一題。放寬到 110 會把座標軸刻度
        // 「100」「10」當成題號，收到第二個標記就中斷（藥師 099010 卷三 #57）。
        if (l.x < 70 && leadNumber(l) !== null && marks.length) break
        const letter = m && (m[1] || m[2] || LETTER_OF[m[0][0]])
        if (letter === 'ABCD'[marks.length]) {
          marks.push({ pi, y: l.y, h: l.h, x: l.x, tail: l.t.slice(m[0].length).trim() })
        }
        i++
      }
      if (marks.length !== 4) { if (SHOW) console.log(`      ✖ #${q.number}: 只找到 ${marks.length} 個選項標記`); skipped++; continue }
      // 標記後面若已經有文字內容，那是一般文字選項，不該走這支
      if (marks.some(m => m.tail.length > 3)) { if (SHOW) console.log(`      ✖ #${q.number}: 標記後面有文字，是文字選項`); skipped++; continue }

      /*
       * 選項不一定是上下疊成一欄。99 年醫事類是**格狀**的：
       *   2×2（藥師一階 099010 卷一 #47 的結構式）或 1×4（同卷二 #5）。
       * 照「上一個標記到下一個標記」切，2×2 會切出高度 0 的框，1×4 更是四張
       * 一模一樣的整列。所以先把四個標記依 y 分列，同列的再依 x 給欄界。
       * ⚠️ 單欄（一列只有一個標記）維持原本的整頁寬裁切，不要改——
       *    既有年份的圖都是那樣切出來的，動了等於全部要重切重驗。
       */
      const rows = []
      for (const m of [...marks].sort((a, b) => a.pi - b.pi || a.y - b.y || a.x - b.x)) {
        const last = rows[rows.length - 1]
        if (last && last.pi === m.pi && Math.abs(last.y - m.y) <= 6) last.items.push(m)
        else rows.push({ pi: m.pi, y: m.y, items: [m] })
      }
      for (const r of rows) r.items.sort((a, b) => a.x - b.x)
      const rowOf = new Map(), colOf = new Map()
      for (let ri = 0; ri < rows.length; ri++) {
        for (let ci = 0; ci < rows[ri].items.length; ci++) {
          rowOf.set(rows[ri].items[ci], ri)
          colOf.set(rows[ri].items[ci], ci)
        }
      }

      const paths = {}
      /*
       * ⚠️ 不要邊切邊寫檔。四個選項只要有一個失敗，整題就會跳過，
       * 但前面幾張已經落地了 —— 那些是**別題年份**的孤兒檔，
       * 而且會覆蓋掉已經入庫的圖（藥師 115021068 的 A 就被蓋過一次）。
       * 先收在手上，四張都成功才一起寫。
       */
      const pending = []
      let bad = false
      for (let oi = 0; oi < 4 && !bad; oi++) {
        const cur = marks[oi]
        // ⚠️ 不能從標記那一行的下緣直接切。化學結構式會畫到標記基線**之上**
        //    （苯環頂端、F₃C 這種上標），切出來會把頂端削掉——
        //    藥師一階 101100 卷一 #76 的 flutamide 就被削掉「F₃C」的上半。
        //    往上留一點邊距；上一個選項的下界同步讓開，免得互相吃到。
        const top = Math.max(0, cur.y + cur.h - TOP_PAD)
        const ri = rowOf.get(cur), ci = colOf.get(cur)
        const row = rows[ri], nextRow = rows[ri + 1]
        let bottom
        // ⚠️ 下界**不要**也減 TOP_PAD。本來的 nxt.y - 2 已經在下一個標記之上，
        //    不會跟下一張重疊；再減只會把這一張的底部內容切掉
        //    （flutamide 的下方 CH₃ 下標就被削掉過）。
        //    格狀排版時下界是**下一列**的標記，不是下一個字母
        //    （2×2 的 A 下面是 C 不是 B）。
        if (nextRow && nextRow.pi === cur.pi) bottom = nextRow.y - 2
        else {
          // 本頁最後一列：切到下一題題號或頁尾
          // x < 70 是原本就有的限制，不要放寬：放寬只會讓圖說裡的數字被當成下一題。
          const after = pages[cur.pi].lines.find(l => l.y > top + MIN_H && l.x < 70 && leadNumber(l) !== null)
          bottom = after ? after.y - 2 : null
        }
        const p = pixmapOf(cur.pi)
        const y0 = Math.max(0, Math.floor(top * SCALE))
        const y1 = bottom ? Math.min(p.h, Math.ceil(bottom * SCALE)) : p.h
        if (y1 - y0 < MIN_H * SCALE) { bad = true; break }
        /*
         * 欄界。一列只有一個標記時維持原本的整頁寬——既有年份的圖全是那樣
         * 切出來的，改了就要整批重切重驗（見 project_option_images 的 41 張事故）。
         * 同一列有兩個以上標記時才切欄：左界是標記本身（往左讓 4pt，
         * 結構式偶爾會畫到標記左邊），右界是同列下一個標記。
         */
        let x0 = 0, x1 = p.w
        if (row.items.length > 1) {
          const right = row.items[ci + 1]
          /*
           * 最後一欄不能切到頁寬為止：原卷右邊界印著一塊黑色裁切標記，
           * 收進來 trim 就收不掉，結構式會被擠成小小一團（藥師 099010 卷一 #56）。
           * 用同列的欄距當寬度，右邊自然讓開。
           */
          const pitch = row.items[1].x - row.items[0].x
          x0 = Math.max(0, Math.floor((cur.x - 4) * SCALE))
          x1 = Math.min(p.w, Math.ceil(((right ? right.x : cur.x + pitch) - 2) * SCALE))
          if (x1 - x0 < MIN_H * SCALE) { bad = true; break }
        }
        const name = `${EXAM}_${q.id}_vopt${'ABCD'[oi]}.webp`
        try {
          // 注意：sharp 的 pipeline 用過就不能再用，每次都要從 buffer 重建，
          // 否則 dry-run（只跑 stats）會過、--apply（再跑 toFile）卻整批失敗。
          // 一次裁切、一次輸出。sharp 的 pipeline 不能重複使用，
          // 分兩次 extract 同一區域會在第二次拋 extract_area（dry-run 過、apply 卻全滅）。
          // ⚠️ 不要在這裡用 .trim()：區域若幾乎全白，trim 會把內容裁成 0×0，
          //    sharp 內部丟出來的是 "extract_area: bad extract area"——
          //    看起來像是裁切座標錯，實際上座標完全正確，害我追錯方向很久。
          //    先裁固定區域、用像素統計判斷是不是空白，確定有內容才 trim。
          const box = { left: x0, top: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) }
          /*
           * ⚠️ sharp 的 .stats() **不吃 pipeline 前面的 extract()** —— 它量的是
           * 輸入影像本身。所以 sharp(p.png).extract(box).stats() 回來的一直是
           * **整頁**的統計值，三塊完全不同的區域會回報一模一樣的 stdev。
           * 這道「整片空白就丟掉」的檢查因此從來沒有真的擋下任何東西。
           * 要先把區域落成 buffer，再對那個 buffer 量。
           */
          const regionBuf = await sharp(p.png).extract(box).png().toBuffer()
          const st2 = await sharp(regionBuf).stats()
          if (st2.channels.every(c => c.stdev < 3)) {
            console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: 切到的範圍整片空白`)
            bad = true; break
          }
          /*
           * ⚠️ 整片白度檢查擋不住最常見的壞結果：**只切到選項標記那個字母**。
           * 上界為了保住苯環頂端會往上留 TOP_PAD，所以「D.」這個字本身一定在
           * 框裡，它提供的對比足以讓 stdev 過關，trim 完就剩一張 33×27 的「D.」。
           *
           * 藥師一階 109020 卷一 #74 就是這樣：原卷那一頁 A/B/C 三個結構式都畫
           * 得好好的，D 底下**空的**（mupdf 渲染不出那一塊），工具卻照樣輸出了
           * 一張只有字母的圖，而且順手把 incomplete 清掉 —— 等於把一題本來
           * 「藏起來待辦」的題，變成「放出來但 D 是張空圖」，比原狀更糟。
           *
           * 所以另外量一次**標記基線底下**那一段：真正的結構式一定畫在那裡。
           * 那一段是白的，就代表這個選項的圖根本不在這個範圍內，整題跳過。
           */
          const underY = Math.min(p.h, Math.floor((cur.y + cur.h + 1) * SCALE))
          if (y1 - underY < MIN_H * SCALE * 0.5) {
            console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: 標記底下沒剩多少空間`)
            bad = true; break
          }
          const underBuf = await sharp(p.png)
            .extract({ left: x0, top: underY, width: Math.max(1, x1 - x0), height: y1 - underY }).png().toBuffer()
          const under = await sharp(underBuf).stats()
          if (under.channels.every(c => c.stdev < 3)) {
            console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: 標記底下是空白（原卷這一格沒畫東西）`)
            bad = true; break
          }
          // ⚠️ .extract().trim() 串在同一條 pipeline 裡會丟例外，被 catch 接走之後
          //    寫出去的是**沒裁過**的整頁寬圖（1786px 寬、底下一大片空白）。
          //    錯誤訊息長得像座標錯，其實座標是對的。分兩段做才會真的裁到。
          let cut = await sharp(p.png).extract(box).webp({ quality: 85 }).toBuffer()
          try { cut = await sharp(cut).trim().webp({ quality: 85 }).toBuffer() } catch { /* 全白才會失敗，上面已擋掉 */ }
          pending.push({ name, cut })
        } catch (e) {
          console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: ${e.message} (top=${y0} bottom=${y1} pixmap=${p.w}x${p.h})`)
          bad = true; break
        }
        paths['ABCD'[oi]] = '/question-images/' + name
      }
      if (bad) { skipped++; continue }
      if (APPLY) for (const w of pending) fs.writeFileSync(path.join(OUT, w.name), w.cut)
      console.log(`  ✔ ${code} ${subject} #${q.number} → 4 張結構式選項圖`)
      if (SHOW) console.log(`      ${String(q.question).slice(0, 50)}`)
      if (APPLY) { q.option_images = paths; delete q.incomplete }
      done++
    }
  }

  if (APPLY && done) {
    if (raw.metadata) raw.metadata.last_updated = new Date().toISOString()
    fs.writeFileSync(FILE, JSON.stringify(raw, null, 2) + String.fromCharCode(10))
  }
  console.log(`\n切出 ${done} 題的選項圖，跳過 ${skipped} 題${APPLY ? '（已寫入）' : '（dry-run）'}`)
  warnZero('向量選項圖切割', done, '沒有 image_options 的題，或找不到四個選項標記')
  process.exitCode = summary()
})()
