#!/usr/bin/env node
/**
 * 用原卷的 run 幾何重建選項 —— 專治「圖上的小字標注混進選項、連次序都亂掉」。
 *
 * fix-figure-annotation-in-options.js 只修「截掉黏在格子後面的垃圾就好」的那種
 * （截完四格排得出連續遞增＝硬證據）。次序也被打亂的它不猜，留給這一支。
 *
 * 判準用**字高**，不用文字：
 *   tcm2 107110 #14 原卷，選項與圖上的標注差了一倍多 —
 *     y=208 h=12 x=72  甲   ← 選項（字高跟題幹一樣）
 *     y=243 h=5  x=338 甲   ← 圖上的標注（小字，而且離選項的縮排很遠）
 *   按 y 排序兩邊就交錯了，所以解析器才會把圖上的字接到選項後面。
 *
 * 守門條件：**重建出來的四格必須構成連續遞增序列**（甲乙丙丁／①②③④）才套用。
 * 這條讓誤判自己消失 —— radiology 100130 #54 的選項原卷就是「甲」「乙」「丙」
 * 「甲及乙」，重建出來排不成遞增，於是原封不動，正是我們要的。
 *
 * 答案不動：答案字母出自官方答案卷，重建的是哪一格裝什麼字，不是哪一格是正解。
 * 跑之前會把題庫答案與答案卷對一次，對不上就跳過不修。
 *
 *   node scripts/rebuild-options-from-paper-geometry.js --exam=tcm2 [--apply]
 */
const fs = require('fs');
const path = require('path');
const { identifyPaper } = require('./lib/moex-one-question-rebuild');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1];
const onlyExam = arg('exam');

const SEQS = ['甲乙丙丁戊己庚辛壬癸', '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'];
/*
 * 除了空白，還要拿掉考選部的選項標記 PUA（U+E18C~E18F = ⒶⒷⒸⒹ，
 * 見 reference_option_markers）。這些字在畫面上看不到，卻讓 '甲'.length
 * 變成 2——第一版就是被它騙到，幾何明明取對了卻報「排不成遞增」。
 */
const nz = (s) => String(s == null ? '' : s).replace(/[\s\uE000-\uF8FF]/g, '');
const norm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '');

async function pageLines(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const out = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p);
    const st = JSON.parse(page.toStructuredText('preserve-whitespace').asJSON());
    const L = [];
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = (l.text || '').replace(/\s+/g, ' ').trim();
      if (t) L.push({ t, x: l.bbox.x, y: l.bbox.y, h: l.bbox.h });
    }
    L.sort((a, b) => a.y - b.y || a.x - b.x);
    out.push(L);
  }
  return out;
}

(async () => {
  const files = fs.readdirSync(DIR)
    .filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();
  let fixed = 0; const skips = [];

  for (const f of files) {
    if (onlyExam && !f.includes(onlyExam)) continue;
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
      const seq = SEQS.find((s) => cells.some((c) => nz(c).length === 1 && s.includes(nz(c))));
      if (!seq) continue;
      const nPure = cells.filter((c) => nz(c).length === 1 && seq.includes(nz(c))).length;
      if (nPure === 0 || nPure === cells.length) continue;          // 不是「混合」
      // 截一截就能排出遞增的，交給 fix-figure-annotation-in-options.js
      const leads = cells.map((c) => (nz(c) && seq.includes(nz(c)[0]) ? nz(c)[0] : null));
      if (leads.every(Boolean) && leads.every((m, i) => i === 0 || seq.indexOf(m) === seq.indexOf(leads[i - 1]) + 1)) continue;

      const tag = `${f.replace(/^questions-?|\.json$/g, '') || 'doctor1'} ${q.exam_code} ${q.subject} #${q.number}`;
      const sibs = arr.filter((x) => String(x.exam_code) === String(q.exam_code) && x.subject === q.subject);
      let paper;
      try { paper = await identifyPaper({ exam: f.replace(/^questions-?|\.json$/g, ''), code: String(q.exam_code), subject: q.subject, siblings: sibs, broken: [q] }); } catch { paper = null; }
      if (!paper) { skips.push(`${tag} 認不出原卷`); continue; }

      // 答案字母要跟官方答案卷一致，否則這題的狀況比選項錯更複雜，不碰
      const official = paper.answers && (paper.answers[q.number] || paper.answers[String(q.number)]);
      if (official && String(official) !== String(q.answer)) { skips.push(`${tag} 答案與答案卷不一致（${q.answer} vs ${official}），不碰`); continue; }

      const pages = await pageLines(paper.buf);
      const key = norm(q.question).slice(0, 12);
      let hit = null;
      for (const L of pages) {
        const i = L.findIndex((l) => norm(l.t).includes(key));
        if (i >= 0) { hit = { L, i }; break; }
      }
      if (!hit) { skips.push(`${tag} 卷上找不到題幹`); continue; }
      const { L, i } = hit;
      const stemH = L[i].h, stemX = L[i].x;

      /*
       * 題幹之後、字高與題幹相當、縮排與題幹相當、而且**整行就是一個標籤字**
       * 的行＝選項；碰到下一個題號就停。
       *
       * 「整行就是一個標籤字」這條同時擋掉兩種雜訊：題幹的續行（103030 #18
       * 的題幹折成兩行，第二行「何者正確？」縮排與字高都跟題幹一樣），
       * 以及 radiology 100130 #54 那種原卷就寫「甲及乙」的正常選項 ——
       * 後者收不滿格數，於是整題跳過、原封不動，正是要的結果。
       */
      const picked = [];
      for (let k = i + 1; k < L.length && picked.length < keys.length; k++) {
        const l = L[k];
        if (/^\d{1,3}$/.test(l.t.trim()) && l.x < stemX - 8) break;      // 下一題的題號
        if (Math.abs(l.h - stemH) > 3) continue;                          // 圖上的小字
        if (Math.abs(l.x - stemX) > 8) continue;                          // 不在選項的縮排上
        const t = nz(l.t);
        if (!(t.length === 1 && seq.includes(t))) continue;
        picked.push(t);
      }
      if (picked.length !== keys.length) { skips.push(`${tag} 幾何只取到 ${picked.length}/${keys.length} 格`); continue; }

      // 守門：排不出連續遞增就不是這個壞法，原封不動
      const ok = picked.every((t) => nz(t).length === 1 && seq.includes(nz(t)))
        && picked.every((t, k) => k === 0 || seq.indexOf(nz(t)) === seq.indexOf(nz(picked[k - 1])) + 1);
      if (!ok) { skips.push(`${tag} 重建出 ${JSON.stringify(picked)}，排不成遞增，不動`); continue; }
      if (keys.every((k, n) => nz(q.options[k]) === nz(picked[n]))) continue;

      console.log(`FIX  ${tag}  ans=${q.answer}（答案卷 ${official || '—'}）`);
      console.log(`     before: ${JSON.stringify(cells).slice(0, 110)}`);
      console.log(`     after : ${JSON.stringify(picked)}`);
      if (APPLY) { keys.forEach((k, n) => { q.options[k] = picked[n]; }); dirty++; }
      fixed++;
    }
    if (APPLY && dirty) { atomicWriteJson(path.join(DIR, f), raw); console.log(`→ ${f} 寫回 ${dirty} 題`); }
  }

  console.log(`\n可修 ${fixed} 題${APPLY ? '（已寫入）' : '（dry-run）'}`);
  if (skips.length) { console.log(`不動 ${skips.length} 題：`); skips.forEach((s) => console.log('  ' + s)); }
})().catch((e) => { console.error(e); process.exit(1); });
