#!/usr/bin/env node
/**
 * 教檢（教師資格考試）答案稽核：回官網抓**參考答案 PDF**，與題庫逐題比對。
 *
 * 為什麼需要單獨一支：教檢不是考選部來源（tqa.rcpet.edu.tw），
 * 所以 audit-answers-sitewide.js 與 audit-session-answers.js 都把它放在 SKIP 裡，
 * 等於 5 個考試 3,000 題的答案**從來沒有驗過**。
 * 好消息是教檢每一科都另外發一份「參考答案」PDF，是真正獨立的第二來源。
 *
 * 解析一律重用 scrape-teacher.js 的 parseAnswers / fetchListing，不另抄一份
 * （見 reference_moex_shared_libs 的教訓）。
 *
 * 會查兩件事：
 *   1. 題庫答案 ≠ 參考答案 → 答案錯
 *   2. 參考答案是**多個字母**（「B、D」＝官方送分、兩個都給分），
 *      但題庫只存了第一個字母 → 選另一個正解的使用者會被判錯。
 *      依 feedback_official_corrections，這種要寫成 "B,D"。
 *
 *   node scripts/audit-teacher-answers.js [--exam=teacher-secondary] [--apply]
 */
const fs = require('fs')
const path = require('path')
const pdfParse = require('pdf-parse')
const { fetchListing, request, parseAnswers, EXAMS, PAGE, YEARS } = require('./scrape-teacher')
const { atomicWriteJson } = require('./lib/atomic-write')

const BK = path.join(__dirname, '..')
const APPLY = process.argv.includes('--apply')
const only = (process.argv.find(a => a.startsWith('--exam=')) || '').split('=')[1]

;(async () => {
  const report = []
  let checked = 0, same = 0, wrong = 0, multi = 0, nocmp = 0, failed = 0

  for (const examId of Object.keys(EXAMS)) {
    if (only && examId !== only) continue
    const file = path.join(BK, `questions-${examId}.json`)
    if (!fs.existsSync(file)) { console.log(`  ✖ ${examId}: 題庫檔不存在`); continue }
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const arr = data.questions || data
    let changed = 0

    for (const year of YEARS) {
      let listing
      try { listing = await fetchListing(year, EXAMS[examId]) }
      catch (e) { continue }   // 該年沒辦或網站沒放
      for (const item of listing) {
        const mine = arr.filter(q => String(q.exam_code) === `${year}教檢` && q.subject === item.subject.name)
        if (!mine.length) continue
        let cells
        try {
          const aRes = await request('GET', item.aPdf, { headers: { Cookie: item.cookie, Referer: PAGE } })
          if (aRes.status !== 200) throw new Error('HTTP ' + aRes.status)
          cells = parseAnswers((await pdfParse(aRes.body)).text)
        } catch (e) { failed++; console.log(`  ✖ ${examId} ${year} ${item.subject.name}: 取參考答案失敗 ${e.message}`); continue }
        if (!cells.length) { failed++; continue }

        for (const q of mine) {
          const cell = cells[+q.number - 1]
          if (!cell || !cell.length) { nocmp++; continue }
          checked++
          // 官方只有一個答案
          if (cell.length === 1) {
            if (String(q.answer) === cell[0]) { same++; continue }
            wrong++
            report.push({ kind: '答案錯', exam: examId, year, subject: item.subject.name,
              n: q.number, from: q.answer, to: cell[0] })
            if (APPLY) { q.answer = cell[0]; changed++ }
            continue
          }
          // 官方多答案：題庫要寫成 "B,D" 才不會把另一個正解判錯
          const want = cell.join(',')
          if (String(q.answer) === want) { same++; continue }
          multi++
          report.push({ kind: '多答案只存一個', exam: examId, year, subject: item.subject.name,
            n: q.number, from: q.answer, to: want })
          if (APPLY) { q.answer = want; q.isMultiAnswer = true; changed++ }
        }
      }
    }
    if (changed) {
      console.log(`${examId}: 更正 ${changed} 題`)
      if (APPLY) atomicWriteJson(file, data)
    }
  }

  fs.mkdirSync(path.join(BK, '_tmp'), { recursive: true })
  fs.writeFileSync(path.join(BK, '_tmp', 'teacher-answer-audit.json'), JSON.stringify(report, null, 2))
  console.log(`\n比對 ${checked} 題：一致 ${same}｜答案錯 ${wrong}｜多答案只存一個 ${multi}`)
  console.log(`參考答案缺該題 ${nocmp}｜取卷失敗 ${failed}${APPLY ? '（已寫入）' : '（dry-run）'}`)
  console.log(`📄 ${path.join(BK, '_tmp', 'teacher-answer-audit.json')}`)
})()
