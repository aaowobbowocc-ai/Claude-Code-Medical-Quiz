#!/usr/bin/env node
/**
 * 匯出一批「需要重寫參考解答」的題目，給對話（Claude）直接寫。
 *
 * 為什麼不是批次打 Vertex：使用者明確要求生解說用對話的、不要另外花錢
 * （見 feedback_conversation_over_vertex）。generate-cache-explanations.js
 * 單價 NT$0.037／題是真的在燒錢，這條路零成本。
 *
 * 預設撈 status=retracted 的列（也就是被 retract-stale-explanations.js
 * 下架掉的壞解說）。
 *
 * 用法：
 *   node scripts/export-explanation-batch.js --limit=30
 *   node scripts/export-explanation-batch.js --limit=30 --exam=pharma1 --out=_tmp/batch1.json
 */
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { createClient } = require('@supabase/supabase-js')
const { QIDX } = require('./audit-stale-explanations.js')

const ROOT = path.join(__dirname, '..')
const args = process.argv.slice(2)
const LIMIT = parseInt(args.find(a => a.startsWith('--limit='))?.split('=')[1] || '30')
// --exam 可以給逗號分隔的多個考試（例：--exam=doctor1,doctor2）
const EXAM = args.find(a => a.startsWith('--exam='))?.split('=')[1]?.split(',').filter(Boolean) || null
const OUT = args.find(a => a.startsWith('--out='))?.split('=')[1] || '_tmp/explain-batch.json'
const TEXT_ONLY = args.includes('--text-only')
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

// exam id → 給 prompt 用的人話名稱
const EXAM_NAMES = {}
for (const f of fs.readdirSync(path.join(ROOT, 'exam-configs'))) {
  if (!f.endsWith('.json')) continue
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam-configs', f), 'utf8'))
  EXAM_NAMES[cfg.id] = cfg.name || cfg.id
}

;(async () => {
  const out = []
  let cursor = ''
  // keyset 分頁 —— .range() 在十幾萬列的 offset 會 statement timeout
  while (out.length < LIMIT) {
    let qy = sb.from('ai_explanations').select('cache_key').eq('status', 'retracted')
      .gt('cache_key', cursor).order('cache_key').limit(500)
    const { data, error } = await qy
    if (error) { console.error('DB 錯誤：', error.message); process.exit(1) }
    if (!data || !data.length) break
    cursor = data[data.length - 1].cache_key
    for (const r of data) {
      const parts = r.cache_key.split(':')
      const bankId = parts[1], qid = parts.slice(2).join(':')
      if (EXAM && !EXAM.includes(bankId)) continue
      const q = QIDX.get(`${bankId}:${qid}`)
      if (!q) continue                       // 題目已不存在 → 重寫也沒意義
      if (!q.options || !q.answer) continue
      // 含圖題：圖才是題目的主體，看不到圖就不要硬寫解說。
      // 帶著路徑一起匯出，對話可以直接開那個檔來看；--text-only 則整批跳過。
      const imgs = [
        ...(Array.isArray(q.images) ? q.images : []),
        ...(q.image_url ? [q.image_url] : []),
        ...Object.values(q.option_images || {}),
      ].filter(Boolean)
      if (TEXT_ONLY && imgs.length) continue
      out.push({
        images: imgs.length ? imgs : undefined,
        cache_key: r.cache_key,
        exam: bankId,
        exam_name: EXAM_NAMES[bankId] || bankId,
        subject: q.subject_name || q.subject || '',
        roc_year: q.roc_year || null,
        number: q.number ?? null,
        question: q.question || q.question_text || '',
        options: q.options,
        answer: q.answer,
        explanation_md: '',                  // ← 由對話填這一格
      })
      if (out.length >= LIMIT) break
    }
    if (data.length < 500) break
  }
  fs.writeFileSync(path.join(ROOT, OUT), JSON.stringify(out, null, 1))
  const byExam = {}
  for (const r of out) byExam[r.exam] = (byExam[r.exam] || 0) + 1
  console.log(`匯出 ${out.length} 題 → ${OUT}`)
  console.log('分布：', JSON.stringify(byExam))
})()
