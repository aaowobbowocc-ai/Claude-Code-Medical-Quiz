#!/usr/bin/env node
/**
 * 駕照（公路局）答案稽核：拿**今天的** parse-driver-license 重新解析
 * _driver_license/ 下的官方題庫 PDF，與題庫的答案逐題比對。
 *
 * 駕照的答案就印在官方題庫 PDF 上，沒有獨立的答案卷，所以這一支檢的是
 * **解析漂移**：題庫是 2026-05 建的，之後合併了危險感知題也人工修補過，
 * 而解析器也改過。audit-answers-sitewide.js 把 driver-* 放在 SKIP 裡
 * （確實不是考選部來源），所以這 2,277 題的答案從來沒有再驗過。
 *
 * ⚠️ 比對一律用**題幹文字**配對，不信題號 —— 合併危險感知題之後題號已經重編。
 * ⚠️ 只報告、預設不寫入；駕照是三選一（A/B/C）與是非題（A=○ B=✕），
 *    不要用四選一的假設去判。
 *
 *   node scripts/audit-driver-answers.js [--apply]
 */
const fs = require('fs')
const path = require('path')
const { parseMoto, parseCarChoice, parseCarTF, parseCarSignsTF } = require('./parse-driver-license')
const { atomicWriteJson } = require('./lib/atomic-write')

const BK = path.join(__dirname, '..')
const APPLY = process.argv.includes('--apply')
const nz = s => String(s == null ? '' : s).normalize('NFKC')
  .replace(/[（）]/g, c => (c === '（' ? '(' : ')'))
  .replace(/\s+/g, '').replace(/[，、]/g, ',').replace(/[。]/g, '.').toLowerCase()

;(async () => {
  const sets = {
    'driver-moto': [await parseMoto()],
    'driver-car': [await parseCarChoice(), await parseCarTF(), await parseCarSignsTF()],
  }
  const report = []
  let checked = 0, same = 0, diff = 0, nocmp = 0, dup = 0

  for (const exam of Object.keys(sets)) {
    const fresh = new Map()
    for (const list of sets[exam]) for (const q of list || []) {
      if (!q || !q.question || !q.answer) continue
      const k = nz(q.question)
      if (k.length < 8) continue
      if (fresh.has(k) && fresh.get(k) !== q.answer) { fresh.set(k, '\u0000CONFLICT'); continue }
      if (!fresh.has(k)) fresh.set(k, q.answer)
    }
    const file = path.join(BK, `questions-${exam}.json`)
    if (!fs.existsSync(file)) continue
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const arr = data.questions || data
    let changed = 0
    for (const q of arr) {
      const v = fresh.get(nz(q.question))
      if (v === undefined) { nocmp++; continue }
      if (v === '\u0000CONFLICT') { dup++; continue }
      checked++
      if (String(q.answer) === String(v)) { same++; continue }
      diff++
      report.push({ exam, n: q.number, subject: q.subject, from: q.answer, to: String(v),
        stem: String(q.question).replace(/\s+/g, ' ').slice(0, 54),
        opts: q.options })
      if (APPLY) { q.answer = String(v); changed++ }
    }
    console.log(`${exam}: 重新解析 ${fresh.size} 個題幹，題庫 ${arr.length} 題${changed ? `，更正 ${changed} 題` : ''}`)
    if (changed && APPLY) atomicWriteJson(file, data)
  }

  fs.mkdirSync(path.join(BK, '_tmp'), { recursive: true })
  fs.writeFileSync(path.join(BK, '_tmp', 'driver-answer-audit.json'), JSON.stringify(report, null, 2))
  console.log(`\n比對 ${checked} 題：一致 ${same}｜不符 ${diff}`)
  console.log(`配不到題幹 ${nocmp}｜同題幹答案衝突、不採用 ${dup}${APPLY ? '（已寫入）' : '（dry-run）'}`)
  console.log(`📄 ${path.join(BK, '_tmp', 'driver-answer-audit.json')}`)
})()
