#!/usr/bin/env node
/**
 * 把共用題庫（shared-banks/）裡「從主題庫複製過去、之後主題庫修過而它沒跟上」的題
 * 重新同步回主題庫那一份——而且每一題都先拿考選部原卷驗過才動。
 *
 * 起因：health-report 2026-11-29 才開始掃 shared-banks/，於是看到
 * common_english customs-111 #10 的題幹是「confront」（＝它自己選項 A 的文字），
 * 而主題庫 111050 英文 #10 的題幹是「依上文文意，選出最適合填入空格（10）的選項。」。
 * 全面比對之後：894 題可配對、**114 題不一致**，其中 80 題的「正解那一格文字」不同
 * ——使用者點到的是另一段文字，等於答案是錯的。典型樣態是選項被切碎又位移：
 *   主庫 A「組織作為機器的意象，意味著組織是一個精心設計的有機體」…D「組織作為宰制工具的意象…」
 *   共用 A「組織作為機器的意象」B「，意味著組織是一個精心設計的有機體」
 *        C「組織作為大腦的意象」D「，意指組織可以扮演整合分析之功能」   ← 後兩個選項整個不見
 *
 * 為什麼會爛在這裡：ingest-shared-banks.js 的去重鍵是「題幹＋選項的 SHA1」。
 * 主題庫修好之後 hash 就變了，於是重跑 ingest **不會更新舊的那一份**
 * （它只會把修好的版本當成新題再 push 一份）。這支負責把既有的那一份改對；
 * ingest 那邊已改成依 id 就地更新，以後不會再放著爛。
 *
 * ⚠️ 不拿主題庫當 ground truth。配對到之後一律抓考選部原卷（paperQuestions），
 * 只有「主題庫的四個選項 == 原卷」才覆寫。允許原卷那一格尾巴多出一截**純數字**，
 * 因為原卷選項尾巴會黏著答案卡劃記列號（警察 110 行政學 #4 的 D 後面是
 * 「13150 13550 13750」，那是劃記列號不是選項內容，見 project_taipower_margin_number）。
 * 實測 114 題：主庫合原卷 85、選項與原卷相同 29、**共用才對 0、都不等於 0**。
 *
 *   node scripts/resync-shared-from-main.js [--apply] [--bank=common_english]
 */
const fs = require('fs');
const path = require('path');
const { paperQuestions } = require('./fill-civil-gaps');
const { skeleton, normText } = require('./lib/moex-normalize');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--bank=')) || '').split('=')[1];
const KEYS = ['A', 'B', 'C', 'D'];
const SOURCES = { police: 'questions-police.json', customs: 'questions-customs.json', police4: 'questions-police4.json' };

// 卷別表照 scrape-police.js / scrape-customs.js 的 SESSIONS×SUBJECTS。
// 那兩支把表寫在 main() 裡面沒 export，所以這裡重列；加年份時兩邊都要動。
const CODE = {
  police: { 108: '108070', 109: '109070', 110: '110070', 111: '111070', 112: '112070', 113: '113060', 114: '114060', 115: '115060' },
  customs: { 108: '108050', 109: '109050', 110: '110050', 111: '111050', 112: '112050', 113: '113040', 114: '114040', 115: '115040' },
};
const CUSTOMS_LAW = { 108: '0307', 109: '0308', 110: '0308', 111: '0310', 112: '0308', 113: '0306', 114: '0305', 115: '0305' };

/** 共用題庫那一題的來源卷 → [考選部 code, c, s]；查不到回 null（整題跳過，不猜）。 */
function paperOf(src, year, subject) {
  const y = +year;
  const code = (CODE[src] || {})[y];
  if (!code) return null;
  if (src === 'customs') {
    if (subject === '法學知識') return [code, '101', CUSTOMS_LAW[y]];
    if (subject === '英文') return [code, '101', '0201'];
    if (subject === '國文（測驗）') return [code, '101', '0101'];
    return null;
  }
  if (src === 'police') {
    const c = y >= 115 ? '401' : '301';          // 115 年起三等行政警察從 c=301 移到 c=401
    if (subject === '行政學') return [code, c, y === 114 ? '0304' : '0301'];
    if (subject === '行政法') return [code, c, y === 109 ? '0402' : '0403'];
  }
  return null;
}

/*
 * 比對一律用 normText（NFC＋去空白，**保留標點**），不能用 skeleton。
 * skeleton 會把括號跟空白一起吃掉，於是「括號跑到下一格」這種壞法被判成一致：
 *   共用 A「應用民主（application democracy」B「）數位行銷（digitalmarketing）」
 *   主庫 A「應用民主（application democracy）」B「數位行銷（digital marketing）」
 * 兩邊 skeleton 完全相同（警察 112 行政學 #24 實測），整題逃過第一輪稽核。
 */
const optsN = (x) => KEYS.map((k) => normText((x.options || {})[k] || ''));
const optsS = (x) => KEYS.map((k) => skeleton((x.options || {})[k] || ''));
const sigOf = (x) => normText(x.question) + '||' + optsN(x).join('|') + '||' + String(x.answer);

/**
 * 題庫這一格算不算「等於原卷那一格」。
 * 原卷的最後一格尾巴會黏著答案卡劃記列號（警察 110 行政學 #4 的 D 後面是
 * 「13150 13550 13750」），所以允許原卷多出一截——但那一截**只能是數字與空白**。
 * 不可以寫成單純的 startsWith：被截斷的選項（「黑堡宣言（Blacksburg Manifesto」
 * 少了右括號）也是完整選項的前綴，那樣壞的那一份會被判成合格而逃過覆寫。
 */
const cellOk = (bankCell, paperCell) => !!bankCell
  && (paperCell === bankCell
    || (paperCell.startsWith(bankCell) && /^[\d\s]+$/.test(paperCell.slice(bankCell.length))));
const allOk = (cells, paper) => cells.every((v, i) => cellOk(v, paper[i]));

(async () => {
  const main = {};
  for (const [src, f] of Object.entries(SOURCES)) {
    const p = path.join(BK, f);
    if (!fs.existsSync(p)) continue;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const idx = new Map();
    for (const q of (Array.isArray(j) ? j : j.questions)) {
      // 配對鍵用「年份＋題號＋科目」。不能用題幹——題幹壞掉時本來就對不上
      // （共用那份的題幹是「confront」）；也不能用選項集合，選項正是壞掉的東西。
      const k = String(q.exam_code || '').slice(0, 3) + '|' + q.number + '|' + q.subject;
      if (idx.has(k)) { idx.set(k, null); continue; }   // 一鍵多題就廢掉這個鍵，寧可跳過
      idx.set(k, q);
    }
    main[src] = idx;
  }

  // 先挑出「不一致」的，再依卷分組抓原卷（一張卷只抓一次）
  const banks = {}, todo = {};
  let pairable = 0, consistent = 0;
  for (const f of fs.readdirSync(path.join(BK, 'shared-banks')).filter((x) => x.endsWith('.json'))) {
    if (ONLY && f !== ONLY + '.json') continue;
    const raw = JSON.parse(fs.readFileSync(path.join(BK, 'shared-banks', f), 'utf8'));
    banks[f] = { raw, dirty: false };
    for (const q of raw.questions || []) {
      const idx = main[q.source_exam_code];
      if (!idx) continue;
      const m = idx.get(q.roc_year + '|' + q.number + '|' + q.subject);
      if (!m) continue;
      pairable++;
      if (sigOf(q) === sigOf(m)) { consistent++; continue; }
      const g = q.source_exam_code + '|' + q.roc_year + '|' + q.subject;
      (todo[g] = todo[g] || []).push({ f, q, m });
    }
  }
  console.log('可配對 ' + pairable + ' 題｜一致 ' + consistent + ' 題｜不一致 '
    + Object.values(todo).reduce((a, b) => a + b.length, 0) + ' 題，分佈在 ' + Object.keys(todo).length + ' 張卷\n');

  const T = { fixed: 0, already: 0, sharedBetter: 0, neither: 0, nopaper: 0, nocfg: 0, badmain: 0 };
  for (const g of Object.keys(todo).sort()) {
    const [src, year, subject] = g.split('|');
    const cfg = paperOf(src, year, subject);
    if (!cfg) { T.nocfg += todo[g].length; console.log('?? ' + g + ' 查不到考選部卷別，' + todo[g].length + ' 題跳過'); continue; }
    let pq;
    try { pq = await paperQuestions(...cfg); }
    catch (e) { T.nopaper += todo[g].length; console.log('!! ' + g + ' 原卷取不到（' + cfg.join('/') + '）：' + e.message.slice(0, 50)); continue; }
    const notes = [];
    for (const { f, q, m } of todo[g]) {
      const p = pq.get(+q.number);
      if (!p) { T.nopaper++; notes.push('#' + q.number + ' 原卷沒解出'); continue; }
      const pn = KEYS.map((k) => normText(p.options[k] || ''));
      const ps = KEYS.map((k) => skeleton(p.options[k] || ''));
      if (pn.some((v) => !v)) { T.nopaper++; notes.push('#' + q.number + ' 原卷選項不全'); continue; }
      const mo = optsN(m);
      // 主題庫的四個選項要存在、彼此不同，而且逐格等於原卷（cellOk 容許原卷尾巴
      // 多出劃記列號）。任何一條不過就不動。
      if (mo.some((v) => !v) || new Set(mo).size !== 4) { T.badmain++; notes.push('#' + q.number + ' 主題庫選項本身不乾淨'); continue; }
      // 兩層比：先用 normText（保留標點）。原卷的文字層有時把全形標點抽成半形，
      // 那種情況退一層用 skeleton，但**只有在共用那份連 normText 都不合的時候**
      // 才算主庫過關，否則會把本來對的共用那份換成比較差的。
      const mainN = allOk(mo, pn), sharedN = allOk(optsN(q), pn);
      const mainS = allOk(optsS(m), ps), sharedS = allOk(optsS(q), ps);
      const mainOk = mainN || (mainS && !sharedN);
      const sharedOk = sharedN || (sharedS && !mainN);
      if (mainOk && sharedOk) { T.already++; notes.push('#' + q.number + ' 選項兩邊都合原卷'); }
      else if (!mainOk && sharedOk) { T.sharedBetter++; notes.push('#' + q.number + ' ⚠️ 共用才合原卷，不動'); continue; }
      else if (!mainOk) { T.neither++; notes.push('#' + q.number + ' 兩邊都不合原卷，不動'); continue; }
      else { T.fixed++; notes.push('#' + q.number + ' ✓ 改成主題庫那一份'); }
      q.question = m.question;
      q.options = Object.fromEntries(KEYS.map((k) => [k, m.options[k]]));
      q.answer = m.answer;
      banks[f].dirty = true;
    }
    console.log(g.padEnd(28) + ' ' + notes.join('  '));
  }

  console.log('\n覆寫 ' + T.fixed + ' 題（選項原本不合原卷）｜連帶同步題幹／答案 ' + T.already
    + ' 題（選項本來就對）｜共用才合原卷 ' + T.sharedBetter + '｜兩邊都不合 ' + T.neither
    + '｜原卷解不出 ' + T.nopaper + '｜沒卷別設定 ' + T.nocfg + '｜主庫選項不乾淨 ' + T.badmain);
  for (const [f, b] of Object.entries(banks)) {
    if (!b.dirty) continue;
    if (typeof b.raw.bankVersion === 'number') b.raw.bankVersion += 1;
    b.raw.last_synced_at = new Date().toISOString();
    console.log('  · ' + f + ' bankVersion → ' + b.raw.bankVersion);
    if (APPLY) atomicWriteJson(path.join(BK, 'shared-banks', f), b.raw);
  }
  if (!APPLY) console.log('\n（這是試跑，加 --apply 才寫檔）');
})();
