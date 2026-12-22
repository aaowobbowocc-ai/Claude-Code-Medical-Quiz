#!/usr/bin/env node
/**
 * 修「上下標 run 被甩出選項格」造成的選項碎裂（醫師一階／二階 8 題）
 *
 * 症狀跟 project_subscript_shift / project_option_shift 同一族：原卷把 KM、NH4+、Fy^a
 * 這類上下標存成獨立 run，解析時那個 run 自己佔掉一格選項，於是
 *   ① 真正的選項被切成兩半（A="Avian eryt" / B="hroblastosis virus"）
 *   ② 後面的選項整組往後擠，最後一格被擠掉（HTLV-1 整格不見）
 * 既有的 audit 看不到，因為四格都有字、答案字母也還在。
 *
 * 這一支是「帳本型」修法：每一筆都已逐題回考選部原卷核對過（_tmp/pdf-cache 離線卷），
 * 下面 expect 欄位是修之前的壞值。**只有現值仍等於 expect 才會改**，
 * 所以重跑不會把後來的改進蓋回去（feedback_fix_ledger_rerun）。
 *
 *   node scripts/repair-doctor-option-fragments.js            # 只看 diff
 *   node scripts/repair-doctor-option-fragments.js --apply
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');

// file: 題庫檔；id: 題目 id；expect: 修前的 options（全等才動）；fix: 修後的 options
const LEDGER = [
  { file: 'questions.json', id: '110101_1_75',
    note: '110-2 醫學(一)#75 kcat/KM —— C 被切成 "at"、B 的下標被甩出格外',
    expect: { A: '1 /kcat', B: 'K M', C: 'at', D: 'K M / kcat' },
    fix:    { A: '1 / kcat', B: 'KM', C: 'kcat / KM', D: 'KM / kcat' } },

  { file: 'questions.json', id: '1150203428',
    note: '醫學(二) 蛋白質分解 —— C/D 是 B 那句被切成兩半，真正的 C/D（泛素化、Lysosome）整格遺失',
    expect: { A: '均不須ATP 之參與', B: 'Trypsin 可水解 lysine 後之胜肽鍵', C: 'Trypsin', D: '可水解lysine 後之胜肽鍵' },
    fix:    { A: '均不須ATP 之參與', B: 'Trypsin 可水解 lysine 後之胜肽鍵',
              C: '泛素化（Ubiquitination）參與蛋白質分解機制', D: 'Lysosome 具 proteases 可以分解胞內蛋白質' } },

  { file: 'questions.json', id: '1150204136',
    note: '醫學(一) 反轉錄病毒 —— A/B 是 "Avian erythroblastosis virus" 被切成兩半，D（HTLV-1）整格遺失',
    expect: { A: 'Avian eryt', B: 'hroblastosis virus', C: 'Rous Sarcoma Virus', D: 'Abelson murine leukemia virus' },
    fix:    { A: 'Avian erythroblastosis virus', B: 'Abelson murine leukemia virus',
              C: 'Rous sarcoma virus', D: 'HTLV-1（Human T-cell lymphotropic virus type 1）' } },

  { file: 'questions.json', id: '1150205162',
    note: '醫學(二) 尿中排酸 —— NH4 與上標 + 被拆成兩格，D（HPO4 2-）整格遺失',
    expect: { A: 'H+', B: 'NH4', C: '+', D: 'H3PO4' },
    fix:    { A: 'H⁺', B: 'NH₄⁺', C: 'H₃PO₄', D: 'HPO₄²⁻' } },

  { file: 'questions-doctor2.json', id: '115024890',
    note: '醫學(三) allo-antibodies —— Fy/JK 的上標 a、b 全被甩到題幹前，C 被截斷、D 只剩 "a"',
    expect: { A: 'Bombay blood group', B: 'Anti-Rh E and Rh c', C: 'Anti-Fy  or Fy', D: 'a' },
    fix:    { A: 'Bombay blood group', B: 'Anti-Rh E and Rh c',
              C: 'Anti-Fyᵃ or Fyᵇ', D: 'Anti-JKᵃ or JKᵇ' } },

  { file: 'questions-doctor2.json', id: '115025160',
    note: '醫學(六) 有氧訓練 —— V̇O2 的點被拆成獨立 run，C 被截斷、D 只剩一個點',
    expect: { A: '心跳速率（heart rate）不變', B: '每次心搏量（stroke volume）變大', C: '‧O2）約略不變', D: '．' },
    fix:    { A: '心跳速率（heart rate）不變', B: '每次心搏量（stroke volume）變大',
              C: '攝氧量（V̇O₂）約略不變', D: '心輸出量（cardiac output）約略不變或下降' } },

  { file: 'questions-doctor2.json', id: '115025874',
    note: '醫學(四) anion gap —— 四格全錯；原卷是 13.8 / 8.2 / 11 / 18，答案 C=11 本來就對',
    expect: { A: '1.5 mmol/L', B: '13.8 mmol/L', C: '0.8 mmol/L', D: '8.2 mmol/L' },
    fix:    { A: '13.8 mmol/L', B: '8.2 mmol/L', C: '11 mmol/L', D: '18 mmol/L' } },
];

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let changed = 0, skipped = 0;
const byFile = {};
for (const r of LEDGER) (byFile[r.file] ||= []).push(r);

for (const [file, rows] of Object.entries(byFile)) {
  const p = path.join(BK, file);
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : raw.questions;
  let dirty = false;
  for (const r of rows) {
    const q = arr.find(x => String(x.id) === r.id);
    if (!q) { console.log(`✗ ${file} ${r.id} 找不到`); skipped++; continue }
    if (eq(q.options, r.fix)) { console.log(`· ${r.id} 已經是修好的值，跳過`); skipped++; continue }
    if (!eq(q.options, r.expect)) {
      console.log(`⚠ ${r.id} 現值跟帳本的 expect 不符，不動它（可能已被別的修法改過）`);
      console.log(`   現值 ${JSON.stringify(q.options)}`);
      skipped++; continue;
    }
    console.log(`\n✓ ${r.id} ${r.note}`);
    for (const k of ['A', 'B', 'C', 'D']) {
      if (q.options[k] !== r.fix[k]) console.log(`   (${k}) ${JSON.stringify(q.options[k])}  →  ${JSON.stringify(r.fix[k])}`);
    }
    if (APPLY) { q.options = { ...r.fix }; dirty = true }
    changed++;
  }
  if (APPLY && dirty) {
    atomicWriteJson(p, raw);
    console.log(`\n→ 已寫回 ${file}`);
  }
}
console.log(`\n${APPLY ? '已修' : '待修'} ${changed} 題｜跳過 ${skipped} 題${APPLY ? '' : '（加 --apply 才會寫）'}`);
