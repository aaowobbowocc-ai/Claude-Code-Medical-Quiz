#!/usr/bin/env node
/**
 * 英文填空的「空格不見了」：題庫把填空格存成一段連續空白，HTML 會把連續空白
 * 折成一格，於是畫面上整個看不出要填哪裡 —— 「It is believed that the have been
 * living on ...」。題庫文字其實跟原卷一字不差，所以逐字比對的稽核全部看不見它。
 *
 * **判準不能用「有一段連續空白」**，實測三種假陽性（見 lib/moex-paper-rules.js 的
 * 註解）：齊行排版撐開字距、字型吃掉希臘字母、檢驗值表格的欄位間隔。
 * 唯一可信的是原卷上那條**畫出來的底線**：線落在該列基線、x 落在文字間隙裡。
 *
 *   node scripts/audit-collapsed-blanks.js [--exam=customs] [--json=out.json] [--apply]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
const { loadPdfjs, readPaperGeometry, lineGaps, rulesOnLine, gapHasRule } = require('./lib/moex-paper-rules');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const CEEC_DIR = path.join(BK, '_tmp', 'ceec-pdf');

/*
 * 學測／分科不走考選部那一套 —— 卷子是大考中心的，已經有本機快取
 * （_tmp/ceec-pdf/gsat_<年>_en.pdf）。resolvePaper 對 gsat 永遠回 null，
 * 不特別接的話 71 題學測英文會整批被報成「對不到官方卷」。
 */
function ceecPdfPath(exam, code, subject) {
  if (exam !== 'gsat' && exam !== 'ast') return null;
  if (!/英文|English/.test(subject)) return null;
  const f = path.join(CEEC_DIR, String(code) + '_en.pdf');
  return fs.existsSync(f) ? f : null;
}
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--exam=')) || '').slice(7);
const JSONOUT = (process.argv.find((a) => a.startsWith('--json=')) || '').slice(7);
/** 全站既有慣例：單格填空用五個底線（_____ 73 處、__ 472 處、＿＿ 90 處）。 */
const BLANK = '_____';
const MARK = /_{2,}|＿{2,}|__\d+__/;
const GAP = / {3,}/g;
/** 選項是純拉丁單字／短片語 —— 英文填空的強訊號。中文題不在本工具範圍。 */
const LATIN = /^[A-Za-z][A-Za-z '’.\-]{0,28}$/;
const nos = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

/** 同卷全部題目 —— resolvePaper 要拿題幹去驗「這真的是我們那張卷」。 */
const PAPER_ITEMS = new Map();

function candidates() {
  const out = [];
  for (const f of fs.readdirSync(BK).filter((x) => /^questions.*\.json$/.test(x))) {
    const exam = f.replace(/^questions-?/, '').replace(/\.json$/, '') || 'doctor1';
    if (ONLY && exam !== ONLY) continue;
    const d = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const qs = Array.isArray(d) ? d : d.questions;
    for (const q of qs) {
      const pk = exam + '|' + String(q.exam_code || '') + '|' + String(q.subject || '');
      if (!PAPER_ITEMS.has(pk)) PAPER_ITEMS.set(pk, []);
      PAPER_ITEMS.get(pk).push(q);
      const s = String(q.question || '');
      if (MARK.test(s)) continue;
      const vals = Object.values(q.options || {}).map(String);
      if (vals.length < 4 || !vals.every((v) => LATIN.test(v.trim()))) continue;
      /*
       * 兩路收案，缺一不可：
       *  a) 題幹留著一段連續空白 —— 包含醫事類那些中英混排的題
       *  b) 純英文的句子完成題（≥40 字、沒有中文）—— 空格一點痕跡都沒留的那 215 題
       *     只能靠這條收進來（lawyer1「protected under the . Accordingly」）
       * 只收 (a) 會漏掉一半；只收 (b) 會漏掉醫事類。
       */
      const hasGap = / {3,}/.test(s);
      const pureEn = !/[\u4e00-\u9fff]/.test(s) && s.replace(/\s+/g, ' ').trim().length >= 40;
      if (!hasGap && !pureEn) continue;
      out.push({ file: f, exam, id: q.id, code: String(q.exam_code || ''), subject: String(q.subject || ''), n: q.question_number, stem: s });
    }
  }
  return out;
}

/**
 * 由**原卷的底線**反推要插在哪裡（不是由題庫的空白反推）。
 *
 * 為什麼不能由空白反推：空格留下的痕跡有三種強度 ——
 *   a) 一段連續空白（146 題，mupdf 抽得到）
 *   b) 折成一個空白，看起來像正常字距
 *   c) **一點痕跡都不剩**（215 題），例如 lawyer1 106120
 *      「...which is protected under the . Accordingly,」——空格原本在 the 與句點之間
 * (c) 那一類沒有東西可以當錨點，只能從底線的 x 位置換算回文字偏移量。
 *
 * 另外要擋掉兩種「也是畫出來的線、但不是填空」：
 *   · 單字底下的底線（「選出與畫線字意義最接近者」）—— 線的 x 範圍裡**壓著字**
 *   · 表格框線 —— 線很寬而且同列前後都沒有字
 */
function locateBlanks(pages, stem) {
  const sn = nos(stem);
  const out = [];
  const misses = [];
  /*
   * 先確認「這一題真的印在這張卷上」。少了這一步，「沒有任何底線對得上」會同時
   * 代表兩件完全不同的事：(a) 這題本來就不是填空題（正常，絕大多數）、
   * (b) 抓錯卷或文字抽取壞掉（要人看）。混在一起報就沒有意義。
   */
  let found = false;
  for (const pg of pages) {
    for (const L of pg.lines) {
      const ln = nos(L.it.map((it) => it.s).join(''));
      if (ln.length >= 16 && sn.includes(ln.slice(0, 16))) { found = true; break; }
      if (ln.length >= 16 && sn.length >= 16 && ln.includes(sn.slice(0, 16))) { found = true; break; }
    }
    if (found) break;
  }
  for (const pg of pages) {
    for (const L of pg.lines) {
      const rs = rulesOnLine(pg.rules, L);
      if (!rs.length) continue;
      for (const r of rs) {
        if (r.x1 - r.x0 > 150) { continue; }                      // 表格框線
        /*
         * 線上壓著字 = 畫線字（「選出與畫線字意義最接近者」），不是填空。
         * **空白字元要排除**：mupdf 逐字模式下空白也是一個有寬度的字元，
         * 而填空格那段空白正好就壓在底線上 —— 不排掉的話每一格真填空
         * 都會被誤判成畫線字（customs 108050 #4 就是這樣整批漏掉）。
         */
        const covered = L.it.some((it) => {
          if (/^\s*$/.test(it.s)) return false;
          const ov = Math.min(it.x + it.w, r.x1) - Math.max(it.x, r.x0);
          return ov > 0 && it.w > 0 && ov >= it.w * 0.5;
        });
        if (covered) continue;
        const before = L.it.filter((it) => it.x + it.w <= r.x0 + 2);
        const after = L.it.filter((it) => it.x >= r.x1 - 2);
        void 0;
        if (!before.length && !after.length) continue;            // 孤線
        const bk = nos(before.map((it) => it.s).join('')).slice(-14);
        const ak = nos(after.map((it) => it.s).join('')).slice(0, 14);
        let pos = -1;
        if (bk.length >= 8) {
          let at = sn.indexOf(bk);
          while (at >= 0) {
            const cand = at + bk.length;
            // 後文也要對得上才算（避免同一段文字在題幹裡出現兩次時插錯格）
            if (ak.length < 5 || sn.startsWith(ak.slice(0, 6), cand)) { pos = cand; break; }
            at = sn.indexOf(bk, at + 1);
          }
        }
        if (pos < 0 && ak.length >= 8) {
          const at = sn.indexOf(ak);
          if (at >= 0 && sn.indexOf(ak, at + 1) < 0) pos = at;     // 後文必須唯一
        }
        if (pos < 0) { misses.push(bk.length >= 8 || ak.length >= 8 ? '原卷文脈對不到題幹' : '底線前後文太短'); continue; }
        if (!out.some((o) => Math.abs(o.pos - pos) <= 1)) {
          out.push({ pos, page: pg.page, lineY: +L.y.toFixed(1), ruleX: [+r.x0.toFixed(1), +r.x1.toFixed(1)] });
        }
      }
    }
  }
  out.sort((a, b) => a.pos - b.pos);
  if (!out.length) misses.unshift(found ? '原卷上這一題沒有填空底線' : '原卷找不到這一題');
  return { hits: out, misses, found };
}

/** 把 no-space 偏移量換算回原字串的插入點，並補上前後空白。 */
function insertBlanks(stem, positions) {
  const map = [];
  for (let i = 0; i < stem.length; i++) if (!/\s/.test(stem[i])) map.push(i);
  let s = stem;
  for (const p of positions.slice().sort((a, b) => b - a)) {
    const at = p >= map.length ? stem.length : map[p];
    // 吃掉插入點左右原有的空白，統一成「 _____ 」
    let l = at, r = at;
    while (l > 0 && /\s/.test(s[l - 1])) l--;
    while (r < s.length && /\s/.test(s[r])) r++;
    const left = s.slice(0, l);
    const right = s.slice(r);
    const pad0 = left && !/[\s(“"']$/.test(left) ? ' ' : '';
    const pad1 = right && !/^[\s,.;:?!)”"']/.test(right) ? ' ' : '';
    s = left + pad0 + BLANK + pad1 + right;
  }
  return s;
}

(async () => {
  const cands = candidates();
  console.log('候選 ' + cands.length + ' 題（題幹有連續空白＋四個選項都是拉丁單字）\n');
  const groups = new Map();
  for (const c of cands) {
    const k = c.exam + '|' + c.code + '|' + c.subject;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const pdfjs = await loadPdfjs();
  const rows = [];
  const tally = {};
  let gi = 0;
  for (const [k, items] of groups) {
    gi++;
    const [exam, code, subject] = k.split('|');
    process.stdout.write('[' + gi + '/' + groups.size + '] ' + exam + ' ' + code + ' ' + subject + ' (' + items.length + ' 題) ');
    let pages;
    const ceec = ceecPdfPath(exam, code, subject);
    if (ceec) {
      try {
        pages = await readPaperGeometry(fs.readFileSync(ceec), pdfjs);
      } catch (e) {
        console.log('— 大考中心卷讀取失敗: ' + e.message);
        for (const c of items) rows.push({ ...c, ok: false, miss: '原卷讀取失敗' });
        tally['原卷讀取失敗'] = (tally['原卷讀取失敗'] || 0) + items.length;
        continue;
      }
    } else {
    try {
      const p = await resolvePaper({ exam, code, subject, year: String(code).slice(0, 3), items: PAPER_ITEMS.get(k) || [] });
      if (!p) { console.log('— 對不到官方卷'); tally['對不到官方卷'] = (tally['對不到官方卷'] || 0) + items.length; for (const c of items) rows.push({ ...c, ok: false, miss: '對不到官方卷' }); continue; }
      const buf = await fetchSheet('Q', code, p.c, p.s);
      pages = await readPaperGeometry(buf, pdfjs);
    } catch (e) {
      console.log('— 原卷讀取失敗: ' + e.message);
      tally['原卷讀取失敗'] = (tally['原卷讀取失敗'] || 0) + items.length;
      for (const c of items) rows.push({ ...c, ok: false, miss: '原卷讀取失敗' });
      continue;
    }
    }
    let good = 0;
    for (const c of items) {
      const { hits, misses } = locateBlanks(pages, c.stem);
      if (hits.length) {
        rows.push({ ...c, ok: true, hits, newStem: insertBlanks(c.stem, hits.map((h) => h.pos)) });
        good++;
      } else {
        const miss = misses[0] || '原卷該列沒有底線';
        rows.push({ ...c, ok: false, miss });
        tally[miss] = (tally[miss] || 0) + 1;
      }
    }
    console.log('— 確認 ' + good + '/' + items.length);
  }
  const ok = rows.filter((r) => r.ok);
  console.log('\n原卷確認有底線：' + ok.length + ' 題；無法確認：' + (rows.length - ok.length) + ' 題');
  for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) console.log('   ' + k + ' ' + v);
  if (JSONOUT) { fs.writeFileSync(JSONOUT, JSON.stringify(rows, null, 1)); console.log('→ ' + JSONOUT); }

  if (!APPLY) { console.log('\n(試跑；加 --apply 才寫入)'); return; }
  const byFile = new Map();
  for (const r of ok) { if (!byFile.has(r.file)) byFile.set(r.file, []); byFile.get(r.file).push(r); }
  let wrote = 0;
  for (const [f, list] of byFile) {
    const p = path.join(BK, f);
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    const qs = Array.isArray(d) ? d : d.questions;
    const byId = new Map(qs.map((q) => [String(q.id), q]));
    let n = 0;
    for (const r of list) {
      const q = byId.get(String(r.id));
      if (!q || String(q.question) !== r.stem) continue; // 可重跑：已改過就跳過
      q.question = r.newStem;
      n++;
    }
    if (n) { atomicWriteJson(p, d); wrote += n; console.log('  ✓ ' + f + ' ' + n + ' 題'); }
  }
  console.log('已寫入 ' + wrote + ' 題');
})().catch((e) => { console.error(e); process.exit(1); });
