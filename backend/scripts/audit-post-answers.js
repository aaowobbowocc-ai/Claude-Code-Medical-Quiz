#!/usr/bin/env node
/**
 * 郵政（中華郵政）答案稽核：拿**今天的** post-parser 重新解析已快取的來源 PDF，
 * 與題庫的答案逐題比對。
 *
 * 郵政的試題與答案同源（題號前綴【X】就是答案，見 lib/post-parser.js），
 * 所以沒有「獨立第二來源」可比。這一支檢的是**解析漂移**：
 * 題庫是 2026-05 用當時的 parser 建的，parser 之後改過好幾次
 * （interpretMarker 的裁決、送分寫法…），舊題庫可能留著舊解析的結果。
 *
 * 比對一律用**題幹文字**配對，不信題號 —— 題號在重新解析後可能位移
 * （見 project_report_triage 的教訓：比對要用 question_text 不能用 id）。
 *
 *   node scripts/audit-post-answers.js [--apply]
 */
const fs = require('fs')
const path = require('path')
const { parsePostPdf } = require('./lib/post-parser')
const { atomicWriteJson } = require('./lib/atomic-write')

const BK = path.join(__dirname, '..')
const APPLY = process.argv.includes('--apply')
const CACHES = [path.join(BK, '_tmp', 'post-cache'), path.join(BK, '_tmp', 'post-official-cache')]
const nz = s => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').toLowerCase()

;(async () => {
  // 把所有快取 PDF 重新解析，建「題幹 → 答案」索引
  const fresh = new Map()
  let pdfs = 0, parsedQ = 0
  for (const dir of CACHES) {
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      if (!/\.pdf$/i.test(name)) continue
      const buf = fs.readFileSync(path.join(dir, name))
      let qs = []
      try { qs = (await parsePostPdf(buf)) || [] } catch { continue }
      if (!Array.isArray(qs)) continue
      pdfs++
      for (const q of qs) {
        if (!q || !q.question) continue
        parsedQ++
        const k = nz(q.question)
        if (k.length < 12) continue
        // 同一題在多份 PDF 出現是常態；答案不一致就記成衝突、不採用
        if (fresh.has(k) && fresh.get(k) !== (q.answer || null)) fresh.set(k, '\u0000CONFLICT')
        else if (!fresh.has(k)) fresh.set(k, q.answer || null)
      }
    }
  }
  console.log(`重新解析 ${pdfs} 份 PDF，解出 ${parsedQ} 題，去重後 ${fresh.size} 個題幹`)

  const report = []
  let checked = 0, same = 0, diff = 0, nocmp = 0, conflict = 0
  for (const exam of ['post-indoor', 'post-outdoor']) {
    const file = path.join(BK, `questions-${exam}.json`)
    if (!fs.existsSync(file)) continue
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const arr = data.questions || data
    let changed = 0
    for (const q of arr) {
      const v = fresh.get(nz(q.question))
      if (v === undefined) { nocmp++; continue }
      if (v === '\u0000CONFLICT') { conflict++; continue }
      if (v == null) { nocmp++; continue }
      checked++
      if (String(q.answer) === String(v)) { same++; continue }
      diff++
      report.push({ exam, code: q.exam_code, subject: q.subject, n: q.number,
        from: q.answer, to: String(v), stem: String(q.question).replace(/\s+/g, ' ').slice(0, 50) })
      if (APPLY) { q.answer = String(v); changed++ }
    }
    if (changed) { console.log(`${exam}: 更正 ${changed} 題`); if (APPLY) atomicWriteJson(file, data) }
  }
  fs.writeFileSync(path.join(BK, '_tmp', 'post-answer-audit.json'), JSON.stringify(report, null, 2))
  console.log(`\n比對 ${checked} 題：一致 ${same}｜不符 ${diff}`)
  console.log(`配不到題幹 ${nocmp}｜多份 PDF 答案互相衝突、不採用 ${conflict}${APPLY ? '（已寫入）' : '（dry-run）'}`)
  console.log(`📄 ${path.join(BK, '_tmp', 'post-answer-audit.json')}`)
})()
