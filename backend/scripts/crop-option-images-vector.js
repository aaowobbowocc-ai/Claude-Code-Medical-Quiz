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
/*
 * --only <id,id,...>：只處理這幾題，而且**不管它是否已經有 option_images**。
 * 用來重切早期切壞的圖：commit 4604a5b2 那批是在空白檢查修好（34e8a571：
 * sharp 的 stats() 不吃 extract()）之前切的，有 34 張整片空白卻照樣入庫，
 * 其中 13 題空白的正好是正解格 —— 使用者等於看不到正確答案。
 * 平常的全卷模式（不帶 --only）維持原本「只補沒有圖的題」，不要動。
 */
const ONLY = new Set((arg('--only', '') || '').split(',').map(s => s.trim()).filter(Boolean))
if (!EXAM) { console.error('需要 --exam'); process.exit(1) }
const DIR = path.join(__dirname, '..')
const OUT = path.join(DIR, '..', 'frontend', 'public', 'question-images')
const SCALE = 3
const MIN_H = 40          // 欄寬下限；太窄的框一定是算錯了
const MIN_CELL = 26       // 一格低於這個高度就不可能裝得下圖（純粹省渲染的預篩）
const MIN_FIG = 20        // 扣掉文字之後，剩下的墨至少要這麼高才算是「圖」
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
  const targets = ONLY.size
    ? arr.filter(q => ONLY.has(String(q.id)))
    : arr.filter(q => q.incomplete === 'image_options' && !q.option_images)
  if (!targets.length) { console.log('沒有待處理的題'); return }
  if (ONLY.size && targets.length !== ONLY.size) {
    // 靜默少切幾題是這支腳本踩過的坑（41 張圖被刪而沒重生）。對不上就停。
    const got = new Set(targets.map(q => String(q.id)))
    console.error(`--only 給了 ${ONLY.size} 個 id，${FILE} 裡只找到 ${targets.length} 個：缺 ${[...ONLY].filter(i => !got.has(i)).join(',')}`)
    process.exit(1)
  }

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
      /*
       * ⚠️ 要用 'preserve-images' 不是 'preserve-whitespace'。兩者的斷行不一樣：
       *    護理 103100 #8 的四個標記印在同一列，preserve-whitespace 吐出來的 y
       *    卻一個 735 一個 744，被下面的分列邏輯切成兩列，A 的格子只剩 8pt，
       *    整題被當成文字選項退掉。順便也才拿得到 image block 座標。
       */
      const st = JSON.parse(pg.toStructuredText('preserve-images').asJSON())
      const lines = [], imgs = []
      for (const b of st.blocks || []) {
        if (b.type === 'image') { if (b.bbox.w >= 16 && b.bbox.h >= 16) imgs.push(b.bbox); continue }
        for (const l of b.lines || []) {
          const t = (l.text || '').trim()
          if (t) lines.push({ y: l.bbox.y, h: l.bbox.h, x: Math.round(l.bbox.x), w: l.bbox.w, t })
        }
      }
      // 同一列要再依 x 排。2×2 排版時 A 與 B 的 y 相同，PDF 內容順序卻可能是
      // B 先 A 後，按字母順序收標記就只收得到 3 個，整題靜默跳過（藥師 099010 卷三 #57）。
      lines.sort((a, b) => a.y - b.y || a.x - b.x)
      // 頁界要在這裡取。延後到 pixmap 階段才知道高度的話，跨頁接圖算不出
      // 「這一頁還剩多少」。只存數字，不要把 page 物件留著（見下面 pixmapOf 的註解）。
      pages.push({ lines, imgs, png: null, w: 0, h: 0, bb: pg.getBounds() })
    }
    // 頁首／頁尾（代號、頁次、第 N 頁）不是選項的一部分，切圖時要讓開。
    const CHROME = /代\s*號|頁\s*次|第\s*\d+\s*頁|^[：:\s]*\d+\s*[-－]\s*\d+\s*$/
    const contentTop = (pi) => {
      const P = pages[pi]
      let y = P.bb[1]
      for (const l of P.lines) {
        // ⚠️ 60 太淺。頁首是兩行（「代號：4109」y53、「頁次：8－2」y65），
        //    在 60 就 break 只讓開第一行，第二行會被切進選項圖
        //    （護理 103100 #8 的 A 底下掛著「：8-2」）。
        if (l.y > P.bb[1] + 110) break
        // +8 不是 +2：頁首外面還框著一個方框，框線畫在文字下緣再下面一點，
        // 只讓開文字的話，選項圖底下會多出一截莫名其妙的黑線（護理 103100 #8 的 A）。
        if (CHROME.test(l.t)) y = Math.max(y, l.y + l.h + 8)
      }
      return y
    }
    /*
     * 頁尾同理。護理 103100 #8 的 A 選項切到頁底，把頁尾的「：8-2」一起收進去，
     * 圖變成一張又高又空、底下掛著頁碼的東西。
     */
    const contentBottom = (pi) => {
      const P = pages[pi]
      let y = P.bb[3]
      for (const l of P.lines) {
        if (l.y < P.bb[3] - 80) continue
        if (CHROME.test(l.t)) y = Math.min(y, l.y - 2)
      }
      return y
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
        // 這兩支判斷式整卷共用，不要放在每個選項的 try 裡重新定義。
        const inked = async (b) => {
          const st2 = await sharp(b).stats()
          return !st2.channels.every(c => c.stdev < 3)
        }
        /*
         * ⚠️ sharp 的 .stats() **不吃 pipeline 前面的 extract()** —— 它量的是
         * 輸入影像本身。所以 sharp(png).extract(box).stats() 回來的一直是
         * **整頁**的統計值，三塊完全不同的區域會回報一模一樣的 stdev。
         * 要先把區域落成 buffer，再對那個 buffer 量。
         * 另外：sharp 的 pipeline 用過就不能再用，每次都要從 buffer 重建，
         * 否則 dry-run（只跑 stats）會過、--apply（再跑 toFile）卻整批失敗。
         */
        /*
         * 「這一格到底是圖還是文字」不能只看高度。量過的實際數字是：
         *   文字選項的格子 8/16/17/19/22pt，圖選項 30/33/38pt —— 門檻要壓在
         *   28 附近，但換行的文字選項一格就有 48pt，光看高度一定會誤判。
         *
         * 真正分得開的是**墨的來源**：
         *   a) 格子裡有 image block（照片、方程式圖）→ 是圖
         *   b) 把所有文字行塗白之後還剩下夠高的墨 → 是向量繪圖
         *      （結構式的原子標籤是文字，鍵線不是；供需曲線的軸線也不是）
         * 文字選項塗白後什麼都不剩。底線這種裝飾只有一兩像素高，
         * 過不了 MIN_FIG（藥師 110101 卷二 #23 的 CH2 底線就是靠這條擋掉的）。
         */
        const figureIn = async (P, xa, xb, ya, yb) => {
          if (yb - ya < 8) return false
          if (P.imgs.some(b => b.x < xb && b.x + b.w > xa && b.y < yb && b.y + b.h > ya)) return true
          const left = Math.max(0, Math.floor(xa * SCALE))
          const top2 = Math.max(0, Math.floor(ya * SCALE))
          const width = Math.max(1, Math.min(P.w, Math.ceil(xb * SCALE)) - left)
          const height = Math.max(1, Math.min(P.h, Math.ceil(yb * SCALE)) - top2)
          let b = await sharp(P.png).extract({ left, top: top2, width, height }).png().toBuffer()
          // 文字行塗白（四周各讓 1.5pt，免得殘留描邊被當成墨）
          const rects = []
          for (const l of P.lines) {
            if (l.y + l.h < ya || l.y > yb || l.x > xb || l.x + (l.w || 0) < xa) continue
            const rx = Math.max(0, Math.floor((l.x - 1.5) * SCALE) - left)
            const ry = Math.max(0, Math.floor((l.y - 1.5) * SCALE) - top2)
            const rw = Math.min(width - rx, Math.ceil(((l.w || 0) + 3) * SCALE))
            const rh = Math.min(height - ry, Math.ceil((l.h + 3) * SCALE))
            if (rw > 0 && rh > 0 && rx < width && ry < height) {
              rects.push({ input: { create: { width: rw, height: rh, channels: 3, background: '#ffffff' } }, left: rx, top: ry })
            }
          }
          if (rects.length) b = await sharp(b).composite(rects).png().toBuffer()
          if (!(await inked(b))) return false
          try {
            const t = await sharp(b).trim().png().toBuffer()
            const mm = await sharp(t).metadata()
            return mm.height >= MIN_FIG * SCALE
          } catch { return false }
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
      const seen = new Map()
      let pi = at.pi, i = at.i + 1
      while (pi < pages.length && marks.length < 4) {
        const lines = pages[pi].lines
        if (i >= lines.length) { pi++; i = 0; continue }
        const l = lines[i]
        const m = OPT_MARK.exec(l.t)
        // 下一題的題號 → 停
        // 只有左邊界（x<70）的數字才算下一題。放寬到 110 會把座標軸刻度
        // 「100」「10」當成題號，收到第二個標記就中斷（藥師 099010 卷三 #57）。
        if (l.x < 70 && leadNumber(l) !== null && seen.size) break
        const letter = m && (m[1] || m[2] || LETTER_OF[m[0][0]])
        /*
         * ⚠️ 不能要求「照字母順序出現」。1×4 排版的四個標記印在同一列，
         *    y 卻會差個 1pt，排序後的順序可能是 C、D、A、B
         *    （鐵路 104070 公民與英文 #9）。嚴格照序收只會收到 A、B 兩個，
         *    然後整題以「只找到 2 個選項標記」靜默跳過。
         *    改成每個字母收**第一次**出現的那個：順序無所謂，
         *    重複出現（圖說也印 (A)(B)(C)(D)）也只認第一組。
         */
        if (letter && !seen.has(letter)) {
          seen.set(letter, { pi, y: l.y, h: l.h, x: l.x, w: l.w, tail: l.t.slice(m[0].length).trim() })
        }
        if (seen.size === 4) break
        i++
      }
      for (const L of 'ABCD') if (seen.has(L)) marks.push(seen.get(L))
      if (marks.length !== 4) { if (SHOW) console.log(`      ✖ #${q.number}: 只找到 ${marks.length} 個選項標記（${[...seen.keys()].join('')}）`); skipped++; continue }
      /*
       * ⚠️ 標記後面有文字**不代表**是文字選項。醫檢 112020 #71 四個選項各是
       *    一張電子顯微鏡照片，照片上方印著「A.病毒體顆粒平均大小120 nm」——
       *    圖與說明文字同時存在。以前在這裡直接退掉，那四題永遠補不到圖。
       *
       * 真正能分辨的是**版面高度**：文字選項之間只隔一行（約 24pt），
       * 圖選項之間隔著整張圖。所以不在這裡判，交給下面「每格至少 MIN_H 高、
       * 而且標記底下真的有墨」兩道檢查去擋。標記後面的文字就當成選項文字收下來。
       */
      const hasCaption = marks.some(m => m.tail.length > 3)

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
        // 容差 6pt 太緊：同一列的標記 y 會差到 9pt（護理 103100 #8）。
        // 放寬到 12pt 仍然安全——真正分列時中間隔著一整張圖，差距遠大於這個數。
        if (last && last.pi === m.pi && Math.abs(last.y - m.y) <= 12) last.items.push(m)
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
        let top = Math.max(0, cur.y + cur.h - TOP_PAD)
        let floorY = 0   // 這一格最高能往上接到哪（題幹底下）
        /*
         * 1×4 排版的標記是垂直置中印在圖旁邊的，圖的上緣比標記還高
         * （護理 103100 #8：圖 y721、標記 y742）。只從標記往上留 TOP_PAD
         * 會把圖頂切掉一截，所以有圖塊時就以圖塊上緣為準。
         */
        {
          const P0 = pages[cur.pi]
          const ups = P0.imgs.filter(b => b.y + b.h > cur.y && b.y < cur.y + 200
            && b.x + b.w > cur.x - 8 && b.y < top)
          if (ups.length) top = Math.min(top, Math.min(...ups.map(b => b.y)) - 2)
          /*
           * ⚠️ 但**絕對不能**越過上面那一行文字。TOP_PAD 接近一整行高，
           *    行距緊一點就會把題幹最後一行或上一個選項的字收進圖裡
           *    （醫檢 103020 #8 的 A 就收進了半行題幹）。
           *    完全位於標記上方的文字行，一律當成上界。
           */
          /*
           * ⚠️ 只有「整句文字」才算上界，圖裡的標籤不算。
           *    鐵路 104070 #9 的標記印在圖框左邊、垂直置中，圖框頂端的「P」
           *    就在標記上方 —— 拿它當上界會把圖框上半連同 P 一起切掉，
           *    而切出來的圖看起來還是個完整的座標圖，不比對原卷看不出來。
           *    題幹、上一個選項的文字都夠長；圖內標籤（P、D1、價格）都很短。
           */
          let prevBottom = null
          for (const l of P0.lines) {
            if ((l.w || 0) < 100) continue
            if (l.y + l.h <= cur.y + 1) prevBottom = Math.max(prevBottom ?? -1, l.y + l.h)
          }
          /*
           * 上一個選項的**照片**同理。職治 101100 #57 的四張是上下疊的照片，
           * 照片本身帶黑邊；不讓開的話每一張的頂端都黏著上一張的黑邊。
           */
          for (const b of P0.imgs) {
            if (b.y + b.h <= cur.y + 1 && b.x + b.w > cur.x - 8) prevBottom = Math.max(prevBottom ?? -1, b.y + b.h)
          }
          if (prevBottom !== null) top = Math.max(top, prevBottom + 1)
          floorY = (prevBottom ?? pages[cur.pi].bb[1]) + 1
        }
        const ri = rowOf.get(cur), ci = colOf.get(cur)
        const row = rows[ri], nextRow = rows[ri + 1]
        /*
         * 標記**垂直置中印在圖旁邊**時（鐵路 104070 #9 的 (A) 在座標圖左側中間），
         * 圖的上緣遠高於標記，TOP_PAD 那 14pt 根本不夠：切出來的圖少了圖框上半
         * 與「P」軸標籤，可是看起來仍是一張完整的座標圖，不翻原卷發現不了。
         *
         * 判法是量的：標記上方（到題幹為止）如果還有**非文字**的墨，那就是圖的一部分。
         * ⚠️ 只對第一列這樣做。2×2 的第二列（C、D）上方本來就是 A、B 的圖，
         *    一律往上接會把上一列整個吃進來。
         */
        {
          const P0 = pages[cur.pi]
          const pitch0 = row.items.length > 1 ? row.items[1].x - row.items[0].x : 0
          const xa0 = row.items.length > 1 ? Math.max(0, cur.x - 4) : 0
          const xb0 = row.items.length > 1
            ? ((row.items[ci + 1] ? row.items[ci + 1].x : cur.x + pitch0) - 2) : P0.bb[2]
          if (ri === 0 && top - floorY > 2 && await figureIn(pixmapOf(cur.pi), xa0, xb0, floorY, cur.y)) {
            top = floorY
          }
        }
        // ⚠️ 下界**不要**也減 TOP_PAD。本來的 nxt.y - 2 已經在下一個標記之上，
        //    不會跟下一張重疊；再減只會把這一張的底部內容切掉
        //    （flutamide 的下方 CH₃ 下標就被削掉過）。
        //    格狀排版時下界是**下一列**的標記，不是下一個字母
        //    （2×2 的 A 下面是 C 不是 B）。
        let endPi, endY
        if (nextRow) { endPi = nextRow.pi; endY = nextRow.y - 2 }
        else {
          /*
           * 最後一列：切到下一題題號為止，而那個題號**可能在下一頁**
           * （醫檢 112020 #71 的 D、呼吸治療 107100 #52 的 D 都是）。
           * x < 70 是原本就有的限制，不要放寬：放寬只會讓圖說裡的數字被當成下一題。
           */
          endPi = cur.pi; endY = contentBottom(cur.pi)
          for (let p2 = cur.pi; p2 <= Math.min(cur.pi + 1, pages.length - 1); p2++) {
            /*
             * ⚠️ 門檻要用「標記底下」不是「top + MIN_H」。藥師 106100 卷三 #74
             *    的 D 標記在 y608，下一題 75 在 y643，而 top+MIN_H = 645 ——
             *    差兩點就跳過 75，結果一路切到 76，把整題 75 畫進 D 的選項圖裡。
             *    本題自己的題號在標記之上，所以 cur.y 當門檻就夠了。
             */
            const after = pages[p2].lines.find(l =>
              (p2 > cur.pi || l.y > cur.y + cur.h) && l.x < 70 && leadNumber(l) !== null)
            if (after) { endPi = p2; endY = after.y - 2; break }
            // 本頁找不到下一題 → 往下一頁找，但最多只跨一頁，免得吃掉整份卷
            if (p2 === cur.pi && p2 + 1 < pages.length) { endPi = p2 + 1; endY = contentBottom(p2 + 1) }
          }
        }

        /*
         * 選項的圖常常**跟標記分屬兩頁**：標記印在頁尾，圖在次頁頂端
         * （牙醫二階 108100 #68 的 C、醫檢 105020 #35 的 A…）。
         * 以前整段只在 cur.pi 一頁上算，於是量到的永遠是頁尾那片空白，
         * 一律回「標記底下是空白」然後整題跳過。改成切成多段再疊起來。
         */
        const segs = []
        if (endPi === cur.pi) segs.push({ pi: cur.pi, y0: top, y1: endY })
        else {
          segs.push({ pi: cur.pi, y0: top, y1: pages[cur.pi].bb[3] })
          for (let p2 = cur.pi + 1; p2 < endPi; p2++) segs.push({ pi: p2, y0: contentTop(p2), y1: pages[p2].bb[3] })
          segs.push({ pi: endPi, y0: contentTop(endPi), y1: endY })
        }
        const totalPt = segs.reduce((a, s) => a + Math.max(0, s.y1 - s.y0), 0)
        // 連一行半都不到的格子不可能裝圖，先擋掉省得去渲染。
        if (totalPt < MIN_CELL) { if (SHOW) console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: 整格只有 ${Math.round(totalPt)}pt，是文字選項`); bad = true; break }
        const p = pixmapOf(cur.pi)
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
          // 把每一段切出來。頁尾／頁首那種整片空白的段直接丟掉，
          // 不然疊起來會夾著一大條白帶。
          const parts = []
          let hasFigure = false
          const xaPt = x0 / SCALE, xbPt = x1 / SCALE
          for (let si = 0; si < segs.length; si++) {
            const s = segs[si]
            const P = pixmapOf(s.pi)
            const sy0 = Math.max(0, Math.floor(s.y0 * SCALE))
            const sy1 = Math.min(P.h, Math.ceil(s.y1 * SCALE))
            if (sy1 - sy0 < 4) continue
            const sx1 = Math.min(P.w, x1)
            const box = { left: x0, top: sy0, width: Math.max(1, sx1 - x0), height: sy1 - sy0 }
            let buf = await sharp(P.png).extract(box).png().toBuffer()
            /*
             * 把標記那一行塗掉。兩個理由：
             *  1. 「B.」那個字母本來就不該出現在選項圖裡（前端自己會標 A/B/C/D）。
             *     醫檢 103020 #8 切出來的圖上半是個大大的「B.」，很難看。
             *  2. 標記後面若印著圖說（醫檢 112020 #71「病毒體顆粒平均大小120 nm」），
             *     那段文字已經存成選項文字了，留在圖裡會變成重複顯示。
             * 只塗第一段，而且只塗標記那一行自己的範圍，不會動到圖。
             */
            if (si === 0) {
              const rx = Math.max(0, Math.floor((cur.x - 2) * SCALE) - x0)
              const ry = Math.max(0, Math.floor((cur.y - 1) * SCALE) - sy0)
              /*
               * ⚠️ 塗白的寬度要收斂。原本固定塗 max(w,14)+4 pt，碰到
               *    「標記緊貼圖片左緣」的版面（醫檢 103020 #8 的 B）會把圖的
               *    左上角一起塗掉，變成一個白色缺角。
               *    以標記本身的寬度為準，再讓開同一列圖塊的左緣。
               */
              let wPt = (cur.w || 12) + 2
              for (const b of P.imgs) {
                if (b.y + b.h > cur.y && b.y < cur.y + cur.h + 2 && b.x > cur.x - 2) {
                  wPt = Math.min(wPt, Math.max(2, b.x - 1 - (cur.x - 2)))
                }
              }
              const rw = Math.min(box.width - rx, Math.ceil(wPt * SCALE))
              const rh = Math.min(box.height - ry, Math.ceil((cur.h + 2) * SCALE))
              if (rw > 0 && rh > 0 && rx < box.width && ry < box.height) {
                buf = await sharp(buf).composite([{ input: { create: { width: rw, height: rh, channels: 3, background: '#ffffff' } }, left: rx, top: ry }]).png().toBuffer()
              }
            }
            /*
             * 「圖在哪裡」只認**標記基線以下**。上界為了保住苯環頂端會往上留
             * TOP_PAD，所以「D.」那個字一定在框裡；只看整格有沒有墨的話，
             * 一張只有字母的圖也會過關（藥師一階 109020 卷一 #74 就這樣被放行過，
             * 等於把「藏起來待辦」變成「放出來但 D 是空的」，比原狀更糟）。
             * 第一段才有標記，其餘段整段都在標記底下。
             *
             * ⚠️ 例外：1×4 排版的標記是**垂直置中**印在圖旁邊的，圖的上緣比標記高
             *    （護理 103100 #8 的圖在 y722、標記在 y742）。所以第一段要從
             *    整格上界量起，只有在標記底下還有空間時才改用基線。
             */
            if (si === 0) {
              const base = (row.items.length > 1) ? s.y0 : Math.max(s.y0, cur.y + cur.h + 1)
              if (await figureIn(P, xaPt, xbPt, base, s.y1)) hasFigure = true
            } else if (await figureIn(P, xaPt, xbPt, s.y0, s.y1)) hasFigure = true
            if (await inked(buf)) parts.push(buf)
          }
          if (!parts.length) {
            console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: 切到的範圍整片空白`)
            bad = true; break
          }
          if (!hasFigure) {
            console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: 扣掉文字後沒有圖（這一格是文字選項，或原卷這裡沒畫東西）`)
            bad = true; break
          }
          // 跨頁的兩段上下接起來。寬度一致（同一組欄界），直接往下疊。
          let cut
          if (parts.length === 1) cut = parts[0]
          else {
            const ms = []
            for (const b of parts) ms.push(await sharp(b).metadata())
            const W = Math.max(...ms.map(m => m.width))
            const H = ms.reduce((a, m) => a + m.height, 0)
            const comp = []
            let yAcc = 0
            for (let i = 0; i < parts.length; i++) { comp.push({ input: parts[i], left: 0, top: yAcc }); yAcc += ms[i].height }
            cut = await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
              .composite(comp).png().toBuffer()
          }
          // ⚠️ .extract().trim() 串在同一條 pipeline 裡會丟例外，被 catch 接走之後
          //    寫出去的是**沒裁過**的整頁寬圖（1786px 寬、底下一大片空白）。
          //    分兩段做才會真的裁到。
          try { cut = await sharp(cut).trim().webp({ quality: 85 }).toBuffer() } catch { cut = await sharp(cut).webp({ quality: 85 }).toBuffer() }
          pending.push({ name, cut })
        } catch (e) {
          console.log(`      ✖ #${q.number} ${'ABCD'[oi]}: ${e.message} (segs=${segs.map(s => s.pi + ':' + Math.round(s.y0) + '-' + Math.round(s.y1)).join(',')})`)
          bad = true; break
        }
        paths['ABCD'[oi]] = '/question-images/' + name
      }
      if (bad) { skipped++; continue }
      if (APPLY) for (const w of pending) fs.writeFileSync(path.join(OUT, w.name), w.cut)
      console.log(`  ✔ ${code} ${subject} #${q.number} → 4 張選項圖${hasCaption ? '（含圖說文字）' : ''}`)
      if (SHOW) console.log(`      ${String(q.question).slice(0, 50)}`)
      if (APPLY) {
        q.option_images = paths
        /*
         * 標記後面印著圖說時（醫檢 112020 #71 的「病毒體顆粒平均大小120 nm」），
         * 那是原卷上真的有的選項文字，照抄進去。OptionContent 會把圖與文字一起顯示，
         * 比四個「(圖)」好。沒有圖說的維持「(圖)」，不要自己編字
         * （feedback_image_questions_verbatim）。
         */
        if (hasCaption) for (let oi = 0; oi < 4; oi++) {
          const t = marks[oi].tail
          if (t.length > 3) q.options['ABCD'[oi]] = t
        }
        delete q.incomplete
      }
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
