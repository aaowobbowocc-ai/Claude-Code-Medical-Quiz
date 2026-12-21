#!/usr/bin/env node
/**
 * 把「對不上題目」的 AI 參考解答下架（status=retracted）。
 *
 * retracted 在 ai.js 的 getCachedExplanation 會被當成快取沒中，所以下架之後
 * 那一題就等於沒有現成解說。清掉本身不花錢。
 *
 * ⚠️ 不照著 _tmp/stale-explanations.json 盲目改資料。每一列都會**重新抓現況、
 *    用 audit-stale-explanations.js 的同一套判準重驗一次**，還是壞的才下架。
 *    所以重跑安全，題目後來被修好也不會誤殺（見 feedback_fix_ledger_rerun）。
 *
 * 用法：
 *   node scripts/retract-stale-explanations.js            # 試跑，只列數字
 *   node scripts/retract-stale-explanations.js --apply
 *   node scripts/retract-stale-explanations.js --apply --exam=pharma1
 */
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { createClient } = require('@supabase/supabase-js')
const { coverage, BROKEN_PAT, BAD_COVER, QIDX } = require('./audit-stale-explanations.js')

const ROOT = path.join(__dirname, '..')
const LEDGER = path.join(ROOT, '_tmp', 'stale-explanations.json')
const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const EXAM = args.find(a => a.startsWith('--exam='))?.split('=')[1] || null
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

;(async () => {
  if (!fs.existsSync(LEDGER)) {
    console.error('找不到 ' + LEDGER + ' — 先跑 node scripts/audit-stale-explanations.js')
    process.exit(1)
  }
  const { findings } = JSON.parse(fs.readFileSync(LEDGER, 'utf8'))
  let cands = findings.filter(f => f.kind === 'mismatch' || f.kind === 'broken')
  if (EXAM) cands = cands.filter(f => f.cache_key.split(':')[1] === EXAM)
  console.log(`清單上 ${cands.length} 列，逐列重驗中…`)

  const CHUNK = 200
  let stillBad = [], healed = 0, gone = 0, already = 0
  for (let i = 0; i < cands.length; i += CHUNK) {
    const keys = cands.slice(i, i + CHUNK).map(f => f.cache_key)
    const { data, error } = await sb.from('ai_explanations')
      .select('cache_key,explanation_md,status').in('cache_key', keys)
    if (error) { console.error('DB 錯誤：', error.message); process.exit(1) }
    const seen = new Set()
    for (const r of data || []) {
      seen.add(r.cache_key)
      if (r.status === 'retracted') { already++; continue }
      const parts = r.cache_key.split(':')
      const q = QIDX.get(`${parts[1]}:${parts.slice(2).join(':')}`)
      if (!q) { stillBad.push(r.cache_key); continue }   // 題目不存在 → 本來就讀不到
      const md = r.explanation_md || ''
      const cov = coverage(q, md)
      if ((cov !== null && cov < BAD_COVER) || BROKEN_PAT.test(md)) stillBad.push(r.cache_key)
      else healed++
    }
    for (const k of keys) if (!seen.has(k)) gone++
    process.stdout.write(`\r  ${Math.min(i + CHUNK, cands.length)}/${cands.length}`)
  }
  console.log(`\n\n重驗結果：仍然壞的 ${stillBad.length}｜已經好了 ${healed}｜已下架過 ${already}｜列已不存在 ${gone}`)

  if (!APPLY) { console.log('\n[試跑] 未改任何資料。要下架請加 --apply'); return }

  let done = 0
  for (let i = 0; i < stillBad.length; i += CHUNK) {
    const slice = stillBad.slice(i, i + CHUNK)
    const { error } = await sb.from('ai_explanations')
      .update({ status: 'retracted', updated_at: new Date().toISOString() })
      .in('cache_key', slice)
    if (error) { console.error('\n更新失敗：', error.message); process.exit(1) }
    done += slice.length
    process.stdout.write(`\r  已下架 ${done}/${stillBad.length}`)
  }
  console.log(`\n✓ 完成：下架 ${done} 列`)
})()
