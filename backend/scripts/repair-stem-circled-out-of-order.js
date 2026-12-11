#!/usr/bin/env node
/**
 * 題幹裡的圈號次序亂掉 → 用原卷重解題幹。
 *
 * 成因：原卷的 ①②③④ 列成內嵌清單，某一項從右欄尾端折行回左緣，
 * 舊版解析器照 PDF 的 line 順序串接，於是把後面的項插到前面，
 * 甚至把別題的碎片夾進來（pt 109020 #14 就是使用者回報抓到的）。
 * 現行 parseColumnAware 已經會按欄位幾何還原，所以這是題庫殘留、不是解析器還壞著。
 *
 * 訊號：題幹中圈號出現序列不是從 ① 開始、逐一遞增。
 * 驗收：重解後的題幹序列必須正常，原本的必須不正常 —— 兩邊都要成立才改，
 * 所以誤報（題幹本來就那樣引用圈號）會自己被擋掉，也可安全重跑。
 *
 * 用法: node scripts/repair-stem-circled-out-of-order.js [--apply] [--exam <id>]
 */
const fs = require('fs')
const BK = 'C:/Projects/examking/backend'
process.chdir(BK)
const { identifyPaper, rebuildOne, KEYS, cmp } = require(BK + '/scripts/lib/moex-one-question-rebuild')

const APPLY = process.argv.includes('--apply')
const eArg = process.argv.indexOf('--exam')
const ONLY = eArg > -1 ? process.argv[eArg + 1] : null
// 非考選部考試（另有各自的來源與工具），不走這支
const SKIP = /^(gsat|ast|driver-|teacher-|post-|railway-|state-)/
const C = '①②③④⑤⑥⑦⑧⑨⑩'

const seqOf = t => [...String(t || '')].filter(ch => C.includes(ch)).map(ch => C.indexOf(ch) + 1)
const bad = s => s.length >= 2 && (s[0] !== 1 || s.some((v, i) => i > 0 && v !== s[i - 1] + 1))

const examOf = f => (f === 'questions.json' ? 'doctor1' : f.replace(/^questions-|\.json$/g, ''))

;(async () => {
  const files = fs.readdirSync('.').filter(f => /^questions(-.*)?\.json$/.test(f))
  let okN = 0, rejN = 0, skipN = 0, noPaper = 0, explWiped = 0
  const reasons = {}

  for (const f of files) {
    const exam = examOf(f)
    if (SKIP.test(exam) || (ONLY && exam !== ONLY)) continue
    let bank
    try { bank = JSON.parse(fs.readFileSync(f, 'utf8')) } catch { continue }
    const arr = bank.questions || bank
    const targets = arr.filter(q => bad(seqOf(q.question)))
    if (!targets.length) continue

    const groups = new Map()
    for (const q of targets) {
      const k = String(q.exam_code) + '|' + q.subject
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(q)
    }
    let dirty = false

    for (const [k, broken] of groups) {
      const [code, subject] = k.split('|')
      const siblings = arr.filter(q => String(q.exam_code) === code && q.subject === subject)
      let paper = null
      try { paper = await identifyPaper({ exam, code, subject, siblings, broken }) } catch (_) {}
      if (!paper) { console.log(`SKIP ${exam} ${code} ${subject} — 對不到官方卷（${broken.length} 題）`); noPaper += broken.length; continue }

      for (const q of broken) {
        const tag = `${exam} ${code} ${subject} #${q.number}`
        const r = rebuildOne(paper, q)
        if (!r.ok) { reasons[r.reason] = (reasons[r.reason] || 0) + 1; rejN++; continue }
        if (bad(seqOf(r.stem))) { reasons['重解後圈號次序還是亂的'] = (reasons['重解後圈號次序還是亂的'] || 0) + 1; rejN++; continue }
        /*
         * 題組不走這支。題庫把題組引文複製成【題組情境】前綴存在每一小題上
         * （見 project_followup_questions），而原卷那個題號只印「承上題，…」，
         * 照原卷覆寫會把整段情境刪掉，使用者就答不了題。
         * pt 108030 #36 就是這樣被抓到的。
         */
        if (/【題組情境】/.test(String(q.question)) || /^承上題/.test(r.stem)) {
          reasons['題組題（會刪掉【題組情境】前綴）'] = (reasons['題組題（會刪掉【題組情境】前綴）'] || 0) + 1; rejN++; continue
        }
        if (cmp(r.stem) === cmp(q.question)) { skipN++; continue }

        const optChg = KEYS.some(x => cmp(r.options[x]) !== cmp((q.options || {})[x]))
        const ansChg = String(r.answer) !== String(q.answer)
        console.log(`\nFIX ${tag}${optChg ? '  [選項也改]' : ''}${ansChg ? '  [答案 ' + q.answer + '→' + r.answer + ']' : ''}`)
        console.log(`   舊: ${String(q.question).replace(/\s+/g, ' ').slice(0, 110)}`)
        console.log(`   新: ${r.stem.replace(/\s+/g, ' ').slice(0, 110)}`)
        if (optChg) for (const x of KEYS) {
          const o = String((q.options || {})[x] || '(空)'), n = String(r.options[x])
          if (cmp(o) !== cmp(n)) console.log(`   ${x}: ${o.slice(0, 40)} → ${n.slice(0, 40)}`)
        }
        if (APPLY) {
          if (q.explanation) explWiped++
          q.question = r.stem
          q.options = r.options
          q.answer = r.answer
          q.explanation = ''
          delete q.disputed
          dirty = true
        } else if (q.explanation) explWiped++
        okN++
      }
    }
    if (APPLY && dirty) fs.writeFileSync(f, JSON.stringify(bank, null, 2) + '\n', 'utf8')
  }

  console.log(`\n${APPLY ? '已修' : '可修'} ${okN} 題；重解不乾淨/驗收不過 ${rejN} 題；題幹本來就一樣 ${skipN} 題；對不到官方卷 ${noPaper} 題${APPLY ? '' : '（dry-run）'}`)
  if (explWiped) console.log(`其中 ${explWiped} 題原本有 AI 解說（基於壞題幹產生，已清空，需要時要另外重生）`)
  if (rejN) console.log('不過關原因: ' + JSON.stringify(reasons, null, 1))
})().catch(e => { console.error(e); process.exit(1) })
