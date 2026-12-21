#!/usr/bin/env node
/**
 * AI 參考解答「對不上題目」稽核
 *
 * 背景（2026-12-21 使用者回報兩題）：
 *   doctor2 111080 #57（骨科外傷）的解答在講代謝症候群／adiponectin
 *   doctor2 111080 #58（髖臼）的解答開頭寫「題目選項A僅為『acetabulum）』，顯然是未完成的選項」
 *
 * 根因只有一個：ai_explanations 的 cache_key 是 `exam:<examId>:<questionId>`，
 * **只認 id，不認內容**。這一年修了幾千題（選項重建、碎片合併、位移修正、
 * 跨科目覆蓋回填…），而「重建一律就地覆寫保留 id」，所以題目換了內容、
 * id 沒變 → 舊解答原封不動留著，永遠不會失效。兩種外顯症狀：
 *   A. 當初那個 id 上放的是**別題**（跨科目覆蓋時期）→ 整篇在講另一題
 *   B. 當初那題的**選項是壞的** → 解答在評論一段已經不存在的爛文字
 *
 * 偵測一律零成本、不打任何 AI：
 *   orphan   cache_key 指到的題目已經不存在
 *   broken   解答自己說題目/選項不完整（症狀 B 的自白）
 *   mismatch 解答引用的選項文字對不上現行選項（症狀 A）
 *
 * 用法：
 *   node scripts/audit-stale-explanations.js --sample=3000   # 先看命中率分布
 *   node scripts/audit-stale-explanations.js                 # 全站，寫 _tmp/stale-explanations.json
 *   node scripts/audit-stale-explanations.js --exam=doctor2
 *
 * ⚠️ 這支**只稽核不改任何東西**。要讓壞解答下架是另一個決定（會花錢重生），
 *    不要在這支裡面加 --apply。
 */
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { createClient } = require('@supabase/supabase-js')

const ROOT = path.join(__dirname, '..')
const args = process.argv.slice(2)
const SAMPLE = parseInt(args.find(a => a.startsWith('--sample='))?.split('=')[1] || '0')
const EXAM = args.find(a => a.startsWith('--exam='))?.split('=')[1] || null
const OUT = path.join(ROOT, '_tmp', 'stale-explanations.json')

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

// ── 題庫索引 ────────────────────────────────────────────────────────────────
// key: `<bankId>:<questionId>`，bankId 可能是 exam id 或 shared bank id
const QIDX = new Map()
function loadBank(bankId, file) {
  const fp = path.join(ROOT, file)
  if (!fs.existsSync(fp)) return 0
  const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
  const arr = Array.isArray(raw) ? raw : (raw.questions || [])
  let n = 0
  for (const q of arr) {
    if (q.id === undefined || q.id === null) continue
    QIDX.set(`${bankId}:${q.id}`, q)
    n++
  }
  return n
}
for (const f of fs.readdirSync(path.join(ROOT, 'exam-configs'))) {
  if (!f.endsWith('.json')) continue
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam-configs', f), 'utf8'))
  if (cfg.questionsFile) loadBank(cfg.id, cfg.questionsFile)
}
const sbDir = path.join(ROOT, 'shared-banks')
if (fs.existsSync(sbDir)) {
  for (const f of fs.readdirSync(sbDir)) {
    if (!f.endsWith('.json')) continue
    loadBank(path.basename(f, '.json'), path.join('shared-banks', f))
  }
}
console.log(`題庫索引：${QIDX.size} 題`)

// ── 正規化 ──────────────────────────────────────────────────────────────────
// NFKC 會把 ①→1、全形→半形，這裡只拿來做「文字對不對得上」的比較，
// 不回寫任何東西，所以不必擔心 project_kangxi_radicals 那個毀掉圈號的坑。
const nz = s => String(s || '').normalize('NFKC').replace(/[\s\u3000]/g, '')

/*
 * 偵測指標：**題目詞彙覆蓋率**。
 *
 * 第一版拿「解說裡引用的選項文字」去跟現行選項比前綴，整批假陽性——
 * AI 很常改寫而不是照抄（選項「鐙骨肌拉緊時」被寫成「鐙骨肌（stapedius
 * muscle）收縮時」），前綴一定對不上，但解說其實完全正確。
 *
 * 改成算題目（題幹＋選項）的中文 bigram 有多少出現在解說裡。解說本來就會
 * 覆述題目，所以正常值很高；整篇在講**另一題**的時候會掉到接近 0。
 * 校準（2026-12-21）：
 *   doctor2 115020917 整篇講別題 → 0.028
 *   doctor2 115020918 題目壞掉但主題對 → 0.307
 *   audiologist 三題正常 → 0.346 / 0.458 / 0.46
 * 只有中文 bigram 算數；數學/英文題 bigram 太少，一律跳過不判（unscorable）。
 */
function grams(s) {
  const t = nz(s)
  const g = new Set()
  for (let i = 0; i < t.length - 1; i++) {
    const a = t[i], b = t[i + 1]
    if (/[\u4e00-\u9fff]/.test(a) && /[\u4e00-\u9fff]/.test(b)) g.add(a + b)
  }
  return g
}
const MIN_GRAMS = 12        // 題目中文 bigram 少於這個數就不判，避免短題假警報
const BAD_COVER = 0.12      // 低於此值視為「在講另一題」

function coverage(q, md) {
  const qt = grams(String(q.question || '') + Object.values(q.options || {}).join(''))
  if (qt.size < MIN_GRAMS) return null
  const et = grams(md)
  let hit = 0
  for (const g of qt) if (et.has(g)) hit++
  return hit / qt.size
}

// 解說自己承認題目壞掉的說法 —— 這類解說主題是對的（覆蓋率正常），
// 但它在評論一段**已經被修掉**的爛文字，所以要另外一條規則抓。
const BROKEN_PAT = /(未完成的選項|選項.{0,6}不完整|題目.{0,6}不完整|題幹.{0,6}不完整|無法判斷其內容|選項內容缺失|題目似乎有誤|題目可能有誤|選項文字不全|顯然是殘缺|出現亂碼|題目敘述不全)/

// 被 require 進來時不要自己跑整場稽核
if (require.main === module) (async () => {
  // ⚠️ 不要用 .range(from, from+N) 翻頁：Supabase 在 offset 十幾萬列時
  // 會丟 "canceling statement due to statement timeout"，而且是**掃到一半**
  // 才丟，前面的統計看起來很正常，很容易誤以為跑完了。改用 keyset 分頁
  // （cache_key > 上一頁最後一筆），每頁都是 index scan，offset 永遠是 0。
  const PAGE = 1000
  let cursor = ''
  const stats = { total: 0, orphan: 0, broken: 0, mismatch: 0, ok: 0, unscorable: 0, skipped: 0 }
  const hist = {}
  const findings = []
  for (;;) {
    const { data, error } = await sb.from('ai_explanations')
      .select('cache_key,explanation_md,status')
      .gt('cache_key', cursor)
      .order('cache_key')
      .limit(PAGE)
    if (error) { console.error('DB 錯誤：', error.message); break }
    if (!data || !data.length) break
    for (const r of data) {
      const parts = r.cache_key.split(':')
      if (parts.length < 3) { stats.skipped++; continue }
      const bankId = parts[1], qid = parts.slice(2).join(':')
      if (EXAM && bankId !== EXAM) continue
      stats.total++
      const q = QIDX.get(`${bankId}:${qid}`)
      if (!q) {
        stats.orphan++
        findings.push({ cache_key: r.cache_key, kind: 'orphan', status: r.status })
        continue
      }
      const md = r.explanation_md || ''
      const cov = coverage(q, md)
      if (cov !== null) {
        const bucket = Math.min(9, Math.floor(cov * 20))   // 0.05 一格
        hist[bucket] = (hist[bucket] || 0) + 1
      }
      if (cov !== null && cov < BAD_COVER) {
        stats.mismatch++
        findings.push({ cache_key: r.cache_key, kind: 'mismatch', status: r.status, cover: +cov.toFixed(3), number: q.number, exam_code: q.exam_code, subject: q.subject })
        continue
      }
      if (BROKEN_PAT.test(md)) {
        stats.broken++
        findings.push({ cache_key: r.cache_key, kind: 'broken', status: r.status, detail: md.match(BROKEN_PAT)[1], cover: cov === null ? null : +cov.toFixed(3), number: q.number, exam_code: q.exam_code, subject: q.subject })
        continue
      }
      if (cov === null) stats.unscorable++
      else stats.ok++
    }
    cursor = data[data.length - 1].cache_key
    if (stats.total % 20000 < PAGE) console.log(`  …已掃 ${stats.total}`)
    if (data.length < PAGE) break
    if (SAMPLE && stats.total >= SAMPLE) break
  }
  console.log('\n─── 結果 ───')
  console.log(JSON.stringify(stats, null, 1))
  console.log('覆蓋率分布（每格 0.05，第 9 格 = 0.45 以上）:')
  for (let i = 0; i < 10; i++) console.log('  ' + (i * 0.05).toFixed(2) + '–' + (i === 9 ? '1.00' : ((i + 1) * 0.05).toFixed(2)) + '  ' + (hist[i] || 0))
  fs.writeFileSync(OUT, JSON.stringify({ stats, hist, findings }, null, 1))
  console.log(`\n明細寫入 ${OUT}（${findings.length} 筆）`)
})()

// 給 retract-stale-explanations.js 共用 —— 下架前要用**同一套判準**重驗一次，
// 不要讓它照著 _tmp 的舊清單盲目改資料（見 feedback_fix_ledger_rerun）。
module.exports = { coverage, BROKEN_PAT, BAD_COVER, QIDX }
