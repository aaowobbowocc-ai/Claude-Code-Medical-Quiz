#!/usr/bin/env node
/**
 * 把國營聯招（台電卷）標了 incomplete 的題，拿回原卷的「試題解答 PDF」再對一次。
 *
 * 這些卷不是考選部的，所以 recheck-incomplete-flags.js 那條路一律回「認不出原卷」。
 * 台電官網的試題解答 PDF 題目與答案印在一起（`[D] 29. …`），_tmp/taipower-cache
 * 裡已經有 scrape-taipower.js 抓過的快取，不用再連網。
 *
 * 抓到的三種壞法：
 *   · 選項重複（企管 100 #29 的 C、D 一模一樣；財會 101 #3 的 A、B 一樣）——
 *     100~102 年的卷是掃描檔，題庫那幾年是 OCR 補的，所以會有整格被複製的。
 *   · 題幹裡的程式碼被改壞（資訊 113 #17 的 `sum *= i` 原卷是 `sum += i`，
 *     照題庫那樣跑永遠是 0，四個選項一個都對不上）。
 *   · 旗標其實是誤判，原卷逐字一樣。
 *
 * 比對用題幹找卷（不信題號，因為題庫的題號曾經跟原卷錯開）。
 * 一題只能對到一份原卷，對到兩份以上就不動。
 *
 *   node scripts/recheck-taipower-flags.js [--apply]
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

/** 字形壞掉的訊號：圈號被畫成「A○1EA」、豆腐字、私用區。 */
const junky = (x) => /A○\d+EA?|[�-]/.test(
  String(x.question || '') + KEYS.map((y) => String((x.options || {})[y] || '')).join(''));

(async () => {
  const files = fs.readdirSync(BK).filter((f) => /^questions-state-.*\.json$/.test(f) && !/\.bak/.test(f));
  const targets = [];
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    for (const q of arr) {
      /*
       * 除了標了 incomplete 的，再收「字形壞掉看得出來」的題：
       * 圈號在這批 PDF 裡被畫成「A○1EA」（財會 109 #41、#50 的題幹與選項全中），
       * 畫面上就是一串亂碼，既有稽核（四格有字、不重複）看不到。
       */
      if (q.incomplete || /A○\d+EA?/.test(String(q.question) + JSON.stringify(q.options || {}))) {
        targets.push({ f, j, arr, q });
      }
    }
  }
  if (!targets.length) { console.log('沒有標 incomplete 的台電題'); return; }
  console.log('待查 ' + targets.length + ' 題');

  if (!fs.existsSync(CACHE)) { console.log('沒有 _tmp/taipower-cache，先跑 scrape-taipower.js'); return; }
  const pdfs = fs.readdirSync(CACHE).filter((x) => x.endsWith('.pdf'));
  console.log('快取 ' + pdfs.length + ' 份原卷，開始解析…');

  /** 題幹骨架前綴 -> [{file, num, q}]，一份卷解一次。 */
  const index = [];
  for (const p of pdfs) {
    let text = null;
    try { text = (await pdfParse(fs.readFileSync(path.join(CACHE, p)))).text; } catch { continue; }
    if (!text || text.length < 200) continue;
    let parsed = null;
    try { parsed = parseTaipowerPdf(text); } catch { continue; }
    const list = (parsed && (parsed.questions || parsed)) || [];
    if (!Array.isArray(list)) continue;
    for (const x of list) index.push({ pdf: p, x });
  }
  console.log('原卷題目共 ' + index.length + ' 題');

  let fixed = 0, ok = 0, kept = 0;
  const dirty = new Set();
  for (const t of targets) {
    const { q } = t;
    const tag = t.f.replace('questions-', '').replace('.json', '') + ' ' + q.exam_code + ' #' + q.number;
    const k = nz(q.question).slice(0, 24);
    if (k.length < 6) { console.log('  ⊘ ' + tag + '：題幹太短，認不出是哪一題'); kept++; continue; }
    let hits = index.filter((e) => nz(e.x.question || e.x.stem || '').includes(k));
    /*
     * 題幹短的題（「下列何者為從物？」只有 8 個字）光靠題幹會對到好幾題，
     * 再要求至少兩個選項對得上。
     */
    if (hits.length > 1 && k.length < 14) {
      const two = hits.filter((e) => KEYS.filter((x) => nz((e.x.options || {})[x]) === nz((q.options || {})[x])).length >= 2);
      if (two.length) hits = two;
    }
    /*
     * 同一題會同時出現在兩個類別的卷上（113 年企管與人資的 #35 是同一題），
     * 內容完全一樣就當成一筆 —— 不然永遠卡在「對到 2 筆」。
     */
    if (hits.length > 1) {
      const sig = (e) => nz(e.x.question || '') + '|' + KEYS.map((x) => nz((e.x.options || {})[x])).join('|')
        + '|' + String(e.x.answer || '') + '|' + (e.x.disputed ? 'D' : '');
      let uniq = [...new Map(hits.map((e) => [sig(e), e])).values()];
      /*
       * 同一張卷在快取裡有兩個版本：原始的試題解答與疑義處理後重新公告的那份。
       * 送分與多答案只會被加上去、不會被收回，所以打對台的時候信有爭議標記的那份。
       */
      if (uniq.length > 1 && uniq.some((e) => e.x.disputed)) uniq = uniq.filter((e) => e.x.disputed);
      /*
       * 兩個版本有時只差在字形有沒有壞：財會 109 那張卷一份是乾淨的「○1○2」、
       * 另一份整卷的圈號都變成「A○1EA」。有乾淨的就不要拿壞的。
       */
      if (uniq.length > 1 && uniq.some((e) => !junky(e.x))) uniq = uniq.filter((e) => !junky(e.x));
      if (uniq.length === 1) hits = uniq;
    }
    if (hits.length !== 1) { console.log('  ⊘ ' + tag + '：原卷對到 ' + hits.length + ' 筆'); kept++; continue; }
    const src = hits[0].x;
    const so = src.options || {};
    const stem = String(src.question || src.stem || '').trim();
    const ans = String(src.answer || '');
    if (!KEYS.every((x) => String(so[x] || '').trim())) { console.log('  ⊘ ' + tag + '：原卷這題選項解不齊'); kept++; continue; }
    if (new Set(KEYS.map((x) => nz(so[x]))).size !== 4) { console.log('  ⊘ ' + tag + '：原卷這題選項也重複'); kept++; continue; }
    if (!ans) { console.log('  ⊘ ' + tag + '：原卷沒給答案（標記 ' + JSON.stringify(src.answer) + '、送分或爭議）'); kept++; continue; }

    const sameStem = nz(stem) === nz(q.question);
    const sameOpts = KEYS.every((x) => nz(so[x]) === nz((q.options || {})[x]));
    const sameAns = ans === String(q.answer);
    if (sameStem && sameOpts && sameAns) {
      console.log('  ○ ' + tag + '：跟原卷逐字一樣，解除隱藏');
      delete q.incomplete; delete q.incomplete_reason; dirty.add(t.f); ok++; continue;
    }
    console.log('  ✓ ' + tag + '：用原卷覆寫（' + hits[0].pdf.slice(0, 8) + '…）');
    if (!sameStem) {
      console.log('      舊 ' + String(q.question).replace(/\s+/g, ' ').slice(0, 90));
      console.log('      新 ' + stem.replace(/\s+/g, ' ').slice(0, 90));
    }
    for (const x of KEYS) {
      if (nz(so[x]) === nz((q.options || {})[x])) continue;
      console.log('        ' + x + '. ' + String((q.options || {})[x]).replace(/\s+/g, ' ').slice(0, 44)
        + '  →  ' + String(so[x]).replace(/\s+/g, ' ').slice(0, 44));
    }
    if (!sameAns) console.log('        答案 ' + q.answer + ' → ' + ans);
    q.question = stem;
    q.options = { A: String(so.A).trim(), B: String(so.B).trim(), C: String(so.C).trim(), D: String(so.D).trim() };
    q.answer = ans;
    q.explanation = '';
    delete q.incomplete; delete q.incomplete_reason;
    dirty.add(t.f); fixed++;
  }

  if (APPLY) {
    for (const f of dirty) {
      const t = targets.find((x) => x.f === f);
      fs.writeFileSync(path.join(BK, f), JSON.stringify(t.j, null, 2) + '\n', 'utf8');
    }
  }
  console.log('\n' + (APPLY ? '已改' : '可改') + '：原卷覆寫 ' + fixed + '｜誤判解除隱藏 ' + ok + '｜保留 ' + kept);
})();
