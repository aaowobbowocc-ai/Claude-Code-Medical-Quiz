#!/usr/bin/env node
/**
 * 修「一張插圖被切成一疊橫條」的題目。
 *
 * 根因在 extract-images-v3.js：考選部 PDF 常把一張圖存成多個等寬的 image
 * block，舊版一條切一張 webp。合併邏輯已移植回該檔的 mergeImageBlocks()，
 * 這支只負責拿合併後的結果就地重切既有題目。
 *
 * ⚠️ 題庫 id 有兩種慣例（數字 / code_卷序_題號），靠 id 推不出卷序，
 * 所以「這份 PDF 是哪一卷」不用 id 也不用卷名猜，而是用**指紋比對**：
 *   - 圖檔名 <exam>_<code>_<卷序>_<題號>_<n>.webp 本來就是 v3 自己寫的
 *   - 重算後同一題的碎片總數必須跟題庫現有張數**完全相同**
 *   - 合併後的寬度（px）要跟現有第一張碎片一致（±6px）
 * 兩項都中才算對上，所以不可能把 A 卷的圖蓋到 B 卷。
 *
 * ⚠️ 2026-12-21：寬度閘已經不可靠了，**再跑 --apply 之前要先換掉它**。
 * recrop-offset-figures.js 把舊碎片重切成「正確去白邊」的版本之後，第一張
 * 碎片的寬度不再等於整疊的寬度 —— 細條被 trim 收到只剩 75px，對上合併後的
 * 748px 就被判成不符（dental2 115020 #40 就是這樣從可修變成放棄）。
 * 正確的作法是改用 recrop-offset-figures.js 那套**位元組比對**當指紋：
 * 把每一條用當初的切法重現一次，逐位元組對上磁碟檔案才算數，那是證明不是估計。
 * 在換掉之前這支只能當偵測用，跑出來的清單要人看過再決定。
 *
 * 另外只在「張數會變少」時才動，不會憑空多出圖。
 *
 * 用法: node scripts/fix-fragmented-figures.js [--apply] [--exam=pt]
 */
const fs = require('fs'), path = require('path'), sharp = require('sharp')
const v3 = require('./extract-images-v3.js')

const ROOT = path.join(__dirname, '..')
const PDF_CACHE = path.join(ROOT, '_tmp', 'pdf-cache')
const IMG_OUT = path.join(ROOT, '..', 'frontend', 'public', 'question-images')
const PREVIEW = path.join(ROOT, '_tmp', 'refrag')
const RENDER_SCALE = 2, MARGIN = 2
const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const EXAM = (args.find(a => a.startsWith('--exam=')) || '').split('=')[1]
fs.mkdirSync(PREVIEW, { recursive: true })

// ─── 題庫索引：從 v3 寫出的圖檔名反推 exam|code|卷序 → {題號 → q} ───
const banks = {}, index = {}
for (const file of fs.readdirSync(ROOT).filter(f => /^questions.*\.json$/.test(f))) {
  const exam = file === 'questions.json' ? 'doctor1' : file.replace(/^questions-|\.json$/g, '')
  if (EXAM && exam !== EXAM) continue
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'))
  const arr = Array.isArray(j) ? j : j.questions
  banks[file] = { exam, arr, raw: j, dirty: false }
  for (const q of arr) {
    const imgs = (q.images || []).map(u => u.replace(/^.*\//, ''))
    if (imgs.length < 2) continue
    // ⚠️ 中間那格有兩種寫法：v3 原生是 p<卷序>，後來 remap 過的少了 p。
    //    第一版只認沒有 p 的，33 題 _p<卷序>_ 的碎片整批靜默跳過（2026-12-21 補）。
    const re = new RegExp(`^${exam}_(\\d{5,6})_p?(\\d+)_(\\d+)_(\\d+)\\.webp$`)
    const ms = imgs.map(f => f.match(re))
    if (ms.some(m => !m)) continue                                   // 別支工具切的，不碰
    const [c0, p0, n0] = [ms[0][1], ms[0][2], ms[0][3]]
    if (ms.some(m => m[1] !== c0 || m[2] !== p0 || m[3] !== n0)) continue
    if (ms.map(m => +m[4]).sort((a, b) => a - b).join() !== imgs.map((_, i) => i).join()) continue
    /*
     * ⚠️ 一組圖檔可能被**兩題共用**（承上題：第 N 題印圖、第 N+1 題沿用，
     * 兩題的 images 都指向 <...>_65_0..12）。這裡若用 Map.set 直接覆蓋，
     * 後面那題會把前面那題擠掉，重切結果就掛到錯的題上，而原本那題
     * 的碎片原封不動留著（實測 rt 115090 #65/#66 等 4 組就是這樣壞的）。
     * 所以一個題號要存成**陣列**，重切後整串一起換。
     */
    const kk = `${exam}|${c0}|${p0}`
    const mm = (index[kk] = index[kk] || new Map())
    if (!mm.has(Number(n0))) mm.set(Number(n0), { qs: [], file, imgs })
    const slot = mm.get(Number(n0))
    // 共用的前提是兩題的圖單一模一樣；只要有一題不同就整組放棄，不猜
    if (slot.imgs.join() !== imgs.join()) { slot.conflict = true; continue }
    slot.qs.push(q)
  }
}
console.log('候選（v3 切出且 >=2 張）:', Object.values(index).reduce((a, m) => a + m.size, 0), '題')

;(async () => {
  const mupdf = await import('mupdf')
  const dimCache = new Map()
  const widthOf = async f => {
    if (!dimCache.has(f)) {
      try { dimCache.set(f, (await sharp(path.join(IMG_OUT, f)).metadata()).width) }
      catch { dimCache.set(f, null) }
    }
    return dimCache.get(f)
  }

  const jobs = [], rejected = [], lost = []
  let scanned = 0
  for (const pdfName of fs.readdirSync(PDF_CACHE).filter(f => f.endsWith('.pdf'))) {
    const m = pdfName.match(/^(.+?)_(\d{5,6})_c([^_]+)_s(.+)\.pdf$/)
    if (!m) continue
    const [, exam, code] = m
    if (EXAM && exam !== EXAM) continue
    const cands = Object.keys(index).filter(k => k.startsWith(`${exam}|${code}|`))
    if (!cands.length) continue

    let buf; try { buf = fs.readFileSync(path.join(PDF_CACHE, pdfName)) } catch { continue }
    if (buf.length < 2000) continue
    let doc, pages
    try { ({ doc, pages } = await v3.extractPositions(buf)) } catch { continue }
    scanned++
    try {
      if (!pages.some(p => p.images.some(i => i.parts > 1))) continue
      // 重現 v3 的圖→題配對，但 bbox 已經是合併後的
      const perQ = new Map()
      for (let i = 0; i < pages.length; i++) {
        for (const img of pages[i].images) {
          const num = v3.matchImageToQuestion(img, pages[i], pages.slice(0, i))
          if (num == null) continue
          const a = perQ.get(num) || perQ.set(num, []).get(num)
          a.push({ pageIdx: i, bbox: { ...img.bbox }, parts: img.parts })
        }
      }
      // 指紋比對選出這份 PDF 對應的卷序
      let best = null
      for (const key of cands) {
        const hits = []
        for (const [num, cl] of perQ) {
          const e = index[key].get(num); if (!e || e.conflict) continue
          const parts = cl.reduce((a, c) => a + c.parts, 0)
          if (parts !== e.imgs.length) continue            // 碎片總數必須完全相同
          if (cl.length >= e.imgs.length) continue         // 張數不會變少 → 不是條紋問題
          hits.push({ num, cl, e })
        }
        if (!best || hits.length > best.hits.length) best = { key, hits }
      }
      if (!best || !best.hits.length) continue
      const pi = best.key.split('|')[2]
      for (const h of best.hits) {
        // 第二道：合併後寬度要跟現有碎片對得起來
        const w0 = await widthOf(h.e.imgs[0])
        const expect = Math.round((h.cl[0].bbox.w + 2 * MARGIN) * RENDER_SCALE)
        if (w0 == null || Math.abs(w0 - expect) > 6) {
          rejected.push(`${exam} ${code} p${pi} #${h.num} 寬度 ${w0} vs ${expect}`); continue
        }
        jobs.push({ exam, code, pi, num: h.num, qs: h.e.qs, file: h.e.file,
                    pdfName, clusters: h.cl, old: h.e.imgs })
      }
      // 順帶記錄：合併後才浮出來、但題庫一張圖都沒有的（本次不動）
      for (const [num, cl] of perQ)
        if (cl.some(c => c.parts > 1) && !index[best.key].has(num))
          lost.push(`${exam} ${code} p${pi} #${num} (${cl.map(c => c.parts)} 條)`)
    } finally {
      for (const p of pages) { try { p.mupdfPage.destroy?.() } catch {} }
      try { doc.destroy?.() } catch {}
    }
  }

  console.log(`掃描 PDF ${scanned} 份；對上並待修 ${jobs.length} 題；寬度不符而放棄 ${rejected.length} 題`)
  for (const r of rejected.slice(0, 10)) console.log('  ✗ ' + r)
  fs.writeFileSync(path.join(ROOT, '_tmp', 'refrag-jobs.json'), JSON.stringify(
    jobs.map(j => ({ exam: j.exam, code: j.code, pi: j.pi, num: j.num,
      舊: j.old.length, 新: j.clusters.length, 題數: j.qs.length,
      ids: j.qs.map(q => q.id), parts: j.clusters.map(c => c.parts) })), null, 1))
  fs.writeFileSync(path.join(ROOT, '_tmp', 'refrag-lost.json'), JSON.stringify(lost, null, 1))
  console.log(`（另記錄 ${lost.length} 題「PDF 有條狀圖、題庫卻一張都沒有」到 _tmp/refrag-lost.json，本次不動）`)
  if (!jobs.length) return

  let done = 0
  const byPdf = new Map()
  for (const j of jobs) (byPdf.get(j.pdfName) || byPdf.set(j.pdfName, []).get(j.pdfName)).push(j)
  for (const [pdfName, list] of byPdf) {
    const doc = mupdf.Document.openDocument(new Uint8Array(fs.readFileSync(path.join(PDF_CACHE, pdfName))), 'application/pdf')
    const pc = new Map()
    const getPage = i => { if (!pc.has(i)) pc.set(i, doc.loadPage(i)); return pc.get(i) }
    try {
      for (const j of list) {
        const urls = []
        for (let k = 0; k < j.clusters.length; k++) {
          const fname = `${j.exam}_${j.code}_${j.pi}_${j.num}_m${k}.webp`
          const dest = path.join(APPLY ? IMG_OUT : PREVIEW, fname)
          if (!await v3.cropImage(mupdf, getPage(j.clusters[k].pageIdx), j.clusters[k].bbox, dest)) { urls.length = 0; break }
          urls.push('/question-images/' + fname)
        }
        if (!urls.length) { console.log(`  !! 重切失敗 ${j.exam} ${j.code} #${j.num}`); continue }
        if (APPLY) { for (const q of j.qs) q.images = [...urls]; banks[j.file].dirty = true }
        done++
      }
    } finally {
      for (const pg of pc.values()) { try { pg.destroy?.() } catch {} }
      try { doc.destroy?.() } catch {}
    }
  }
  console.log(`重切 ${done} 題 → ${APPLY ? IMG_OUT : PREVIEW}`)
  if (APPLY) for (const [file, b] of Object.entries(banks)) {
    if (!b.dirty) continue
    fs.writeFileSync(path.join(ROOT, file), JSON.stringify(b.raw, null, 2) + '\n')
    console.log('  寫回 ' + file)
  }
})().catch(e => { console.error(e); process.exit(1) })
