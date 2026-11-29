#!/usr/bin/env node
/**
 * 用台電原卷把國營聯招題庫對不上的題整題重建（題幹＋選項＋答案＋題組文章）。
 *
 * audit-taipower-answers.js 是「選項逐格一樣才比答案」，所以選項本身壞掉的題
 * 它一律跳過（報在「選項對不上不比」那一欄）。這支負責那一批。
 *
 * 認卷不靠檔名（快取是雜湊檔名），靠**題幹命中率**：拿這一卷題庫裡的題去打
 * 每一份快取 PDF，命中率最高而且過門檻的那一份就是原卷。同一張卷在快取裡常有
 * 兩個版本（疑義前／後、字形壞／不壞），命中率一樣時信「有爭議標記」與
 * 「字形乾淨」的那份。
 *
 * 實際抓到的（共同科目英文 103 整個克漏字段）：
 *   #29 的四個選項裝的是 #30 的，而且 D 尾巴黏著「二、克漏字」的段標題
 *   #31／#32／#35 題幹是**空的**（畫面上就是一題空白題）
 *   #33 的題幹是自己的選項那一行「(A) and (B) from (C) or (D) to [B] 3 4」
 *   #34 的題幹是克漏字文章的一小段
 * 共用題庫不在 health-report 的守備範圍（見 project_shared_bank_answer_shift），
 * 所以這些題一直是「使用者看得到、稽核看不到」。
 *
 * 只動「原卷解得出同一個題號、而且內容跟題庫不一樣」的題；原卷那一題解不齊
 * （四格沒滿、題幹空的）就不動，不要拿壞的去蓋。id 一律不動。
 *
 *   node scripts/repair-taipower-from-paper.js [--apply]
 */
const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const { parseTaipowerPdf } = require('./lib/taipower-parser');

const BK = path.join(__dirname, '..');
const CACHE = path.join(BK, '_tmp', 'taipower-cache');
const APPLY = process.argv.includes('--apply');
const KEYS = ['A', 'B', 'C', 'D'];
const nz = (t) => String(t == null ? '' : t).normalize('NFKC').replace(/\s+/g, '')
  .replace(/[（）]/g, (c) => (c === '（' ? '(' : ')'))
  .replace(/[，、]/g, ',').replace(/[。]/g, '.').replace(/[：]/g, ':');
const junky = (x) => /A○\d+EA?|[�-]/.test(
  String(x.question || '') + KEYS.map((y) => String((x.options || {})[y] || '')).join(''));

/*
 * 一格的新舊值差在哪裡 —— 決定能不能拿原卷蓋掉。
 *   'trim'  題庫 ＝ 原卷 ＋ 空白 ＋ 1~2 位數  → 原卷乾淨，蓋（這就是邊欄劃記列號）
 *   'addjunk' 原卷 ＝ 題庫 ＋ 空白 ＋ 1~2 位數 → 反過來是原卷帶著劃記列號，不要蓋
 *   'eaten' 題庫 ＝ 原卷 ＋ 數字（中間沒有空白）→ 原卷把真數字吃掉了
 *           （資訊 107 #10「86 存於位置 1010」被削成「…101」），不要蓋
 *   'other' 內容真的不一樣 → 交給呼叫方判斷
 */
const cellKind = (oldV, newV) => {
  const a = String(oldV == null ? '' : oldV).trim();
  const b = String(newV == null ? '' : newV).trim();
  if (a === b) return 'same';
  if (a.startsWith(b)) {
    const rest = a.slice(b.length);
    if (/^\s+\d{1,2}$/.test(rest)) return 'trim';
    if (/^\d+$/.test(rest)) return 'eaten';
  }
  if (b.startsWith(a)) {
    const rest = b.slice(a.length);
    if (/^\s*\d{1,2}$/.test(rest)) return 'addjunk';
  }
  /*
   * 內容真的不一樣的格子，再看數字有沒有變少。原卷那一格的圈號／數字被切掉
   * 一個的情況是有的（財會 107 #32 的 D「A○ 3E AA○ 4E」原卷只解出「○ 3 ○」，
   * 4 不見了）—— 題庫雖然字形壞掉，但資訊是完整的，不能拿少一個數字的去蓋。
   */
  const bag = (t) => (String(t).match(/[0-9]/g) || []).sort().join('');
  const oa = bag(a), ob = bag(b);
  for (const d of new Set(oa)) {
    const cnt = (x) => x.split(d).length - 1;
    if (cnt(oa) > cnt(ob)) return 'lostdigit';
  }
  return 'other';
};

(async () => {
  if (!fs.existsSync(CACHE)) { console.log('沒有 _tmp/taipower-cache，先跑 scrape-taipower.js'); return; }
  const papers = [];
  for (const p of fs.readdirSync(CACHE).filter((x) => x.endsWith('.pdf'))) {
    let text = null;
    try { text = (await pdfParse(fs.readFileSync(path.join(CACHE, p)))).text; } catch { continue; }
    if (!text || text.length < 200) continue;
    let list = null;
    try { list = parseTaipowerPdf(text); } catch { continue; }
    if (!Array.isArray(list) || !list.length) continue;
    papers.push({ pdf: p, byNum: new Map(list.map((x) => [+x.number, x])), list });
  }
  console.log('快取原卷 ' + papers.length + ' 份');

  const files = [
    ...fs.readdirSync(BK).filter((f) => /^questions-state-.*\.json$/.test(f) && !/\.bak/.test(f)),
    path.join('shared-banks', 'common_state_english.json'),
  ].filter((f) => fs.existsSync(path.join(BK, f)));

  let fixed = 0, skipped = 0, noPaper = 0;
  for (const f of files) {
    const label = path.basename(f).replace('questions-', '').replace('.json', '');
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    const groups = {};
    for (const q of arr) {
      const y = q.roc_year || String(q.exam_code || '').replace(/^\D*/, '');
      (groups[y] = groups[y] || []).push(q);
    }
    let dirty = false;

    for (const year of Object.keys(groups).sort()) {
      const items = groups[year];
      // 命中率：題庫這一卷有幾成的題幹能在這份 PDF 裡找到
      const probes = items.map((q) => nz(q.question).slice(0, 20)).filter((s) => s.length >= 12);
      if (probes.length < 8) { noPaper += items.length; continue; }
      let best = null;
      for (const p of papers) {
        const all = p.list.map((x) => nz(x.question || '')).join('|');
        const hit = probes.filter((s) => all.includes(s)).length / probes.length;
        if (!best || hit > best.hit + 1e-9) { best = { p, hit }; continue; }
        if (Math.abs(hit - best.hit) < 1e-9) {
          // 同分：挑有爭議標記（疑義後重新公告）且字形乾淨的那份
          const score = (x) => (x.list.some((e) => e.disputed) ? 2 : 0) + (x.list.some(junky) ? 0 : 1);
          if (score(p) > score(best.p)) best = { p, hit };
        }
      }
      if (!best || best.hit < 0.6) {
        console.log('  ⊘ ' + label + ' ' + year + '：認不出原卷（最高命中率 '
          + (best ? (best.hit * 100).toFixed(0) : 0) + '%、' + items.length + ' 題）');
        noPaper += items.length; continue;
      }
      let n = 0;
      for (const q of items) {
        const src = best.p.byNum.get(+q.number);
        if (!src) { skipped++; continue; }
        const stem = String(src.question || '').trim();
        const so = src.options || {};
        if (stem.length < 4 || !KEYS.every((x) => String(so[x] || '').trim())) { skipped++; continue; }
        if (new Set(KEYS.map((x) => nz(so[x]))).size !== 4) { skipped++; continue; }
        if (junky(src)) { skipped++; continue; }
        const sameStem = nz(stem) === nz(q.question);
        const sameOpts = KEYS.every((x) => nz(so[x]) === nz((q.options || {})[x]));
        if (sameStem && sameOpts) continue;
        // 原卷那份反而帶著劃記列號、或把真數字吃掉了 → 整題不動
        const kinds = KEYS.map((x) => cellKind((q.options || {})[x], so[x]));
        if (kinds.some((k) => k === 'addjunk' || k === 'eaten' || k === 'lostdigit')) {
          console.log('  ⊘ ' + label + ' ' + year + ' #' + q.number + '：原卷那一格比題庫差（'
            + KEYS.filter((x, i) => kinds[i] !== 'same' && kinds[i] !== 'trim' && kinds[i] !== 'other').join('/') + '），不動');
          skipped++; continue;
        }
        /*
         * 原卷解出來的題幹比題庫短很多時要小心（可能是原卷那題被切壞了）。
         * 但克漏字／閱讀測驗例外：那種題的題幹本來就只是一句「依據上文…」，
         * 而題庫那邊可能裝著文章的一段（英文 103 #34），長度比較一定會擋下來。
         * 有 case_context 就代表是題組題，放行。
         */
        if (!sameStem && !src.case_context && nz(stem).length * 3 < nz(q.question).length) { skipped++; continue; }
        console.log('  ✓ ' + label + ' ' + year + ' #' + q.number
          + '（' + best.p.pdf.slice(0, 8) + '…命中 ' + (best.hit * 100).toFixed(0) + '%）');
        if (!sameStem) {
          console.log('      舊題幹 ' + String(q.question).replace(/\s+/g, ' ').slice(0, 76));
          console.log('      新題幹 ' + stem.replace(/\s+/g, ' ').slice(0, 76));
        }
        for (const x of KEYS) {
          if (nz(so[x]) === nz((q.options || {})[x])) continue;
          console.log('        ' + x + '. ' + String((q.options || {})[x]).replace(/\s+/g, ' ').slice(0, 40)
            + '  →  ' + String(so[x]).replace(/\s+/g, ' ').slice(0, 40));
        }
        const ans = src.answer === null && src.disputed ? '送分' : String(src.answer || '');
        if (ans && ans !== String(q.answer)) console.log('        答案 ' + q.answer + ' → ' + ans);
        q.question = stem;
        q.options = { A: String(so.A).trim(), B: String(so.B).trim(), C: String(so.C).trim(), D: String(so.D).trim() };
        if (ans) q.answer = ans;
        if (src.disputed) q.disputed = true;
        if (src.case_context) q.case_context = src.case_context;
        // 舊解說在描述舊的、錯的那一題，要清掉；共用題庫本來沒有這個欄位就不要新增。
        if ('explanation' in q) q.explanation = '';
        delete q.incomplete; delete q.incomplete_reason;
        dirty = true; fixed++; n++;
      }
      if (n) console.log('  — ' + label + ' ' + year + ' 共改 ' + n + ' 題');
    }
    if (dirty && typeof j.bankVersion === 'number') {
      j.bankVersion += 1;
      console.log('  · ' + label + ' bankVersion → ' + j.bankVersion);
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  console.log('\n' + (APPLY ? '已改' : '可改') + ' ' + fixed + ' 題｜原卷那題解不齊而跳過 ' + skipped
    + '｜認不出原卷 ' + noPaper);
})();
