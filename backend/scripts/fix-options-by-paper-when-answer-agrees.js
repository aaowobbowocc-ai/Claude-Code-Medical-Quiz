#!/usr/bin/env node
/**
 * 修「答案不同、而且選項與原卷對不起來」中最安全的一類：
 *   題庫目前答案所指的「選項文字」== 考選部官方答案所指的「選項文字」
 * 代表只是選項文字/順序壞了，哪個內容是對的雙方一致。
 * 重建選項為原卷版本、答案改成官方字母，不會改變「哪個內容正確」。
 *
 * 每次執行都重新抓原卷重新解析（不寫死清單），可安全重跑：
 * 修好之後選項已等同原卷，條件 7 不成立就自動略過。
 *
 * 用法: node scripts/fix-options-by-paper-when-answer-agrees.js [--apply] [--input <json>]
 */
const fs = require('fs')
const BK = 'C:/Projects/examking/backend'
process.chdir(BK)
const { resolvePaper } = require(BK + '/scripts/lib/moex-paper-resolve')
const { paperQuestions } = require(BK + '/scripts/fill-civil-gaps')

const APPLY = process.argv.includes('--apply')
const iArg = process.argv.indexOf('--input')
const INPUT = iArg > -1 ? process.argv[iArg + 1] : '_tmp/answer-diff-option-mismatch.json'
const FILE = e => (e === 'doctor1' ? 'questions.json' : `questions-${e}.json`)

const nz = s => String(s == null ? '' : s).normalize('NFKC')
  .replace(/[\u2018\u2019\u02bb\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"')
  .replace(/（/g, '(').replace(/）/g, ')')
  .replace(/[\uE180-\uE1FF\uF000-\uF0FF]/g, '')
  .replace(/\s+/g, '').replace(/[，、]/g, ',').replace(/。/g, '.').toLowerCase()
const agree = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a))

;(async () => {
  const raw0 = JSON.parse(fs.readFileSync(INPUT, 'utf8'))
  const all = Array.isArray(raw0) ? raw0 : (raw0.items || [])
  const byPaper = new Map()
  for (const x of all) {
    const k = x.exam + '|' + x.code + '|' + x.subject
    if (!byPaper.has(k)) byPaper.set(k, [])
    byPaper.get(k).push(x)
  }
  const banks = new Map()
  const load = e => {
    if (!banks.has(e)) banks.set(e, JSON.parse(fs.readFileSync(FILE(e), 'utf8')))
    return banks.get(e)
  }
  let fixed = 0, skipped = 0
  const changedExams = new Set()

  for (const [k, list] of byPaper) {
    const [exam, code, subject] = k.split('|')
    const bank = load(exam)
    const arr = bank.questions || bank
    const items = arr.filter(q => String(q.exam_code) === code && q.subject === subject)
    if (!items.length) { skipped += list.length; continue }
    let p = null
    try { p = await resolvePaper({ exam, code, subject, year: String(items[0].roc_year), items }) } catch (_) {}
    if (!p) { console.log('SKIP ' + k + ' 對不到官方卷'); skipped += list.length; continue }
    let parsed = null
    try { parsed = await paperQuestions(code, p.c, p.s) } catch (e) {
      console.log('SKIP ' + k + ' 原卷解析失敗 ' + e.message); skipped += list.length; continue
    }

    for (const x of list) {
      const q = items.find(y => +y.number === +x.n)
      const o = parsed && parsed.get(+x.n)
      const tag = `${exam} ${code} ${subject} #${x.n}`
      // 1 原卷解得出這一題
      if (!q || !o || !o.options) { skipped++; continue }
      const keys = Object.keys(q.options || {}).sort()
      const pk = Object.keys(o.options).sort()
      // 2 選項格數與字母完全一致
      if (!keys.length || keys.join('') !== pk.join('')) { skipped++; continue }
      const pv = keys.map(L => String(o.options[L] || ''))
      const bv = keys.map(L => String((q.options || {})[L] || ''))
      // 3 原卷每格非空
      if (pv.some(v => !nz(v))) { skipped++; continue }
      // 4 原卷每格互異（擋掉字型壓扁成 ①①①、整卷重複）
      if (new Set(pv.map(nz)).size !== pv.length) { skipped++; continue }
      // 5 原卷沒有吃到別題（某格長度異常，典型是下一題黏上來）
      const lens = pv.map(v => nz(v).length).sort((a, b) => a - b)
      const med = lens[Math.floor(lens.length / 2)]
      if (lens[lens.length - 1] > Math.max(60, med * 3)) { skipped++; continue }
      // 6 官方答案所指文字 == 題庫答案所指文字
      const bi = keys.indexOf(String(x.ours)), oi = keys.indexOf(String(x.off))
      if (bi < 0 || oi < 0 || !agree(nz(pv[oi]), nz(bv[bi]))) { skipped++; continue }
      // 7 選項真的不一樣才動（修好後重跑會停在這裡）
      if (keys.every((L, i) => nz(bv[i]) === nz(pv[i]))) { skipped++; continue }

      console.log(`\nFIX ${tag}  答案 ${x.ours} → ${x.off}（兩邊都指「${nz(pv[oi]).slice(0, 24)}」）`)
      for (let i = 0; i < keys.length; i++) {
        const same = nz(bv[i]) === nz(pv[i])
        console.log(`   ${keys[i]}${same ? ' = ' : ' → '}${(bv[i] || '(空)').replace(/\s+/g, ' ').slice(0, 40).padEnd(42)}${same ? '' : '卷: ' + pv[i].replace(/\s+/g, ' ').slice(0, 40)}`)
      }
      if (APPLY) {
        const no = {}
        for (let i = 0; i < keys.length; i++) no[keys[i]] = pv[i]
        q.options = no
        q.answer = String(x.off)
        changedExams.add(exam)
      }
      fixed++
    }
  }

  if (APPLY) for (const e of changedExams) fs.writeFileSync(FILE(e), JSON.stringify(banks.get(e), null, 2) + '\n', 'utf8')
  console.log(`\n${APPLY ? '已修' : '可修'} ${fixed} 題；不符合條件、不動 ${skipped} 題${APPLY ? '' : '（dry-run）'}`)
})().catch(e => { console.error(e); process.exit(1) })
