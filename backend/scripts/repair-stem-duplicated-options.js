#!/usr/bin/env node
/**
 * 修「題幹尾巴把選項又抄了一遍」。
 *
 * 症狀：解析時選項區塊被收進題幹，但選項四格**本身是對的**，所以題庫看起來
 * 四格齊全、答案也對，只有題幹後面多拖一段：
 *
 *   題幹  二氧化碳在血液中運送的各種形式，其中比例最高的形式是下列何者？氣態二氧化碳溶於血漿中之二氧化碳
 *   (A) 氣態二氧化碳   (B) 溶於血漿中之二氧化碳   (C) …   (D) …
 *
 * 跟 [[project_option_shift]] 的幾型不同：那些是「內容切錯格」，這型是**單純重複**，
 * 所以修法也最乾淨 —— 把題幹截到最後一個「？」為止就好。
 *
 * **簽章很窄，不會誤判**：題幹在最後一個「？」之後的殘尾，正規化後必須
 * **剛好等於前 N 格選項接起來**（N≥1，完全相等，不是 startsWith）。
 * 既然殘尾一個字不多一個字不少地等於選項，就證明它是選項區塊被收進來的，
 * 不是題幹本來的內容。截點只取「？」不取「。」（procedure_stem_option_leak）。
 *
 * 全站掃出 9 題：nursing 1、nutrition 4、audiologist 2、social-worker 1、tcm2 1。
 *
 *   node scripts/repair-stem-duplicated-options.js            # 只看 diff
 *   node scripts/repair-stem-duplicated-options.js --apply
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const nz = s => String(s || '').normalize('NFKC').replace(/[\s\u3000_＿]/g, '');

/*
 * 另外附帶修 nursing 110030_0301_20 的兩格選項 —— 同一題、同一個成因
 * （原卷 PDF 用底線字元畫上下標），已回考選部原卷 nursing_Q_110030_c104_s0301.pdf
 * 第 2 頁逐字核對：B 尾端那個 "_" 是上下標的畫線不是內文，D 是「碳酸氫根離子（HCO3-）」。
 * 一樣是**現值全等 expect 才動**，重跑不會蓋掉後來的改進（feedback_fix_ledger_rerun）。
 */
const OPTION_LEDGER = [
  { file: 'questions-nursing.json', id: '110030_0301_20',
    expect: { B: '溶於血漿中之二氧化碳_', D: '碳酸氫根離子（HCO3 ）' },
    fix:    { B: '溶於血漿中之二氧化碳',  D: '碳酸氫根離子（HCO₃⁻）' } },
];

const files = fs.readdirSync(BK).filter(f => /^questions(-.*)?\.json$/.test(f));
let stemFixed = 0, optFixed = 0, skipped = 0;

for (const f of files) {
  const p = path.join(BK, f);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(p, 'utf8')) } catch { continue }
  const arr = Array.isArray(raw) ? raw : raw.questions;
  if (!Array.isArray(arr)) continue;
  let dirty = false;

  for (const q of arr) {
    const stemKey = q.question !== undefined ? 'question' : 'question_text';
    const stem = q[stemKey] || '';
    const o = q.options || {};
    const ks = Object.keys(o).sort();
    if (ks.length < 2) continue;

    const i = stem.lastIndexOf('？');
    if (i < 0 || i === stem.length - 1) continue;
    const tail = nz(stem.slice(i + 1));
    if (tail.length < 4) continue;

    // 殘尾必須「剛好」等於前 N 格選項接起來
    let acc = '', n = 0, match = false;
    for (const k of ks) {
      acc += nz(o[k]); n++;
      if (acc === tail) { match = true; break }
      if (!tail.startsWith(acc)) break;
    }
    if (!match) continue;

    const next = stem.slice(0, i + 1);
    console.log(`\n✓ ${f} ${q.id} —— 題幹殘尾 = 選項 ${ks.slice(0, n).join('+')}`);
    console.log(`   截掉 ${JSON.stringify(stem.slice(i + 1))}`);
    if (APPLY) { q[stemKey] = next; dirty = true }
    stemFixed++;
  }

  for (const r of OPTION_LEDGER.filter(r => r.file === f)) {
    const q = arr.find(x => String(x.id) === r.id);
    if (!q) { console.log(`✗ ${f} ${r.id} 找不到`); skipped++; continue }
    const cur = Object.fromEntries(Object.keys(r.expect).map(k => [k, q.options?.[k]]));
    if (JSON.stringify(cur) === JSON.stringify(r.fix)) { console.log(`· ${r.id} 選項已修好，跳過`); skipped++; continue }
    if (JSON.stringify(cur) !== JSON.stringify(r.expect)) {
      console.log(`⚠ ${r.id} 選項現值跟 expect 不符，不動它：${JSON.stringify(cur)}`);
      skipped++; continue;
    }
    console.log(`\n✓ ${f} ${r.id} —— 上下標被存成底線字元（已對原卷）`);
    for (const k of Object.keys(r.fix)) console.log(`   (${k}) ${JSON.stringify(cur[k])}  →  ${JSON.stringify(r.fix[k])}`);
    if (APPLY) { for (const k of Object.keys(r.fix)) q.options[k] = r.fix[k]; dirty = true }
    optFixed++;
  }

  if (APPLY && dirty) { atomicWriteJson(p, raw); console.log(`\n→ 已寫回 ${f}`) }
}
console.log(`\n${APPLY ? '已修' : '待修'}：題幹 ${stemFixed} 題、選項 ${optFixed} 題｜跳過 ${skipped}${APPLY ? '' : '（加 --apply 才會寫）'}`);
