#!/usr/bin/env node
/**
 * 組合題選項尾巴多出來的圈號（「①②③ ②」「①②④②②②」「④①②③④」）。
 * 原卷用的字型把圈號疊印／重出，解析器照收，於是某幾格尾端黏了多餘的編號。
 *
 * 組合題的每一格是一個**子集合**，同一個編號不會出現兩次，
 * 所以在第一個重複編號處截斷就能還原，不必比字形、不必抓原卷。
 * （不能用「遞增」當判準：「④和①」「②、①」這種不照順序寫的好格子會被誤殺。）
 *
 * 四道閘（全部要過）：
 *   1. 四格都是純組合碼（只有「僅」與圈號）。
 *   2. 題幹不是排序題（排序題的格子本來就不遞增，截了會整個毀掉）。
 *   3. 至少兩格原本就沒有重複編號 —— 確認這卷的組合碼是好的，只有少數幾格有雜訊。
 *      optometrist 114100 #1、radiology 115090 #55、rt 101100 #73 四格都有重複編號，
 *      在這一關被擋掉；查過原卷，那三題是考選部卷面本身就那樣印，題庫忠實還原。
 *   4. 截斷後四格互異。
 *
 * 用法: node scripts/fix-combo-option-tail-noise.js [--apply]
 */
const fs = require('fs')
const BK = 'C:/Projects/examking/backend'
process.chdir(BK)
const APPLY = process.argv.includes('--apply')
const C = '①②③④⑤⑥⑦⑧⑨⑩'

const seq = t => [...String(t || '')].filter(ch => C.includes(ch)).map(ch => C.indexOf(ch) + 1)
// 「沒有重複編號」—— 不能用「嚴格遞增」當判準：
// 考選部的組合選項本來就不一定照順序寫（「④和①」「②、①」都是正常的），
// 用遞增判準會把這些好格子截成半截的殘文。
const inc = s => s.length > 0 && new Set(s).size === s.length
const isCombo = v => {
  const t = String(v == null ? '' : v).replace(/[\s僅、,，和或及（）()]/g, '')
  return t.length > 0 && [...t].every(ch => C.includes(ch))
}
// 在第一個「重複出現」的編號處截斷，保留前綴文字（「僅」等）
const trim = v => {
  const s = String(v)
  const seen = new Set()
  let cut = s.length
  for (let i = 0; i < s.length; i++) {
    const d = C.indexOf(s[i]) + 1
    if (!d) continue
    if (seen.has(d)) { cut = i; break }
    seen.add(d)
  }
  return s.slice(0, cut).replace(/[\s、,，和及或]+$/, '')
}

;(async () => {
  let fixed = 0
  const reasons = {}
  const rej = r => { reasons[r] = (reasons[r] || 0) + 1 }

  for (const f of fs.readdirSync('.').filter(n => /^questions(-.*)?\.json$/.test(n))) {
    let bank
    try { bank = JSON.parse(fs.readFileSync(f, 'utf8')) } catch { continue }
    const arr = bank.questions || bank
    const exam = f === 'questions.json' ? 'doctor1' : f.replace(/^questions-|\.json$/g, '')
    let dirty = false

    for (const q of arr) {
      const keys = Object.keys(q.options || {})
      if (!keys.length) continue

      /*
       * ── 第二種尾巴：黏的不是多餘圈號，而是**題幹項目列的逐字片段** ──
       *   pt 108030 #60   B「僅②③④ ②梨狀肌」            → 「僅②③④」
       *   pt 109020 #71   D「僅②③④ ②肌肉內肝醣存量減少③肝臟」→ 「僅②③④」
       *   pharma2 109020 #63 A「僅① ②carbamazepine③lithium」 → 「僅①」
       * 這一族既有判準全都看不到：四格不是「純組合碼」（進不了下面的主流程），
       * 編號也不一定重複（pharma2 那題是 1,2,3，沒有重複可抓）。
       *
       * 訊號很硬：從某個圈號起算的那一截，**逐字出現在題幹的項目列裡**。
       * 選項不可能原封不動抄一段題幹，所以那一截一定是解析時黏上去的。
       * 取「能對上題幹的最長一截」當切點，再要求切完是乾淨的組合碼。
       */
      if (!keys.every(k => isCombo(q.options[k]))) {
        const strip = s => String(s == null ? '' : s).replace(/[\s　]/g, '')
          .replace(/（/g, '(').replace(/）/g, ')')
        const stemS = strip(q.question)
        const clean = keys.filter(k => isCombo(q.options[k]))
        if (clean.length < 2) continue            // 乾淨的格子不足兩格，判不出是雜訊
        const dirtyK = keys.filter(k => !isCombo(q.options[k]))
        const next2 = {}
        let ok = true
        for (const k of dirtyK) {
          const s = String(q.options[k])
          let cut = -1
          for (let i = 0; i < s.length; i++) {
            if (!C.includes(s[i])) continue
            const tail = s.slice(i)
            // 整截都是圈號的不算（「①②」碰巧出現在題幹就會誤砍）
            if (strip(tail).replace(new RegExp('[' + C + ']', 'g'), '').length < 2) continue
            if (strip(tail).length >= 4 && stemS.includes(strip(tail))) { cut = i; break }
          }
          const kept = cut > 0 ? s.slice(0, cut).replace(/[\s、,，和及或]+$/, '') : null
          if (!kept || !isCombo(kept) || !seq(kept).length) { ok = false; break }
          next2[k] = kept
        }
        if (!ok) continue
        for (const k of clean) next2[k] = String(q.options[k])
        if (new Set(keys.map(k => seq(next2[k]).join(''))).size !== keys.length) { rej('截斷後四格不互異'); continue }
        const tag2 = `${exam} ${q.exam_code} ${q.subject} #${q.number}`
        console.log(`\nFIX ${tag2}（尾巴是題幹片段）`)
        for (const k of keys) if (next2[k] !== String(q.options[k])) console.log(`   ${k}: ${q.options[k]} → ${next2[k]}`)
        if (APPLY) { for (const k of keys) q.options[k] = next2[k]; dirty = true }
        fixed++
        continue
      }
      const bad = keys.filter(k => !inc(seq(q.options[k])))
      if (!bad.length) continue
      const tag = `${exam} ${q.exam_code} ${q.subject} #${q.number}`
      if (/順序|排列|依序|先後/.test(String(q.question))) { rej('排序題'); continue }
      if (keys.length - bad.length < 2) {
        console.log(`SKIP ${tag} 只有 ${keys.length - bad.length} 格沒有重複編號，不足以判定是雜訊`)
        rej('沒重複編號的格子不足兩格'); continue
      }
      const next = {}
      for (const k of keys) next[k] = bad.includes(k) ? trim(q.options[k]) : String(q.options[k])
      if (keys.some(k => !seq(next[k]).length || !inc(seq(next[k])))) { rej('截斷後仍不合法'); continue }
      /*
       * 截完的長度要跟乾淨的格子差不多。tcm2 103030 #7 是圖題，
       * 四格原本是單獨的 ①②③④ 標籤，D 却黏成「④①②③④」，
       * 截到第一個重複只會得到「④①②③」，還是錯的 —— 擋掉改人工判定。
       */
      const cleanLen = Math.max(...keys.filter(k => !bad.includes(k)).map(k => seq(q.options[k]).length))
      if (bad.some(k => seq(next[k]).length > cleanLen + 1)) {
        console.log(`SKIP ${tag} 截完長度跟其他格子差太多`)
        rej('截完長度與乾淨格子不相稱'); continue
      }
      if (new Set(keys.map(k => seq(next[k]).join(''))).size !== keys.length) { rej('截斷後四格不互異'); continue }

      console.log(`\nFIX ${tag}`)
      for (const k of keys) if (next[k] !== String(q.options[k])) console.log(`   ${k}: ${q.options[k]} → ${next[k]}`)
      if (APPLY) { for (const k of keys) q.options[k] = next[k]; dirty = true }
      fixed++
    }
    if (APPLY && dirty) fs.writeFileSync(f, JSON.stringify(bank, null, 2) + '\n', 'utf8')
  }

  console.log(`\n${APPLY ? '已修' : '可修'} ${fixed} 題${APPLY ? '' : '（dry-run）'}`)
  if (Object.keys(reasons).length) console.log('不處理: ' + JSON.stringify(reasons, null, 1))
})().catch(e => { console.error(e); process.exit(1) })
