#!/usr/bin/env node
/**
 * 回填 ai_explanations.content_sha。
 *
 * ⚠️ 跑 migrations/022 之後**第一件要做的事**。在回填完成之前，每一列的
 *    content_sha 都是 NULL，ai.js 一律視為有效（所以不會誤殺）；但也代表
 *    內容指紋還沒開始保護任何東西。
 *
 * 回填 = 承認「現在這些解說對應的就是現在這版題目」。所以要**先把已知的壞解說
 * 下架**（scripts/retract-stale-explanations.js）再跑這支，否則會把壞的一起蓋章。
 * 本腳本預設跳過 status=retracted 的列。
 *
 * 用法：
 *   node scripts/backfill-explanation-sha.js --probe    # 只動 1 列，驗證不會洗掉其他欄位
 *   node scripts/backfill-explanation-sha.js            # 試跑，只統計
 *   node scripts/backfill-explanation-sha.js --apply
 */
require('dotenv').config()
const { createClient } = require('@supabase/supabase-js')
const { questionContentSha } = require('../explanation-sha')
const { QIDX } = require('./audit-stale-explanations.js')

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const PROBE = args.includes('--probe')
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const shaFor = (cacheKey) => {
  const parts = cacheKey.split(':')
  if (parts.length < 3) return null
  const q = QIDX.get(`${parts[1]}:${parts.slice(2).join(':')}`)
  return q ? questionContentSha(q) : null
}

;(async () => {
  // ── --probe：upsert 只帶部分欄位時，其他欄位會不會被洗掉？先在一列上證明。
  if (PROBE) {
    const { data } = await sb.from('ai_explanations')
      .select('cache_key,explanation_md,status,upvotes,hit_count,model')
      .neq('status', 'retracted').limit(1)
    const before = data && data[0]
    if (!before) { console.log('撈不到樣本列'); return }
    const sha = shaFor(before.cache_key)
    if (!sha) { console.log('樣本列對不到題目，換一列再試'); return }
    const { error } = await sb.from('ai_explanations')
      .upsert({ cache_key: before.cache_key, content_sha: sha }, { onConflict: 'cache_key' })
    if (error) { console.error('upsert 失敗：', error.message); return }
    const { data: after } = await sb.from('ai_explanations')
      .select('cache_key,explanation_md,status,upvotes,hit_count,model,content_sha')
      .eq('cache_key', before.cache_key).maybeSingle()
    const same = ['explanation_md', 'status', 'upvotes', 'hit_count', 'model']
      .every(k => String(after[k]) === String(before[k]))
    console.log('樣本：', before.cache_key)
    console.log('其他欄位完好：', same ? '✅ 是' : '❌ 否 —— 不要用 upsert 回填，改逐列 update')
    console.log('content_sha 已寫入：', after.content_sha === sha ? '✅' : '❌')
    return
  }

  let cursor = '', scanned = 0, resolvable = 0, orphan = 0, done = 0
  const CHUNK = 1000
  for (;;) {
    const { data, error } = await sb.from('ai_explanations')
      .select('cache_key,status').gt('cache_key', cursor).order('cache_key').limit(CHUNK)
    if (error) { console.error('DB 錯誤：', error.message); process.exit(1) }
    if (!data || !data.length) break
    cursor = data[data.length - 1].cache_key
    const payload = []
    for (const r of data) {
      scanned++
      if (r.status === 'retracted') continue
      const sha = shaFor(r.cache_key)
      if (!sha) { orphan++; continue }
      resolvable++
      payload.push({ cache_key: r.cache_key, content_sha: sha })
    }
    if (APPLY && payload.length) {
      const { error: e2 } = await sb.from('ai_explanations').upsert(payload, { onConflict: 'cache_key' })
      if (e2) { console.error('\n寫入失敗：', e2.message); process.exit(1) }
      done += payload.length
    }
    if (scanned % 20000 < CHUNK) process.stdout.write(`\r  已掃 ${scanned}  可回填 ${resolvable}  寫入 ${done}`)
    if (data.length < CHUNK) break
  }
  console.log(`\n\n掃過 ${scanned} 列｜對得到題目 ${resolvable}｜題目已不存在 ${orphan}`)
  console.log(APPLY ? `✓ 回填 ${done} 列` : '[試跑] 未寫入。要回填請加 --apply')
})()
