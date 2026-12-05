#!/usr/bin/env node
/**
 * 把「被選項標記吃掉的開頭第一個字」補回來。
 *
 * 症狀：選項本文的第一個字元剛好長得像選項標記（小寫 a/b/c/d、數字、符號），
 * 解析器連它一起剝掉了：
 *
 *   doctor2 107080 醫學(二) #12   原卷 atropine / betaxolol / carteolol / dorzolamide
 *                                 題庫 tropine  / etaxolol  / arteolol  / orzolamide
 *   nursing 104100 產兒科護理學 #58  原卷「6個月以下的嬰兒」題庫「個月以下的嬰兒」
 *   doctor2 103100 醫學(四) #54      原卷「D-penicillamine…」題庫「-penicillamine…」
 *
 * 判準刻意做到**可以證明**，不是靠相似度：
 *   1. 原卷那一格 nz 之後要**剛好等於**「一個字元 ＋ 題庫那一格 nz」，
 *      整串相等（不是前綴、不是包含）。所以不可能改掉任何既有的字。
 *   2. 掉的那個字**不可以等於該選項自己的字母**。
 *      相等時無法從字面分辨是「本文被吃掉」還是「原卷的標記沒剝乾淨」——
 *      dental1 106100 #10 的血型選項「A型（typeA）」就是這種，留給人看。
 *   3. 這一題所有對不上的格子都要滿足 1、2；有任何一格不滿足就整題不動。
 *   4. 題庫那一格至少 2 個字（不處理殘段）。
 *
 * 跟 repair-options-from-paper 的 alien-cell 重疊但更窄也更全：那支要求
 * 題庫那一格的字要能在原卷整題的文字裡找到，條件較多，實測只涵蓋其中 10 題。
 *
 *   node scripts/restore-eaten-first-char.js --from=_tmp/opt-audit2.json [--apply]
 *   node scripts/restore-eaten-first-char.js --from=… --show-ambiguous
 */
const fs = require('fs');
const path = require('path');
const { nz } = require('./lib/moex-paper-options');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const SHOW_AMB = process.argv.includes('--show-ambiguous');
const REVIEWED = process.argv.includes('--reviewed');
const FROM = (process.argv.find((a) => a.startsWith('--from=')) || '').split('=')[1];
if (!FROM) { console.error('要給 --from=<選項稽核的 --json 輸出>'); process.exit(1); }

const KEYS = ['A', 'B', 'C', 'D'];
const EXAM_FILE = (e) => (e === 'doctor1' ? 'questions.json' : 'questions-' + e + '.json');

const rows = JSON.parse(fs.readFileSync(FROM, 'utf8'))
  .filter((r) => r.kind === '選項文字與原卷不符');

const plan = [];
const ambiguous = [];
for (const r of rows) {
  const diffs = [];
  for (const k of KEYS) {
    const p = nz(r.paper && r.paper[k]);
    const b = nz(r.bankOpts && r.bankOpts[k]);
    if (!p || !b || p === b) continue;
    diffs.push({ k, p, b });
  }
  if (!diffs.length) continue;
  const fixes = [];
  let amb = false, bad = false;
  for (const d of diffs) {
    if (d.b.length < 2 || d.p.length !== d.b.length + 1 || d.p.slice(1) !== d.b) { bad = true; break; }
    /*
     * 掉的字＝該選項自己的字母時，字面上分不出是「本文被吃掉」還是
     * 「原卷的標記沒剝乾淨」，預設不動，要 --reviewed 才收。
     * 不過**真的標記**後面一定跟著分隔符（A.、A、、A：），所以補回去之後
     * 若變成「字母＋分隔符」就一律不收，即使帶了 --reviewed。
     */
    if (d.p[0] === d.k) {
      if (/^[.、．:：)）]/.test(d.b)) { bad = true; break; }
      if (!REVIEWED) { amb = true; break; }
    }
    /*
     * 補回去會造成開頭疊字（B3 → BB3、Pᵏ → PPᵏ）的不要動。
     * 那不是「開頭被吃掉」，是**原卷的下標把基底字母重複了**：
     * 維生素 B₁ 被抽成「BB1」、P^k 被抽成「PPk」。題庫那一份才是對的。
     */
    if (d.p[0] === d.b[0]) { bad = true; break; }
    fixes.push({ k: d.k, lost: d.p[0] });
  }
  if (bad) continue;
  if (amb) { ambiguous.push({ r, diffs }); continue; }
  plan.push({ r, fixes });
}

if (SHOW_AMB) {
  console.log('掉的字＝該選項自己的字母（分不出是本文還是標記，不動）：' + ambiguous.length + ' 題');
  for (const a of ambiguous) {
    console.log('  ' + a.r.exam + ' ' + a.r.code + ' ' + (a.r.subject || '') + ' #' + a.r.number);
    for (const d of a.diffs) console.log('      ' + d.k + ' 庫「' + d.b.slice(0, 44) + '」卷「' + d.p.slice(0, 44) + '」');
  }
  process.exit(0);
}

console.log('可補 ' + plan.length + ' 題；分不出而留給人看 ' + ambiguous.length
  + ' 題（--show-ambiguous 看清單）\n');

const cache = {};
let done = 0, miss = 0, moved = 0;
for (const p of plan) {
  const f = EXAM_FILE(p.r.exam);
  if (!cache[f]) {
    const fp = path.join(BK, f);
    if (!fs.existsSync(fp)) { console.log('✗ 沒有這個題庫檔 ' + f); continue; }
    cache[f] = { raw: JSON.parse(fs.readFileSync(fp, 'utf8')), dirty: false };
  }
  const arr = Array.isArray(cache[f].raw) ? cache[f].raw : cache[f].raw.questions;
  // 科目一定要帶：同一個 exam_code 底下有多科同題號
  const hit = arr.filter((q) => String(q.exam_code || q.code) === String(p.r.code)
    && String(q.subject || q.subject_tag) === String(p.r.subject)
    && Number(q.number ?? q.question_number) === Number(p.r.number));
  if (hit.length !== 1) { console.log('✗ ' + p.r.exam + ' ' + p.r.code + ' #' + p.r.number + ' 找到 ' + hit.length + ' 題，跳過'); miss++; continue; }
  const q = hit[0];
  const lines = [];
  let ok = true;
  for (const fx of p.fixes) {
    const cur = String(q.options[fx.k] ?? '');
    // 題庫自從稽核跑完之後可能已經被改過 —— 用 nz 再確認一次才動
    if (nz(cur) !== nz(p.r.bankOpts[fx.k])) { ok = false; break; }
    lines.push('    ' + fx.k + (q.answer === fx.k ? '（正解）' : '') + ' 補回開頭的「' + fx.lost + '」：'
      + JSON.stringify(cur.slice(0, 48)) + ' → ' + JSON.stringify((fx.lost + cur).slice(0, 48)));
    q.options[fx.k] = fx.lost + cur;
  }
  if (!ok) { console.log('– ' + p.r.exam + ' ' + p.r.code + ' #' + p.r.number + ' 現況已不同，跳過'); moved++; continue; }
  console.log('✓ ' + p.r.exam + ' ' + p.r.code + ' ' + (p.r.subject || '') + ' #' + p.r.number + ' 答案 ' + q.answer);
  for (const l of lines) console.log(l);
  cache[f].dirty = true; done++;
}

console.log('\n補回 ' + done + ' 題｜找不到或重複 ' + miss + '｜現況已不同 ' + moved);
if (!APPLY) { console.log('\n（這是試跑，加 --apply 才寫檔）'); process.exit(0); }
for (const [f, c] of Object.entries(cache)) {
  if (!c.dirty) continue;
  fs.writeFileSync(path.join(BK, f), JSON.stringify(c.raw, null, 2) + '\n');
  console.log('寫入 ' + f);
}
