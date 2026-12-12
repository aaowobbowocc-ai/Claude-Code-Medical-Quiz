#!/usr/bin/env node
/**
 * 組合題「題幹」的項目標記 ①②③④ 被字型全壓成 ①（見 project_circled_option_collapse）。
 * 跟既有的 decode-circled-options.js 互補：那支修**選項格**塌掉，這支修**題幹**塌掉
 * ——後者的選項是好的，所以不必比字形，用遞增約束就能唯一決定。
 *
 * 判準（三個都要成立，缺一不改）：
 *   1. 選項全部是純組合碼（只有「僅」與圈號），確定是組合題，
 *      題幹裡的圈號就一定是項目標記、不是「如圖①」那種回指。
 *   2. 題幹現行圈號序列不合法（不是從 ① 逐一遞增）。
 *   3. 題幹圈號個數 == 選項引用到的最大編號。
 *      這是決定性的交叉驗證：題幹少列了項目（radiology 112100 #11 少了①②）就會被擋掉。
 *
 * 改法：把題幹的圈號按出現順序改寫成 ①②③…N。重跑時條件 2 不成立，自動略過。
 *
 * 用法: node scripts/fix-collapsed-stem-item-markers.js [--apply]
 */
const fs = require('fs')
const BK = 'C:/Projects/examking/backend'
process.chdir(BK)
const APPLY = process.argv.includes('--apply')
const C = '①②③④⑤⑥⑦⑧⑨⑩'
const RE = new RegExp('[' + C + ']', 'g')

const seqOf = t => [...String(t || '')].filter(ch => C.includes(ch)).map(ch => C.indexOf(ch) + 1)
const bad = s => s.length >= 2 && (s[0] !== 1 || s.some((v, i) => i > 0 && v !== s[i - 1] + 1))
/*
 * 純組合碼：去掉「僅」與標點後只剩圈號。
 * ⚠️ 這裡**不能**先 normalize('NFKC') —— NFKC 會把 ① 拆成 "1"，
 *    圈號全部消失，判準就永遠是 false（第一版踩到，全站 0 命中）。
 */
const isCombo = v => {
  const t = String(v == null ? '' : v).replace(/[\s僅、,，和或及（）()]/g, '')
  return t.length > 0 && [...t].every(ch => C.includes(ch))
}

;(async () => {
  let fixed = 0, rejected = 0
  const reasons = {}
  const rej = r => { reasons[r] = (reasons[r] || 0) + 1; rejected++ }

  for (const f of fs.readdirSync('.').filter(n => /^questions(-.*)?\.json$/.test(n))) {
    let bank
    try { bank = JSON.parse(fs.readFileSync(f, 'utf8')) } catch { continue }
    const arr = bank.questions || bank
    const exam = f === 'questions.json' ? 'doctor1' : f.replace(/^questions-|\.json$/g, '')
    let dirty = false

    for (const q of arr) {
      const keys = Object.keys(q.options || {})
      if (!keys.length || !keys.every(k => isCombo(q.options[k]))) continue
      const maxOpt = Math.max(0, ...keys.flatMap(k => seqOf(q.options[k])))
      const tag = `${exam} ${q.exam_code} ${q.subject} #${q.number}`
      /*
       * 先收掉緊鄰重複的標記（「①①口腔輪替速率正常」）。成因是原卷整頁字元疊印
       * （同一卷還有「，，」「症症」「回答答」），題庫清掉了別處卻漏掉圈號。
       * 只在收掉之後標記數剛好對上選項最大編號時才收，否則可能是別的損壞。
       */
      let stem = String(q.question)
      if (seqOf(stem).length !== maxOpt) {
        // 只收「同一個圈號連續出現」，不碰 ①② 這種相鄰但不同號
        const dedup = stem.replace(/[①-⑩]{2,}/g, m => (new Set(m).size === 1 ? m[0] : m))
        if (dedup !== stem && seqOf(dedup).length === maxOpt) {
          console.log(`
FIX ${tag}  收掉緊鄰重複的標記（${seqOf(stem).length} → ${maxOpt} 個）`)
          console.log(`   舊: ${stem.replace(/\s+/g, ' ').slice(0, 104)}`)
          console.log(`   新: ${dedup.replace(/\s+/g, ' ').slice(0, 104)}`)
          if (APPLY) { q.question = dedup; dirty = true }
          stem = dedup
          fixed++
        }
      }
      const stemSeq = seqOf(stem)
      if (!bad(stemSeq)) continue
      if (stemSeq.length !== maxOpt) {
        console.log(`SKIP ${tag} 題幹 ${stemSeq.length} 個標記 ≠ 選項最大編號 ${maxOpt}`)
        rej('題幹標記數與選項最大編號不符'); continue
      }
      /*
       * 每個標記後面都要有文字，否則是另一種損壞：項目文字整段沒解出來，
       * 題幹只剩裸標記（tcm2 099010 #24 的「① ② ④ ③」）。
       * 那種改了號碼也補不回內容，只會把缺漏藏起來。
       */
      const segs = stem.split(RE).slice(1)
      if (segs.some(t => String(t).replace(/[\s、，。]/g, '').length < 2)) {
        console.log(`SKIP ${tag} 題幹只剩裸標記（項目文字沒解出來）`)
        rej('題幹只剩裸標記，項目文字缺失'); continue
      }
      let i = 0
      const nq = stem.replace(RE, () => C[i++])
      if (nq === stem) { rej('改寫後無變化'); continue }

      console.log(`\nFIX ${tag}  標記 ${stemSeq.join('')} → ${seqOf(nq).join('')}（選項最大 ${maxOpt}）`)
      console.log(`   舊: ${stem.replace(/\s+/g, ' ').slice(0, 104)}`)
      console.log(`   新: ${nq.replace(/\s+/g, ' ').slice(0, 104)}`)
      if (APPLY) { q.question = nq; dirty = true }
      fixed++
    }
    if (APPLY && dirty) fs.writeFileSync(f, JSON.stringify(bank, null, 2) + '\n', 'utf8')
  }

  console.log(`\n${APPLY ? '已修' : '可修'} ${fixed} 題；驗收不過 ${rejected} 題${APPLY ? '' : '（dry-run）'}`)
  if (rejected) console.log('不過關原因: ' + JSON.stringify(reasons, null, 1))
})().catch(e => { console.error(e); process.exit(1) })
