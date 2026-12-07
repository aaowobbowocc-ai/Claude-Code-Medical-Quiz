#!/usr/bin/env node
/**
 * 拿大考中心的**官方答案卷**校正學測／分科題庫的 answer 欄位。
 *
 * 為什麼需要這支：2026-12 稽核發現學測 100 年的自然／社會／國文三卷，
 * 題號與題幹、選項都跟原卷一字不差，但 answer 整批是錯的
 * （國文是往後錯一格，自然／社會是散亂錯）。這種壞法沒有任何外顯症狀：
 * 使用者選對會被判錯，而既有的「缺題／缺選項」稽核完全看不到。
 *
 * ⚠️ 只有在**題號可信**時才能這樣修。比字母之前請先確認：
 *      1. 題庫的題號跟原卷對得上（別拿鄰題的答案去蓋）
 *      2. 選項順序跟原卷一致（選項被打散的話，字母不同不代表答案錯，
 *         見 procedure_answer_dispute_check）
 *    這支只動 answer，不動題幹與選項；判斷不了的一律跳過並印出來。
 *
 * 這支是「每次都回去讀官方答案卷」而不是硬編一份清單，所以重跑安全、
 * 不會把後來的人工修正蓋回去（見 feedback_fix_ledger_rerun）。
 *
 *   node scripts/fix-ceec-answers.js --exam gsat --year 100            # dry-run
 *   node scripts/fix-ceec-answers.js --exam gsat --year 100 --apply
 *   node scripts/fix-ceec-answers.js --exam gsat --year 100 --subject 國文 --apply
 */
const fs = require('fs')
const path = require('path')
const https = require('https')
const { REGISTRY, BASE } = require('./scrape-ceec')

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d }
const EXAM = arg('--exam', 'gsat')
const YEAR = arg('--year', null)
const ONLY = arg('--subject', null)
const APPLY = process.argv.includes('--apply')
const BK = path.join(__dirname, '..')
const CACHE = path.join(BK, '_tmp', 'ceec-pdf')

const SUBJ = {
  國文: 'zh', 英文: 'en', 社會: 'social', 自然: 'science',
  歷史: 'history', 地理: 'geography', 公民: 'civics', 公民與社會: 'civics',
  物理: 'physics', 化學: 'chemistry', 生物: 'biology', 數學甲: 'mathA', 數學乙: 'mathB',
}

const get = (url) => new Promise((res, rej) => {
  https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 120000 }, r => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
      r.resume(); return res(get(new URL(r.headers.location, url).href))
    }
    if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)) }
    const cs = []; r.on('data', c => cs.push(c)); r.on('end', () => res(Buffer.concat(cs)))
  }).on('error', rej)
})

// 答案卷是「題號｜答案」成對的多欄表格：答案跟題號同一列 y，就在右邊 ~20-90pt
async function officialAnswers(mupdf, exam, year, tag) {
  fs.mkdirSync(CACHE, { recursive: true })
  const fp = path.join(CACHE, `${exam}_${year}_${tag}_ans.pdf`)
  let buf
  if (fs.existsSync(fp)) buf = fs.readFileSync(fp)
  else {
    const rel = REGISTRY[exam]?.years?.[String(year)]?.[tag]?.a
    if (!rel) return null
    buf = await get(BASE + rel)
    fs.writeFileSync(fp, buf)
  }
  const doc = mupdf.Document.openDocument(new Uint8Array(buf), 'application/pdf')
  const out = new Map()
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON())
    const cells = []
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = String(l.text || '').trim()
      if (t) cells.push({ y: l.bbox.y, x: l.bbox.x, t })
    }
    for (const c of cells) {
      if (!/^\d{1,3}$/.test(c.t)) continue
      const n = Number(c.t)
      if (n < 1 || n > 120) continue
      // 「B 或D」是大考中心的**雙答案**裁決（兩個都給分），不是壞字；
      // 下面 parseCell 會把它跟單一答案分開處理
      const a = cells.find(d => Math.abs(d.y - c.y) <= 4 && d.x > c.x + 20 && d.x < c.x + 90
        && /^[A-E]{1,5}(\s*或\s*[A-E]{1,5})?$/.test(d.t))
      if (a && !out.has(n)) out.set(n, parseCell(a.t))
    }
  }
  return out
}

const norm = (s) => String(s || '').replace(/[^A-E]/g, '').split('').sort().join('')

// 答案格 → { set, dual }。set 是排序後的字母；dual 代表「X 或 Y」兩者皆可。
// 「BD 或ABD」這種**多選題的兩組答案**沒辦法用一個 answer 欄位表達，回 null 讓上層跳過。
function parseCell(t) {
  const m = /^([A-E]{1,5})\s*或\s*([A-E]{1,5})$/.exec(String(t).trim())
  if (!m) return { set: String(t).replace(/[^A-E]/g, '').split('').sort().join(''), dual: false }
  if (m[1].length !== 1 || m[2].length !== 1) return null
  return { set: [m[1], m[2]].sort().join(''), dual: true }
}

;(async () => {
  const mupdf = await import('mupdf')
  const reg = REGISTRY[EXAM]
  if (!reg) { console.log('不認得的考試: ' + EXAM); process.exit(1) }
  const FILE = path.join(BK, reg.outputFile)
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  const arr = raw.questions || raw

  const groups = new Map()
  for (const q of arr) {
    const year = String(q.exam_code || '').replace(/^\D+_?/, '')
    if (YEAR && year !== String(YEAR)) continue
    if (ONLY && q.subject !== ONLY) continue
    const k = year + '|' + q.subject
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(q)
  }
  if (!groups.size) { console.log('沒有符合條件的題'); return }

  let changed = 0, same = 0, skipped = 0
  for (const [k, list] of groups) {
    const [year, subject] = k.split('|')
    const tag = SUBJ[subject]
    if (!tag) { console.log(`✖ ${EXAM} ${year} ${subject}: 不認得科目，跳過`); skipped += list.length; continue }
    let official = null
    try { official = await officialAnswers(mupdf, EXAM, year, tag) } catch (e) {
      console.log(`✖ ${EXAM} ${year} ${subject}: 取答案卷失敗 ${e.message}`); skipped += list.length; continue
    }
    if (!official || !official.size) { console.log(`✖ ${EXAM} ${year} ${subject}: 答案卷解不出答案，跳過`); skipped += list.length; continue }

    const fixes = []
    for (const q of list) {
      const rec = official.get(Number(q.number))
      if (!rec) { skipped++; continue }
      if (rec === null) {
        console.log(`  ⚠ #${q.number}: 官方是多選題的兩組答案，一個 answer 欄位表達不了 → 跳過`)
        skipped++; continue
      }
      const o = rec.set
      if (norm(q.answer) === o) { same++; continue }
      // 雙答案：任一個字母都算對，所以題庫已經填其中之一時不算錯，但要補成 "B,D" 才不會判錯另一個
      if (rec.dual && o.includes(norm(q.answer)) && norm(q.answer).length === 1) {
        // 落到下面一起改成 "B,D"
      }
      // 官方答案的字母超出題庫既有選項格 → 很可能是選項沒收齊（第五格沒進來），
      // 這種不能只改答案，要先把選項補回去，所以在這裡擋掉
      const keys = Object.keys(q.options || {})
      const outside = o.split('').filter(L => !keys.includes(L))
      if (outside.length) {
        console.log(`  ⚠ #${q.number}: 官方答案 ${o} 有 ${outside.join('')} 格，題庫只有 ${keys.join('')} → 跳過（要先補選項）`)
        skipped++; continue
      }
      fixes.push({ q, from: q.answer, to: o.length > 1 ? o.split('').join(',') : o, dual: rec.dual })
    }
    console.log(`\n=== ${EXAM} ${year} ${subject}：相符 ${list.length - fixes.length}，要改 ${fixes.length} ===`)
    for (const f of fixes) console.log(`  #${f.q.number}  ${JSON.stringify(f.from)} → ${JSON.stringify(f.to)}${f.dual ? '  （官方雙答案，兩者皆可）' : ''}`)
    if (APPLY) for (const f of fixes) {
      f.q.answer = f.to
      // 雙答案走 isMultiAnswer（更正後兩解），不是 is_multi（真複選），別搞混
      if (f.dual) f.q.isMultiAnswer = true
    }
    changed += fixes.length
  }

  if (APPLY && changed) {
    if (raw.metadata) raw.metadata.last_updated = new Date().toISOString()
    fs.writeFileSync(FILE, JSON.stringify(raw, null, 2) + String.fromCharCode(10))
  }
  console.log(`\n合計：改 ${changed} 題，原本就相符 ${same} 題，跳過 ${skipped} 題${APPLY ? '（已寫入）' : '（dry-run，沒寫檔）'}`)
})()
