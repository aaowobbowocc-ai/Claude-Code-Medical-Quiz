#!/usr/bin/env node
/**
 * 圖上的標注混進選項格。
 *
 * 考選部把圖示題的四個標籤（甲乙丙丁／①②③④）排成一直行當選項，圖就擺在
 * 右邊；圖上另外還印著穴位名、座標軸、年份頁尾這些**小字**標注。兩邊的 y
 * 交錯在一起，解析器按 y 排序就把圖上的小字接到選項格後面：
 *
 *   tcm2 107110 #14 原卷（字高 h 是關鍵）：
 *     y=208 h=12 x=72  甲        ← 選項 A
 *     y=223 h=12 x=72  乙        ← 選項 B
 *     y=238 h=12 x=72  丙        ← 選項 C
 *     y=243 h=5  x=338 甲        ← 圖上的標注（字高只有 5）
 *     y=253 h=12 x=72  丁        ← 選項 D
 *     y=261 h=5  x=323 厥陰俞    ← 圖上的標注
 *   題庫裡變成 A「丁」B「乙厥陰俞丙丁戊己庚辛壬上髎次髎中髎」C「下髎」D「中膂俞白膂俞」。
 *
 * 偵測訊號是零成本的：**有圖、而且選項格「混合」**——有的格只是一個標籤字，
 * 有的格是一長串。正常的題要嘛四格都是標籤（圖示題），要嘛四格都是詞語。
 *
 * 只修能自動證明的那種：把每格截成開頭的那個標籤字之後，四格恰好構成
 * **連續遞增**的序列（甲乙丙丁／①②③④）。遞增是硬證據——截錯了就排不出來。
 * 排不出來的（次序也被打亂的）印出來，要回原卷看幾何才能重建，這支不猜。
 *
 * 答案一個字都不動：答案字母來自官方答案卷，截掉黏在格子後面的垃圾
 * 不會改變哪一格是正解。
 *
 * 用法：
 *   node scripts/fix-figure-annotation-in-options.js            # dry-run
 *   node scripts/fix-figure-annotation-in-options.js --apply
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');

// 兩套標籤字，各自要能排出「連續遞增」才算數
const SEQS = [
  '甲乙丙丁戊己庚辛壬癸',
  '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳',
];
const nz = (s) => String(s == null ? '' : s).replace(/\s/g, '');

/** 這一格開頭的標籤字（整格就是一個標籤字也算）。 */
function leadMark(cell, seq) {
  const t = nz(cell);
  return t && seq.includes(t[0]) ? t[0] : null;
}

const files = fs.readdirSync(DIR)
  .filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f))
  .sort();

let fixed = 0;
const manual = [];

for (const f of files) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
  const arr = Array.isArray(raw) ? raw : raw.questions;
  if (!Array.isArray(arr)) continue;
  let dirty = 0;

  for (const q of arr) {
    if (!(Array.isArray(q.images) && q.images.length)) continue;
    const keys = Object.keys(q.options || {});
    if (keys.length < 3) continue;
    const cells = keys.map((k) => q.options[k]);

    // 「混合」：有的格只是一個標籤字，有的格不是
    const pure = (c, seq) => { const t = nz(c); return t.length === 1 && seq.includes(t); };
    const seq = SEQS.find((s) => cells.some((c) => pure(c, s)));
    if (!seq) continue;
    const nPure = cells.filter((c) => pure(c, seq)).length;
    if (nPure === 0 || nPure === cells.length) continue;

    const tag = `${f.replace(/^questions-?|\.json$/g, '') || 'doctor1'} ${q.exam_code} ${q.subject} #${q.number}`;

    // 每格截成開頭的標籤字，看能不能排出連續遞增
    const leads = cells.map((c) => leadMark(c, seq));
    const ok = leads.every(Boolean)
      && leads.every((m, i) => i === 0 || seq.indexOf(m) === seq.indexOf(leads[i - 1]) + 1);
    if (!ok) {
      manual.push(`${tag}  ans=${q.answer}  ${JSON.stringify(cells).slice(0, 90)}`);
      continue;
    }
    if (leads.every((m, i) => nz(cells[i]) === m)) continue;   // 本來就乾淨

    console.log(`FIX  ${tag}  ans=${q.answer}`);
    console.log(`     before: ${JSON.stringify(cells)}`.slice(0, 160));
    console.log(`     after : ${JSON.stringify(leads)}`);
    if (APPLY) { keys.forEach((k, i) => { q.options[k] = leads[i]; }); dirty++; }
    fixed++;
  }

  if (APPLY && dirty) {
    atomicWriteJson(path.join(DIR, f), raw);
    console.log(`→ ${f} 寫回 ${dirty} 題`);
  }
}

console.log(`\n可修 ${fixed} 題${APPLY ? '（已寫入）' : '（dry-run，加 --apply 才會寫）'}`);
if (manual.length) {
  console.log(`\n截不出遞增序列、要回原卷看幾何的 ${manual.length} 題：`);
  manual.forEach((m) => console.log('  ' + m));
}
