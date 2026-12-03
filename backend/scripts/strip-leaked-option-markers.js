#!/usr/bin/env node
/**
 * 把「洩漏進選項文字的字母標記」去掉：選項 A 的內容是「A.試驗目的及方法」。
 *
 * 為什麼不能用題庫自己判：有些題的開頭字母**是內容**，不是標記。
 *   doctor2 106080 醫學(四) #41  A「A：不對稱（asymmetry）：病灶左右上下不對稱」
 *     —— 黑色素瘤的 ABCDE 判準，A 代表 Asymmetry，砍掉就毀了這題
 *   菌名也一樣：「A. baumannii」「E. coli」
 * 所以判準一律回原卷：**原卷那一格要剛好等於「題庫去掉開頭字母」**。
 * 原卷自己也帶著標記（readPaperOptions 沒分離乾淨）時，兩邊會相等 → 不動。
 *
 * 四道閘：
 *   1. 四個選項**全部**都以自己的字母開頭（巧合不可能四格同時成立）
 *   2. 去掉標記後不能變成空字串（「A.」這種佔位選項要留給補圖流程）
 *   3. 原卷解得出這一題的四格，且每一格都等於「題庫去標記後」
 *   4. 題幹要對得上（開頭 10 字互為子字串），確認沒認錯卷／沒錯位
 *
 *   node scripts/strip-leaked-option-markers.js [--exam=doctor1] [--apply]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
const { nz, readPaperOptions } = require('./lib/moex-paper-options');

const APPLY = process.argv.includes('--apply');
const only = (process.argv.find((a) => a.startsWith('--exam=')) || '').split('=')[1];
const BK = path.join(__dirname, '..');
const KEYS = ['A', 'B', 'C', 'D'];
// 兩種寫法都收：「A.試驗目的」與「(A) ①④」。判準仍是「四格都帶自己的字母」，
// 合成一條不會放寬。空白用明寫的字元類，不要寫 \s —— 這支當初是用 heredoc
// 產生的，反斜線被吃掉後 '\s*' 變成 's*'（配零個字母 s），regex 靜默變質。
const SPC = '[ \t　]*';
const MARK = (k) => new RegExp('^(?:' + k + '[.、．:：]|[（(]' + SPC + k + SPC + '[）)])' + SPC);

function candidates() {
  const out = [];
  for (const f of fs.readdirSync(BK).filter((x) => /^questions(-[a-z0-9-]*)?\.json$/.test(x))) {
    const exam = f.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '');
    if (only && exam !== only) continue;
    const raw = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    for (const q of (Array.isArray(raw) ? raw : raw.questions || [])) {
      if (!q.options) continue;
      if (!KEYS.every((k) => typeof q.options[k] === 'string' && q.options[k].trim())) continue;
      if (!KEYS.every((k) => MARK(k).test(q.options[k].trim()))) continue;
      const stripped = {};
      let ok = true;
      for (const k of KEYS) {
        stripped[k] = q.options[k].trim().replace(MARK(k), '').trim();
        if (!stripped[k]) ok = false;          // 閘 2：剩空的不動
      }
      if (!ok) continue;
      out.push({ file: f, exam, q, stripped });
    }
  }
  return out;
}

(async () => {
  const mupdf = await import('mupdf');
  const cands = candidates();
  console.log('候選 ' + cands.length + ' 題');
  const groups = {};
  for (const c of cands) {
    const key = c.exam + '|' + (c.q.exam_code || c.q.code) + '|' + (c.q.subject || c.q.subject_tag || '');
    (groups[key] = groups[key] || []).push(c);
  }
  const T = { fixed: 0, same: 0, bad: 0, nopaper: 0, stem: 0 };
  const touched = {};
  for (const key of Object.keys(groups).sort()) {
    const [exam, code, subject] = key.split('|');
    const items = groups[key];
    let parsed = null;
    try {
      const p = await resolvePaper({ exam, code, subject, year: String(code).slice(0, 3), items: items.map((c) => ({ number: c.q.number ?? c.q.question_number })) });
      if (p) {
        const buf = await fetchSheet('Q', code, p.c, p.s);
        if (buf) parsed = readPaperOptions(mupdf, buf);
      }
    } catch { /* 下面統一當取不到卷 */ }
    console.log('\n== ' + key);
    if (!parsed || !parsed.ok) { console.log('   取不到／解不出原卷，整卷跳過 (' + items.length + ' 題)'); T.nopaper += items.length; continue; }
    for (const c of items) {
      const n = Number(c.q.number ?? c.q.question_number);
      const got = parsed.opts[n];
      const pstem = parsed.stems && parsed.stems[n];
      if (!got) { console.log('   #' + n + ' ✗ 原卷解不出這一題'); T.nopaper++; continue; }
      // 閘 4：題幹要對得上
      const a = nz(c.q.question).slice(0, 10), b = nz(pstem).slice(0, 10);
      if (!a || !b || (!nz(pstem).includes(a) && !nz(c.q.question).includes(b))) {
        console.log('   #' + n + ' ✗ 題幹對不上原卷（可能認錯卷或題號錯位）'); T.stem++; continue;
      }
      // 閘 3：每一格都要等於「題庫去標記後」
      const diff = [];
      let allMatch = true;
      for (const k of KEYS) {
        const paper = nz(got[k] ? String(got[k].fullRaw || got[k].raw) : '');
        if (!paper) { allMatch = false; break; }
        if (paper === nz(c.q.options[k])) { allMatch = false; break; }   // 原卷也帶標記 → 那就是內容
        if (paper !== nz(c.stripped[k])) { allMatch = false; break; }
        diff.push(k);
      }
      if (!allMatch) { console.log('   #' + n + ' ✗ 原卷與「去標記後」對不上，不動（開頭字母可能是內容）'); T.bad++; continue; }
      console.log('   #' + n + ' ✓ 去標記  A「' + c.q.options.A.slice(0, 40) + '」→「' + c.stripped.A.slice(0, 40) + '」');
      for (const k of KEYS) c.q.options[k] = c.stripped[k];
      touched[c.file] = true;
      T.fixed++;
    }
  }
  console.log('\n去標記 ' + T.fixed + ' 題｜原卷對不上 ' + T.bad + '｜題幹對不上 ' + T.stem + '｜取不到卷 ' + T.nopaper);
  if (!APPLY) { console.log('\n（這是試跑，加 --apply 才寫檔）'); return; }
  const seen = new Set();
  for (const c of cands) {
    if (!touched[c.file] || seen.has(c.file)) continue;
    seen.add(c.file);
  }
  for (const f of seen) {
    const p = path.join(BK, f);
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw.questions;
    const byId = new Map(arr.map((x, i) => [String(x.id) + '|' + i, x]));
    void byId;
    // 直接把這個檔的候選寫回（cands 裡的 q 就是從該檔讀出來的同一組物件）
    const mine = cands.filter((c) => c.file === f);
    const idx = new Map(arr.map((x, i) => [x, i]));
    void idx;
    for (const c of mine) {
      const t = arr.find((x) => String(x.id) === String(c.q.id)
        && Number(x.number ?? x.question_number) === Number(c.q.number ?? c.q.question_number));
      if (t) for (const k of KEYS) t.options[k] = c.q.options[k];
    }
    fs.writeFileSync(p, JSON.stringify(raw, null, 2) + '\n');
    console.log('寫入 ' + f);
  }
})().catch((e) => { console.error('ERR', e.stack.slice(0, 400)); process.exit(1); });
