#!/usr/bin/env node
/**
 * 把題庫文字正規化成 Unicode NFC。
 *
 * 問題：考選部 PDF 夾帶大量「CJK 相容表意文字」（U+F900–U+FAFF），例如 U+F92D
 * 跟正常的「來」U+4F86 長得一模一樣，但碼位不同。後果：
 *   - 使用者搜尋「來」搜不到這些題
 *   - 任何字串比對（重複題偵測、答案比對、爬蟲補題的題幹比對）都會漏掉
 *   - 同一題在不同批次抓取下可能一個是相容字、一個是正常字，看起來一樣卻不相等
 *
 * NFC 對這些字有標準的單例正規對應，正規化後字形完全不變，只是碼位統一。
 * 全形/半形不受影響（那是 NFKC 才會動，我們刻意不用 NFKC，以保留原卷排版）。
 *
 * 用法：
 *   node scripts/normalize-nfc.js           # dry-run，統計會改幾個字
 *   node scripts/normalize-nfc.js --apply
 */

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
// 走訪所有字串欄位（早期只挑 question/options/explanation，結果 subject_name 之外
// 還有別的欄位殘留相容字）

// 只統計相容表意文字，其他 NFC 差異（極少）一併正規化但不另外報數
const COMPAT = /[豈-﫿]/g;

/*
 * 第二種同樣長得一模一樣、碼位卻不同的字：**部首字**。
 *   「康熙部首」U+2F00–U+2FDF（⽤⽣⾎⼼…）
 *   「CJK 部首補充」U+2E80–U+2EFF（⻑⺠⻄⺟）
 * 跟相容表意文字是同一種壞法（搜尋搜不到、比對靜默失效），但 NFC **不會**動它們，
 * 所以上面那條規則一路漏掉：全站殘留 1,020 個字、480 題（⻑ 356 個最多）。
 *
 * 康熙部首有乾淨的 NFKC 單字對應（216 個全部對到統一漢字，已逐字驗過）。
 * ⚠️ 但不能對整個字串下 NFKC —— 那會把全形英數與括號一起壓成半形（ＡＢ（）→ AB()），
 *    破壞原卷排版，也正是這支刻意不用 NFKC 的理由。所以**只對這兩個區塊的字元**
 *    逐字轉換，其餘一字不動。
 * ⚠️ 部首補充區沒有任何 NFKC 對應（⻑ 原封不動），只能手列。下面四個是全站實際出現的，
 *    每個都回去看過上下文：最⻑=長、⺠國=民、東⻄/卡波⻄氏=西、⺟A=母。
 */
const RADICAL_MANUAL = { '⻑': '長', '⺠': '民', '⻄': '西', '⺟': '母' };
const RADICAL = /[⺀-⻿⼀-⿟]/g;
const deRadical = (t) => String(t).replace(RADICAL, (ch) => {
  if (RADICAL_MANUAL[ch]) return RADICAL_MANUAL[ch];
  const n = ch.normalize('NFKC');
  // 對不到統一漢字的（⺀⺁⺂… 這些純筆畫部首）原樣留著，不要亂猜
  return ([...n].length === 1 && n >= '一' && n <= '鿿') ? n : ch;
});

let totalChars = 0, totalFields = 0, totalQ = 0, totalRad = 0;
const per = {};

// shared-banks 也要掃：它是主題庫的快照，不跟著正規化的話，
// 同步腳本用題幹配對時會對不上（2026-11-18 實測殘留 270 個相容字）。
const SHARED = path.join(DIR, 'shared-banks');
const targets = fs.readdirSync(DIR)
  .filter(f => /^questions(-.*)?\.json$/.test(f) && !/\.bak/.test(f))
  .map(f => ({ file: f, full: path.join(DIR, f) }));
if (fs.existsSync(SHARED)) {
  for (const f of fs.readdirSync(SHARED)) {
    if (f.endsWith('.json')) targets.push({ file: 'shared-banks/' + f, full: path.join(SHARED, f) });
  }
}

for (const { file, full } of targets) {
  let json;
  try { json = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
  const arr = Array.isArray(json) ? json : json.questions;
  if (!arr) continue;

  let chars = 0, fields = 0, qs = 0, rad = 0;
  const walk = (obj) => {
    let hit = 0;
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === 'string') {
        const n = deRadical(v.normalize('NFC'));
        if (n !== v) {
          chars += (v.match(COMPAT) || []).length;
          rad += (v.match(RADICAL) || []).length;
          fields++; hit++; if (APPLY) obj[k] = n;
        }
      } else if (v && typeof v === 'object') {
        hit += walk(v);
      }
    }
    return hit;
  };
  for (const q of arr) {
    if (walk(q)) qs++;
  }

  if (qs) {
    per[file.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '')] = { qs, chars, rad };
    totalQ += qs; totalFields += fields; totalChars += chars; totalRad += rad;
    if (APPLY) fs.writeFileSync(full, JSON.stringify(json, null, 2), 'utf8');
  }
}

console.log(`相容表意文字 ${totalChars} 個、部首字 ${totalRad} 個，影響 ${totalQ} 題 / ${totalFields} 個欄位\n`);
for (const [k, v] of Object.entries(per).sort((a, b) => b[1].chars - a[1].chars)) {
  console.log(`  ${k.padEnd(24)} ${String(v.qs).padStart(5)} 題  相容 ${String(v.chars).padStart(5)}  部首 ${String(v.rad).padStart(5)}`);
}
console.log(APPLY ? '\n✅ 已寫入' : '\n(dry-run，加 --apply 才會寫入)');
