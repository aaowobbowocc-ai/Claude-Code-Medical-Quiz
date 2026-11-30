#!/usr/bin/env node
/**
 * 指定幾題，拿考選部原卷整題重解（題幹＋四個選項＋答案）。
 *
 * 為什麼不用 repair-options-from-paper：那支只修三種**判準明確**的壞法
 * （整組輪轉／開頭多一個字母／開頭黏著上一格的尾巴），其餘刻意不動。
 * 但「題幹的尾巴掉進選項 A，整組往下位移一格，最後一格整格不見」這種它分類不出來：
 *   關務 115040 英文 #20
 *     題庫 題幹「…the king was forced with no other option but to」
 *          A「his throne.」B「renounce」C「regard」D「yield」  答案 A
 *     原卷 題幹「…but to _____ his throne.」
 *          A「renounce」B「regard」C「yield」D「yodel」        答案 A
 *   答案字母是照原卷給的，所以題庫這一題的正解指到「his throne.」——
 *   使用者選 renounce（真正的答案）反而被判錯。
 * 這種要整題重解，不要逐格拼（見 procedure_port_repair_into_parser）。
 *
 * ⚠️ 卷別一律走 resolvePaper + readPaperOptions，跟 audit-options-vs-paper 同一組 lib。
 *    一開始改用 identifyPaper（題幹命中率探針）寫，結果關務 115040 英文認到別張卷，
 *    #20 被重解成一題櫻花季的題目——整題被換掉而且一點徵兆都沒有。
 *    稽核與修復用不同的 resolver，兩邊認的卷就會不一樣（見 reference_moex_shared_libs）。
 *
 * 四道閘（任何一條不過就不動這一題）：
 *   1. 題號在原卷上要是**同一題**：題幹開頭 10 個字互為子字串（題幹被截斷、
 *      被加【題組情境】前綴都還對得上）。這一條就是上面那個櫻花題的防線。
 *   2. 四個選項要解得齊、彼此不同、不帶 A. 標記、沒有豆腐字。
 *   3. 原卷的那一格要是**整行**（fullRaw），半行拿來覆蓋會把下半段砍掉。
 *   4. 新題幹不可以比舊題幹短太多（短於三分之一就當原卷沒解好）。
 *
 * 答案從考選部答案卷重讀（answerMap）。選項位移的時候「題庫存的字母」與
 * 「那個字母現在指的文字」已經脫鉤，只有答案卷說得準。
 *
 * ⚠️ 原卷也會壞。2026-11-30 拿「選項稽核說整組錯位」的 23 題試跑，結果**一題都不是
 *    單純的重排**：原卷那幾格自己就被切亂或被截斷，照著重解會比題庫原本更差 ——
 *      呼吸治療 103090 重症 #2 原卷 A「急性肺損傷：PaO2/FiO2 200 mm Hg 100 mm Hg；
 *        急性呼吸窘迫症候群：PaO2/FiO2」（雙欄排版被串成一行）／題庫那一份是通順的
 *      藥師一階 100030 卷二 #18 原卷題幹「下列何者不在紅外線的範圍之內？ 。A -1」
 *    所以改動不是「新四格 ＝ 舊四格的重排」、也不是「每一格都只是把舊的補長」的時候，
 *    一律要 --reviewed（逐題看過）才寫入。別把原卷當 ground truth。
 *
 *   node scripts/rebuild-questions-from-paper.js --targets=customs:115040:英文:20,... [--reviewed] [--apply]
 *   node scripts/rebuild-questions-from-paper.js --from=_tmp/zz-optaudit.json [--kind=選項文字與原卷不符] [--apply]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
const { nz, readPaperOptions } = require('./lib/moex-paper-options');
const { answerMap } = require('./lib/moex-answer-geo');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
// 風險高的那一類（不是重排、也不是單純補長）要逐題看過才寫入
const REVIEWED = process.argv.includes('--reviewed');
const argOf = (n) => (process.argv.find((a) => a.startsWith('--' + n + '=')) || '').split('=').slice(1).join('=');
const KEYS = ['A', 'B', 'C', 'D'];
const JUNK = /[�-]/;
const cmp = (t) => String(t == null ? '' : t).normalize('NFKC').replace(/\s+/g, '');
const cut = (t, n) => String(t == null ? '' : t).replace(/\s+/g, ' ').slice(0, n || 70);

function parseTargets() {
  const raw = argOf('targets');
  if (!raw) return [];
  return raw.split(',').filter(Boolean).map((t) => {
    const [exam, code, subject, number] = t.split(':');
    return { exam, code: String(code), subject: subject || null, number: +number };
  });
}

/** audit-options-vs-paper --json 的輸出 → targets（可用 --kind 篩） */
function fromAudit(file) {
  const onlyKind = argOf('kind');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : (raw.rows || []);
  const seen = new Set(), out = [];
  for (const r of list) {
    if (onlyKind && r.kind !== onlyKind) continue;
    const k = r.exam + ':' + r.code + ':' + (r.subject || '') + ':' + r.number;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ exam: r.exam, code: String(r.code), subject: r.subject || null, number: +r.number, kind: r.kind });
  }
  return out;
}

const fileOf = (exam) => exam === 'doctor1' ? 'questions.json' : 'questions-' + exam + '.json';

/** 原卷那一格的完整文字；拿不到整行回 null（閘 3） */
function wholeCell(cell) {
  if (!cell) return null;
  const full = String(cell.fullRaw || '').trim();
  const raw = String(cell.raw || '').trim();
  if (full) return full;
  // 沒有 fullRaw 的時候只接受「後面緊接著下一個標記或下一題」的那種
  if (raw && (cell.next === 'mark' || cell.next === 'head')) return raw;
  return null;
}

(async () => {
  const targets = argOf('from') ? fromAudit(argOf('from')) : parseTargets();
  if (!targets.length) { console.error('要給 --targets 或 --from'); process.exit(1); }
  const mupdf = await import('mupdf');

  const groups = {};
  for (const t of targets) {
    const g = t.exam + '|' + t.code + '|' + (t.subject || '');
    (groups[g] = groups[g] || []).push(t.number);
  }
  console.log('要處理 ' + targets.length + ' 題，分佈在 ' + Object.keys(groups).length + ' 張卷\n');

  const banks = {};
  const T = { fixed: 0, same: 0, stem: 0, cells: 0, nopaper: 0, notfound: 0, noans: 0, needReview: 0 };
  for (const g of Object.keys(groups).sort()) {
    const [exam, code, subject] = g.split('|');
    const f = fileOf(exam);
    if (!banks[f]) {
      const p = path.join(BK, f);
      if (!fs.existsSync(p)) { console.log('?? ' + f + ' 不存在'); T.notfound += groups[g].length; continue; }
      const rawJ = JSON.parse(fs.readFileSync(p, 'utf8'));
      banks[f] = { raw: rawJ, arr: Array.isArray(rawJ) ? rawJ : rawJ.questions, dirty: false };
    }
    const items = banks[f].arr.filter((q) => String(q.exam_code) === code && (!subject || q.subject === subject));
    if (!items.length) { console.log('?? ' + g + ' 題庫找不到這張卷'); T.notfound += groups[g].length; continue; }

    let parsed, ansMap = null;
    try {
      const p = await resolvePaper({ exam, code, subject: subject || items[0].subject, year: code.slice(0, 3), items });
      if (!p) { console.log('!! ' + g + ' 對不到官方卷'); T.nopaper += groups[g].length; continue; }
      const buf = await fetchSheet('Q', code, p.c, p.s);
      if (!buf) { console.log('!! ' + g + ' 抓不到試題卷'); T.nopaper += groups[g].length; continue; }
      parsed = readPaperOptions(mupdf, buf);
      try { ansMap = await answerMap(code, p.c, p.s, items.length, subject || items[0].subject); } catch (_) { ansMap = null; }
    } catch (e) { console.log('!! ' + g + ' 取卷失敗：' + e.message.slice(0, 50)); T.nopaper += groups[g].length; continue; }
    if (!parsed || !parsed.ok) { console.log('!! ' + g + ' 認不得選項標記'); T.nopaper += groups[g].length; continue; }

    console.log('== ' + g + '（版型 ' + parsed.mode + '，答案卷 ' + (ansMap && ansMap.map ? ansMap.map.size + ' 題' : '無') + '）');
    for (const n of groups[g].sort((a, b) => a - b)) {
      const q = items.find((x) => +x.number === n);
      if (!q) { console.log('   #' + n + ' 題庫沒有這一題'); T.notfound++; continue; }
      const cells = parsed.opts[n];
      const pStem = String(parsed.stems[n] || '').trim();
      if (!cells || !pStem) { console.log('   #' + n + ' ✗ 原卷解不到這一題'); T.nopaper++; continue; }

      // 閘 1：原卷這個題號是不是同一題
      const bHead = nz(String(q.question || '').replace(/^【題組情境】/, '')).slice(0, 10);
      const pn = nz(pStem);
      if (!(bHead.length >= 6 && pn.length >= 6 && (pn.includes(bHead) || nz(q.question).includes(pn.slice(0, 10))))) {
        console.log('   #' + n + ' ✗ 原卷這個題號是別一題（題幹對不上），不動');
        console.log('        題庫 ' + JSON.stringify(cut(q.question, 70)));
        console.log('        原卷 ' + JSON.stringify(cut(pStem, 70)));
        T.stem++; continue;
      }
      // 閘 2、3：四格要齊、整行、彼此不同、不帶標記、沒豆腐字
      const vals = KEYS.map((k) => wholeCell(cells[k]));
      const why = vals.some((v) => !v || !v.length) ? '原卷有格子解不出整行'
        : new Set(vals.map(cmp)).size !== 4 ? '原卷這一題的選項有重複'
          : vals.some((v) => /^[A-D]\s*[.．、]/.test(v)) ? '原卷選項還帶著 A. 標記'
            : vals.some((v) => JUNK.test(v)) || JUNK.test(pStem) ? '原卷這一題有豆腐字'
              : null;
      if (why) { console.log('   #' + n + ' ✗ ' + why + '，不動'); T.cells++; continue; }
      // 閘 4：新題幹不可以比舊題幹短太多
      const oldStem = String(q.question || '');
      const keepCtx = /【題組情境】/.test(oldStem) ? oldStem.split(/\n\n/)[0] : null;
      if (!keepCtx && nz(pStem).length * 3 < nz(oldStem).length) {
        console.log('   #' + n + ' ✗ 原卷題幹比題庫短太多（' + nz(pStem).length + ' vs ' + nz(oldStem).length + '），不動');
        T.stem++; continue;
      }

      const newStem = keepCtx ? keepCtx + '\n\n' + pStem : pStem;
      const newOpts = Object.fromEntries(KEYS.map((k, i) => [k, vals[i]]));
      const official = ansMap && ansMap.map ? ansMap.map.get(+n) || ansMap.map.get(String(n)) : null;
      const newAns = /^[ABCD]$/.test(String(official || '')) ? String(official) : null;
      if (!newAns) T.noans++;

      const before = { question: q.question, options: { ...(q.options || {}) }, answer: q.answer };
      // 閘 5：只有「四格重排」或「每一格都只是把舊的補長」才算低風險。
      const oldC = KEYS.map((k) => cmp(before.options[k] || ''));
      const newC = KEYS.map((k) => cmp(newOpts[k]));
      const permuted = newC.every((v) => v) && [...oldC].sort().join('|') === [...newC].sort().join('|');
      const grown = newC.every((v, i) => !oldC[i] || v === oldC[i] || v.startsWith(oldC[i]));
      if (!permuted && !grown && !REVIEWED) {
        console.log('   #' + n + ' ⚠️ 不是重排也不是補長，要 --reviewed 才寫入');
        for (const k of KEYS) {
          if (cmp(before.options[k] || '') === cmp(newOpts[k])) continue;
          console.log('        ' + k + ' 舊 ' + JSON.stringify(cut(before.options[k], 58)));
          console.log('          ' + ' 新 ' + JSON.stringify(cut(newOpts[k], 58)));
        }
        T.needReview++; continue;
      }
      const changed = cmp(before.question) !== cmp(newStem)
        || KEYS.some((k) => cmp(before.options[k] || '') !== cmp(newOpts[k]))
        || (newAns && String(before.answer) !== newAns);
      if (!changed) { console.log('   #' + n + ' ＝ 本來就跟原卷一樣'); T.same++; continue; }

      q.question = newStem;
      q.options = newOpts;
      if (newAns) q.answer = newAns;
      // explanation／disputed 是在描述舊的、錯的那一題
      if ('explanation' in q) q.explanation = '';
      delete q.disputed;
      T.fixed++; banks[f].dirty = true;

      console.log('   #' + n + ' ✓ 重解' + (newAns ? '（答案卷 ' + newAns + (String(before.answer) !== newAns ? '，原本 ' + before.answer : '') + '）' : '（答案卷沒給，答案不動 ' + before.answer + '）'));
      if (cmp(before.question) !== cmp(newStem)) {
        console.log('      題幹 舊 ' + JSON.stringify(cut(before.question, 92)));
        console.log('           新 ' + JSON.stringify(cut(newStem, 92)));
      }
      for (const k of KEYS) {
        if (cmp(before.options[k] || '') === cmp(newOpts[k])) continue;
        const mark = String(q.answer) === k ? '（正解）' : '';
        console.log('      ' + k + mark + ' 舊 ' + JSON.stringify(cut(before.options[k], 62)));
        console.log('      ' + ' '.repeat(1 + mark.length * 2) + ' 新 ' + JSON.stringify(cut(newOpts[k], 62)));
      }
    }
  }
  console.log('\n重解 ' + T.fixed + ' 題｜本來就一樣 ' + T.same + '｜題幹對不上／太短而擋下 ' + T.stem
    + '｜原卷選項不合格 ' + T.cells + '｜取不到卷 ' + T.nopaper + '｜題庫找不到 ' + T.notfound
    + '｜答案卷沒給（答案保留）' + T.noans + '｜要 --reviewed ' + T.needReview);
  for (const [f, b] of Object.entries(banks)) {
    if (!b.dirty) continue;
    console.log('  · ' + f + (APPLY ? ' 已寫入' : ' 待寫入'));
    if (APPLY) atomicWriteJson(path.join(BK, f), b.raw);
  }
  if (!APPLY) console.log('\n（這是試跑，加 --apply 才寫檔）');
})();
