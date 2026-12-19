#!/usr/bin/env node
/*
 * 康熙部首碼位清理。
 *
 * 考選部某些場次（目前全部集中在 108030）的 PDF 字型，把「一馬生血心」這類字
 * 編在**康熙部首**區（U+2F00–U+2FDF）或 CJK 部首補充區（U+2E80–U+2EFF）。
 * 畫面上長得一模一樣，但碼位不同 —— 搜尋、比對、去重全部靜默失效，
 * 跟 project_nfc_normalize 記的 CJK 相容表意文字是同一種病、不同區塊。
 *
 * 為什麼不直接 NFKC 整串：NFKC 會把 ① 壓成 1、＋ 壓成 +、（ 壓成 (，
 * 會毀掉組合題的項目標記。只能逐字對這個區段做。
 *
 * 根因已移植回 scripts/lib/moex-paper-options.js 的 deKangxi()，
 * 新爬的卷不會再帶進來；這支只負責清存量。可重複執行。
 */
const fs = require('fs');
const path = require('path');
const { deKangxi } = require('./lib/moex-paper-options');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const K = /[\u2e80-\u2fdf]/;

let totalQ = 0, totalC = 0;
for (const f of fs.readdirSync(DIR).filter((x) => /^questions.*\.json$/.test(x))) {
  const full = path.join(DIR, f);
  const j = JSON.parse(fs.readFileSync(full, 'utf8'));
  const arr = j.questions || j;
  let n = 0;
  for (const q of arr) {
    let touched = false;
    for (const key of ['question', 'explanation']) {
      if (typeof q[key] === 'string' && K.test(q[key])) {
        const before = q[key];
        q[key] = deKangxi(before);
        totalC += [...before].filter((c) => K.test(c)).length;
        touched = true;
      }
    }
    if (q.options && typeof q.options === 'object') {
      for (const [k, v] of Object.entries(q.options)) {
        if (typeof v === 'string' && K.test(v)) {
          totalC += [...v].filter((c) => K.test(c)).length;
          q.options[k] = deKangxi(v);
          touched = true;
        }
      }
    }
    if (touched) { n++; totalQ++; console.log('  ' + f + ' ' + q.exam_code + ' ' + (q.subject || '') + ' #' + q.number); }
  }
  if (n && APPLY) fs.writeFileSync(full, JSON.stringify(j, null, 2));
}
console.log('\n' + totalQ + ' 題、' + totalC + ' 個字元' + (APPLY ? ' 已修正' : '（加 --apply 才寫入）'));
