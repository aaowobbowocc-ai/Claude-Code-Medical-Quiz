#!/usr/bin/env node
/**
 * 用原卷的「選項總表」校正**克漏字／閱讀測驗**題的答案。
 *
 * 為什麼不能用 fix-answers-by-option-text.js：那支靠 paperQuestions 逐題解出選項，
 * 但克漏字的選項不在題號底下，而是整段文章後面另印一張「選項總表」：
 *
 *     11 ⒜This ⒝That ⒞It ⒟They 12 ⒜exceeding ⒝excessive ⒞exacting ⒟exceptional …
 *
 * 所以那支對這種卷一律解不出選項、整卷靜默跳過（customs 107050 英文實測）。
 *
 * ⚠️ 總表的分隔符是 **PUA 圈號標記** U+E18C~U+E18F（＝ⒶⒷⒸⒹ，見 reference_option_markers）。
 *    不濾掉的話「exceedingexcessive…」跟原卷的「exceedingexcessive…」永遠對不上，
 *    而且是靜默對不上 —— 看起來像「這卷沒問題」。
 *
 * 判準（全部成立才改）：
 *   1. 題庫的四個選項**依序**以同一串出現在原卷裡（濾掉 PUA 標記與空白後做子字串比對）
 *      → 字母指的是同一個選項，官方答案的字母才能直接採用
 *   2. 四個選項都不是空的、互不相同，且合計長度 ≥ 20 字（避免短字串巧合命中）
 *   3. t=M「測驗式試題標準答案」沒有把這題標成「#」（更正題要看備註，不自己猜）
 * 任何一條不成立就不動。選項是文章碎片的題會自然落在第 1 條外面 ——
 * 那種要先修選項，不是改答案。
 *
 *   node scripts/fix-cloze-answers-by-option-table.js --exam=customs
 *   node scripts/fix-cloze-answers-by-option-table.js --exam=customs --apply
 */
const fs = require('fs')
const path = require('path')
const { resolvePaper, fetchSheet, pdfText } = require('./lib/moex-paper-resolve')
const { answerMap } = require('./lib/moex-answer-geo')
const { parseAnswerSheet } = require('./lib/moex-answer-sheet')
const { atomicWriteJson } = require('./lib/atomic-write')

const BK = path.join(__dirname, '..')
const APPLY = process.argv.includes('--apply')
const only = (process.argv.find(a => a.startsWith('--exam=')) || '').split('=')[1]

// 不是考選部來源，resolvePaper 對不到
const SKIP = new Set(['gsat', 'ast', 'driver-car', 'driver-moto', 'post-indoor', 'post-outdoor',
  'state-finance', 'state-hr', 'state-it', 'state-mgmt', 'teacher-elementary',
  'teacher-kindergarten', 'teacher-secondary', 'teacher-special', 'teacher-special-gifted'])

const EXAM = f => f === 'questions.json' ? 'doctor1' : f.replace('questions-', '').replace('.json', '')
/** 濾掉 PUA 圈號標記與所有空白，再 lower —— 比對選項文字用。 */
const nz = s => String(s == null ? '' : s)
  .normalize('NFKC')
  .replace(/[--]/g, '')
  .replace(/\s+/g, '')
  .toLowerCase()

const SEP = ''
/**
 * 同上，但把**選項標記 U+E18C~U+E18F 保留成分隔符**。
 *
 * ⚠️ 少了這一關會有假命中：選項是文章碎片的題，四格剛好是文章裡連續的四段，
 *    串起來本來就是文章的子字串（customs 107050 英文 #15 實測）。
 *    那種題的四格之間**沒有**選項標記，所以要求標記當分隔符就能擋掉 ——
 *    而它會落到「選項對不上」那一堆，正確地提示那題要先修選項。
 */
const nzKeepMarks = s => String(s == null ? '' : s)
  .normalize('NFKC')
  .replace(/[-]/g, SEP)
  .replace(/[--]/g, '')
  .replace(/\s+/g, '')
  .toLowerCase()

;(async () => {
  const files = fs.readdirSync(BK).filter(n => /^questions(-[a-z0-9-]*)?\.json$/.test(n) && !/\.bak/.test(n))
  const report = []
  let papers = 0, fixed = 0, noTable = 0, corrSkip = 0, failed = 0

  for (const f of files) {
    const exam = EXAM(f)
    if (SKIP.has(exam)) continue
    if (only && exam !== only) continue
    const data = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'))
    const arr = data.questions || data
    if (!Array.isArray(arr)) continue

    const groups = new Map()
    for (const q of arr) {
      if (!q.exam_code || !q.subject) continue
      const k = q.exam_code + '\u0000' + q.subject
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(q)
    }
    let changedHere = 0
    for (const [k, items] of groups) {
      const [code, subject] = k.split('\u0000')
      // 只處理英文卷（克漏字總表版型），其他科目沒有這種總表
      if (!/英文|外國語/.test(subject)) continue
      let p = null
      try { p = await resolvePaper({ exam, code: String(code), subject, year: String(items[0].roc_year), items }) } catch {}
      if (!p) { failed++; continue }
      let flat, ans, second = null
      try {
        const qbuf = await fetchSheet('Q', String(code), p.c, p.s)
        if (!qbuf) { failed++; continue }
        flat = nzKeepMarks(await pdfText(qbuf))
        ans = (await answerMap(String(code), p.c, p.s, items.length, subject)).map
        const mbuf = await fetchSheet('M', String(code), p.c, p.s)
        second = mbuf ? await parseAnswerSheet(mbuf) : null
      } catch { failed++; continue }
      papers++

      for (const q of items) {
        const off = ans.get(+q.number)
        if (!off || !/^[ABCD]$/.test(String(off))) continue
        if (String(q.answer) === String(off)) continue
        const opts = ['A', 'B', 'C', 'D'].map(L => String((q.options || {})[L] || ''))
        if (!opts.every(t => t.trim()) || new Set(opts.map(nz)).size !== 4) { noTable++; continue }
        // 四格之間必須隔著選項標記，才算「原卷的選項總表」
        const key = opts.map(nz).join(SEP)
        if (key.replace(//g, '').length < 20 || !flat.includes(key)) { noTable++; continue }
        if (second) {
          const kk = String(q.number).padStart(2, '0')
          const s2 = second[kk] != null ? second[kk] : second[q.number]
          if (!s2 || String(s2) !== String(off)) { corrSkip++; continue }
        }
        report.push({ exam, code, subject, n: q.number, from: q.answer, to: String(off),
          opts, stem: String(q.question).replace(/\s+/g, ' ').slice(0, 50) })
        if (APPLY) q.answer = String(off)
        fixed++; changedHere++
      }
    }
    if (changedHere) {
      console.log(`${exam}: 更正 ${changedHere} 題`)
      if (APPLY) atomicWriteJson(path.join(BK, f), data)
    }
  }

  fs.mkdirSync(path.join(BK, '_tmp'), { recursive: true })
  fs.writeFileSync(path.join(BK, '_tmp', 'cloze-answer-fix.json'), JSON.stringify(report, null, 2))
  console.log(`\n掃過 ${papers} 卷（${failed} 卷對不到或取卷失敗）`)
  console.log(`可安全更正 ${fixed} 題；選項在原卷總表裡對不上、不動 ${noTable} 題；`
    + `標準答案卷標「#」或兩來源不一致、不動 ${corrSkip} 題${APPLY ? '（已寫入）' : '（dry-run）'}`)
  console.log(`📄 ${path.join(BK, '_tmp', 'cloze-answer-fix.json')}`)
})()
