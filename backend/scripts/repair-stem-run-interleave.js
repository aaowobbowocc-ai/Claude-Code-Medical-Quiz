#!/usr/bin/env node
/**
 * 題幹的項目標記與文字配對錯位 —— 短 run 沒有塞回它該在的位置。
 *
 * audiologist 108110 電生理聽力學 #5
 *   題庫：「…應為下列何者？①P300 ABR② E③CochGALR④」
 *   原卷：「…應為下列何者？①P300 ②ABR ③ECochG ④ALR」
 *
 * 原卷的 run 幾何（同一列，按 x）：
 *   x=464 w=10 "②"        x=475 w=23 "ABR"
 *   x=510 w=53 "③CochG "  x=521 w=6  "E"   ← E 的 x 落在「③CochG」的 bbox **內部**
 * 「③ECochG」在版面上是一串，PDF 卻把 E 單獨切成一個 run，而且它排在
 * 「③CochG」之後。只照 run 的先後順序接，就接成「③CochGALR④」。
 * 要按 x **塞回去**（見 reference_moex_run_geometry）。
 *
 * 偵測訊號：題幹以**單一**標記結尾（最後一個標記後面什麼都沒有），而且
 * 題幹裡有三個以上標記。正常的項目清單每個標記後面都帶文字，不會這樣收尾。
 * 這跟 repair-stem-circled-out-of-order 抓的「圈號次序亂掉」是兩回事 ——
 * 這題的圈號照 ①②③④ 遞增，那支腳本看不到它。
 *
 * 守門：重建後的題幹，**去掉空白之後的字元多重集合必須與原本完全相同**。
 * 也就是只准重排，一個字都不准增刪。排不出來就不動。
 *
 * 注意：這條 run 幾何規則值得移植回 lib/moex-pdf-parse.js，但全站目前只有
 * 一題中這個訊號，改 parser 的回歸風險遠大於收益，所以先留在這裡。
 *
 *   node scripts/repair-stem-run-interleave.js [--apply]
 */
const fs = require('fs');
const path = require('path');
const { identifyPaper } = require('./lib/moex-one-question-rebuild');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const M = '①-⑳';
const norm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/[\s\uE000-\uF8FF]/g, '');
const bag = (s) => norm(s).split('').sort().join('');

async function pageLines(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const out = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p);
    const st = JSON.parse(page.toStructuredText('preserve-whitespace').asJSON());
    const L = [];
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      if (!l.text) continue;
      L.push({ t: l.text, x: l.bbox.x, y: l.bbox.y, w: l.bbox.w, h: l.bbox.h });
    }
    out.push(L);
  }
  return out;
}

/**
 * 把一列的 run 接成文字：先按 x 排，再把「x 落在別人 bbox 內部」的短 run
 * 按比例塞進去。比例＝(短run.x - 長run.x) / 長run.w × 長run 的字數。
 */
function joinRow(row) {
  const sorted = [...row].sort((a, b) => a.x - b.x || a.w - b.w);
  const out = [];
  for (const r of sorted) {
    const host = out.find((o) => r.x > o.x && r.x < o.x + o.w - 1 && r.w < o.w);
    if (host) {
      const at = Math.max(1, Math.min(host.t.length, Math.round(((r.x - host.x) / host.w) * host.t.length)));
      host.t = host.t.slice(0, at) + r.t + host.t.slice(at);
    } else {
      out.push({ ...r });
    }
  }
  return out.sort((a, b) => a.x - b.x).map((o) => o.t).join('');
}

(async () => {
  const files = fs.readdirSync(DIR)
    .filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();
  let fixed = 0; const skips = [];

  for (const f of files) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
    const arr = Array.isArray(raw) ? raw : raw.questions;
    if (!Array.isArray(arr)) continue;
    let dirty = 0;

    for (const q of arr) {
      const segs = String(q.question == null ? '' : q.question).split('\n\n');
      const stem = segs[0].trim();
      const marks = stem.match(new RegExp(`[${M}]`, 'g')) || [];
      if (marks.length < 3) continue;
      if (!new RegExp(`[^${M}\\s]\\s*[${M}]$`).test(stem)) continue;   // 不是「單一標記收尾」

      const tag = `${f.replace(/^questions-?|\.json$/g, '') || 'doctor1'} ${q.exam_code} ${q.subject} #${q.number}`;
      const sibs = arr.filter((x) => String(x.exam_code) === String(q.exam_code) && x.subject === q.subject);
      let paper;
      try { paper = await identifyPaper({ exam: f.replace(/^questions-?|\.json$/g, ''), code: String(q.exam_code), subject: q.subject, siblings: sibs, broken: [q] }); } catch { paper = null; }
      if (!paper) { skips.push(`${tag} 認不出原卷`); continue; }

      const pages = await pageLines(paper.buf);
      const key = norm(stem).slice(0, 14);
      let hit = null;
      for (const L of pages) {
        const i = L.findIndex((l) => norm(l.t).includes(key.slice(0, 12)));
        if (i >= 0) { hit = { L, line: L[i] }; break; }
      }
      if (!hit) { skips.push(`${tag} 卷上找不到題幹`); continue; }
      const { L, line } = hit;
      const stemX = line.x, stemH = line.h;

      /*
       * 從題幹那一列往下收，直到字元湊齊。
       *
       * y 一定要先**分群**再走，不能對每個不同的 y 各跑一次：同一印刷列的
       * run y 會差 1~2px（這題是 434 與 435），逐 y 處理會把同一列收兩遍，
       * 字元數瞬間翻倍，守門就報「對不起來」。
       */
      const cand = L.filter((l) => l.y >= line.y - 2 && Math.abs(l.h - stemH) <= 3)
        .sort((a, b) => a.y - b.y || a.x - b.x);
      const groups = [];
      for (const l of cand) {
        const g = groups[groups.length - 1];
        if (g && Math.abs(l.y - g.y) <= 3) g.items.push(l);
        else groups.push({ y: l.y, items: [l] });
      }
      let acc = '';
      for (const g of groups.slice(0, 7)) {
        if (g.items.every((l) => /^\d{1,3}$/.test(l.t.trim()) && l.x < stemX - 8)) break;
        acc += joinRow(g.items);
        if (bag(acc).length >= bag(stem).length) break;
      }
      const rebuilt = acc.replace(/^\s*\d{1,3}\s*/, '').trim();

      // 守門：只准重排，不准增刪一個字
      if (bag(rebuilt) !== bag(stem)) {
        skips.push(`${tag} 重建出「${rebuilt.slice(-34)}」，字元對不起來，不動`);
        continue;
      }
      if (norm(rebuilt) === norm(stem)) continue;

      console.log(`FIX  ${tag}`);
      console.log(`     before: ${stem.slice(-56)}`);
      console.log(`     after : ${rebuilt.slice(-56)}`);
      if (APPLY) { q.question = [rebuilt, ...segs.slice(1)].join('\n\n'); dirty++; }
      fixed++;
    }
    if (APPLY && dirty) { atomicWriteJson(path.join(DIR, f), raw); console.log(`→ ${f} 寫回 ${dirty} 題`); }
  }

  console.log(`\n可修 ${fixed} 題${APPLY ? '（已寫入）' : '（dry-run）'}`);
  if (skips.length) { console.log(`不動 ${skips.length} 題：`); skips.forEach((s) => console.log('  ' + s)); }
})().catch((e) => { console.error(e); process.exit(1); });
