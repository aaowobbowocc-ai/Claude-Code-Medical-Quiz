#!/usr/bin/env node
/**
 * 把對話寫好的參考解答寫回 ai_explanations。
 *
 * 吃 export-explanation-batch.js 匯出的同一個檔，explanation_md 已填好。
 * 一併寫入 content_sha（migrations/022），所以之後題目再被修，這篇會自動失效。
 *
 * 用法：
 *   node scripts/import-explanations.js _tmp/explain-batch.json          # 試跑
 *   node scripts/import-explanations.js _tmp/explain-batch.json --apply
 */
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { createClient } = require('@supabase/supabase-js')
const { questionContentSha } = require('../explanation-sha')

const ROOT = path.join(__dirname, '..')
const args = process.argv.slice(2)
const FILE = args.find(a => !a.startsWith('--'))
const APPLY = args.includes('--apply')
const MODEL = 'claude-opus-5'
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

if (!FILE) { console.error('用法：node scripts/import-explanations.js <檔案> [--apply]'); process.exit(1) }

;(async () => {
  const rows = JSON.parse(fs.readFileSync(path.isAbsolute(FILE) ? FILE : path.join(ROOT, FILE), 'utf8'))
  const ready = [], skipped = []
  for (const r of rows) {
    const md = (r.explanation_md || '').trim()
    // 四段式格式檢查 —— 少一段就代表那題還沒寫完，不要半成品上線
    if (md.length < 80 || !md.includes('為什麼答案是') || !md.includes('排除其他選項')) {
      skipped.push(r.cache_key); continue
    }
    ready.push({
      cache_key: r.cache_key,
      explanation_md: md,
      model: MODEL,
      content_sha: questionContentSha({ question: r.question, options: r.options, answer: r.answer }),
      status: 'verified',
      upvotes: 0, downvotes: 0, hit_count: 0,
      updated_at: new Date().toISOString(),
    })
  }
  console.log(`可寫入 ${ready.length} 題｜還沒寫完 ${skipped.length} 題`)
  if (skipped.length) console.log('  未完成：', skipped.slice(0, 8).join(', ') + (skipped.length > 8 ? ' …' : ''))
  if (!APPLY) { console.log('\n[試跑] 未寫入。要寫入請加 --apply'); return }
  if (!ready.length) return

  // migrations/022 還沒跑的話 content_sha 欄位不存在 —— 退而求其次先把解說寫進去，
  // sha 之後補跑 backfill-explanation-sha.js 就好，不要因此卡住。
  let noShaColumn = false
  const CHUNK = 100
  for (let i = 0; i < ready.length; i += CHUNK) {
    let slice = ready.slice(i, i + CHUNK)
    if (noShaColumn) slice = slice.map(({ content_sha, ...rest }) => rest)
    let { error } = await sb.from('ai_explanations').upsert(slice, { onConflict: 'cache_key' })
    if (error && !noShaColumn && /content_sha/.test(error.message || '')) {
      noShaColumn = true
      console.warn('\n⚠ content_sha 欄位還不存在（migrations/022 還沒跑）— 先不帶 sha 寫入，之後補跑 backfill')
      ;({ error } = await sb.from('ai_explanations')
        .upsert(slice.map(({ content_sha, ...rest }) => rest), { onConflict: 'cache_key' }))
    }
    if (error) { console.error('\n寫入失敗：', error.message); process.exit(1) }
    process.stdout.write(`\r  已寫入 ${Math.min(i + CHUNK, ready.length)}/${ready.length}`)
  }
  console.log(`\n✓ 完成：${ready.length} 題，status=verified` + (noShaColumn ? '（未帶 content_sha，記得之後跑 backfill-explanation-sha.js）' : '、已帶 content_sha'))
})()
