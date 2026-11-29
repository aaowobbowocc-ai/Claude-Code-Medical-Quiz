#!/usr/bin/env node
/**
 * 拿台電官網的「試題解答 PDF」把國營聯招題庫的答案整批對一遍。
 *
 * 這一類卷的答案就印在試題上（`[D] 29. …`、爭議題寫 `[A或D]`、送分寫
 * `[一律送分]`），所以原卷本身就是答案的來源，不必像考選部那樣另外抓答案卷。
 * 但 scrape-taipower.js 碰到「一律送分」時 parseTaipowerPdf 回的是
 * answer=null，寫進題庫就變成某個字母 —— 於是題庫宣告某一格是正解，
 * 而原卷其實整題送分：
 *   · 資訊 113 #17 的 C 程式照印的跑出來是 0，四個選項一個都對不上
 *     （所以才送分），題庫卻說答案是 A（12）。
 *   · 企管／人資 111 #33「下列何者為從物？」、113 #35「生成式AI參考指引」同樣。
 *
 * 比對一律走題幹（不信題號），而且**四個選項要逐格一樣**才比答案 ——
 * 選項對不上就代表解析有出入，這時候比答案字母只會是假警報
 * （見 procedure_answer_dispute_check）。
 *
 * 一題在兩個類別的卷上都出現是常態（企管與人資共用法學緒論），
 * 內容一樣就當一筆；內容不一樣就不動。
 *
 * 只動兩種：
 *   · 原卷寫送分 → 答案改成「送分」並標 disputed（前端會顯示一律給分）。
 *   · 原卷寫多答案（A或D）→ 答案改成「A,D」並標 disputed。
 * 單一字母對單一字母不一樣的，只印出來，不自動改。
 *
 *   node scripts/audit-taipower-answers.js [--apply]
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

(async () => {
  if (!fs.existsSync(CACHE)) { console.log('沒有 _tmp/taipower-cache，先跑 scrape-taipower.js'); return; }

  const pdfs = fs.readdirSync(CACHE).filter((x) => x.endsWith('.pdf'));
  const index = [];
  for (const p of pdfs) {
    let text = null;
    try { text = (await pdfParse(fs.readFileSync(path.join(CACHE, p)))).text; } catch { continue; }
    if (!text || text.length < 200) continue;
    let list = null;
    try { list = parseTaipowerPdf(text); } catch { continue; }
    if (!Array.isArray(list)) continue;
    for (const x of list) index.push({ pdf: p, x });
  }
  console.log('原卷 ' + pdfs.length + ' 份、解出 ' + index.length + ' 題');

  /*
   * 共用題庫 common_state_english 的題也是這批卷來的（共同科目英文），
   * 同一個送分／多答案的問題照樣有，所以一起查。它有 bankVersion，
   * 改到就要 +1 —— 前端是靠它發 SW 失效通知的（見 project_taipower_margin_number）。
   */
  const files = [
    ...fs.readdirSync(BK).filter((f) => /^questions-state-.*\.json$/.test(f) && !/\.bak/.test(f)),
    path.join('shared-banks', 'common_state_english.json'),
  ].filter((f) => fs.existsSync(path.join(BK, f)));
  let same = 0, give = 0, multi = 0, mism = 0, nohit = 0, optdiff = 0;
  const notes = [];

  for (const f of files) {
    const exam = path.basename(f).replace('questions-', '').replace('.json', '');
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    let dirty = false;
    for (const q of arr) {
      /*
       * 題幹短到 8 個字的題是有的（「下列何者為從物？」企管 111 #33），
       * 門檻訂 12 會把它們一律算成「對不到原卷」。下面本來就要求四個選項
       * 逐格一樣才比答案，所以題幹短不影響認題的可靠度。
       */
      const k = nz(q.question).slice(0, 24);
      if (k.length < 6) { nohit++; continue; }
      let hits = index.filter((e) => nz(e.x.question || '').includes(k));
      const sig = (e) => nz(e.x.question || '') + '|' + KEYS.map((x) => nz((e.x.options || {})[x])).join('|')
        + '|' + String(e.x.answer || '') + '|' + (e.x.disputed ? 'D' : '');
      if (hits.length > 1) {
        let uniq = [...new Map(hits.map((e) => [sig(e), e])).values()];
        /*
         * 同一張卷在快取裡會有兩個版本：原始的試題解答（`[C] 33.`）與疑義處理後
         * 重新公告的那份（`[一律送分] 33.`）。111 年人資卷兩份都在。
         * 送分與多答案只會被加上去、不會被收回，所以兩份打對台的時候一律信
         * 有爭議標記的那份。
         */
        if (uniq.length > 1 && uniq.some((e) => e.x.disputed)) {
          uniq = uniq.filter((e) => e.x.disputed);
        }
        if (uniq.length === 1) hits = uniq;
      }
      if (hits.length !== 1) { nohit++; continue; }
      const src = hits[0].x;
      const so = src.options || {};
      if (!KEYS.every((x) => nz(so[x]) && nz(so[x]) === nz((q.options || {})[x]))) { optdiff++; continue; }

      const tag = exam + ' ' + (q.exam_code || (q.source_exam_code + '-' + q.roc_year)) + ' #' + q.number;
      const bank = String(q.answer || '');
      if (src.answer === null && src.disputed) {
        if (bank === '送分') { same++; continue; }
        notes.push('  ✓ ' + tag + '：原卷「一律送分」，題庫寫 ' + bank + ' → 送分');
        q.answer = '送分'; q.disputed = true; delete q.incomplete; delete q.incomplete_reason;
        dirty = true; give++; continue;
      }
      // 多答案的爭議題（「A或D」→「A,D」）：兩個字母都要給分，題庫只寫一個的話
      // 選另一個的人會被判錯。is_multi 不能設（那是真的複選題）。
      if (src.disputed && String(src.answer).includes(',')) {
        if (bank === String(src.answer) && q.disputed) { same++; continue; }
        notes.push('  ✓ ' + tag + '：原卷兩個答案都給分，題庫寫 ' + bank + ' → ' + src.answer);
        q.answer = String(src.answer); q.disputed = true;
        delete q.incomplete; delete q.incomplete_reason;
        dirty = true; multi++; continue;
      }
      if (src.disputed && src.answer) {
        if (!q.disputed) {
          notes.push('  + ' + tag + '：原卷是爭議題但題庫沒標 disputed（答案 ' + bank + ' 相同）');
          q.disputed = true; dirty = true;
        }
        if (bank !== String(src.answer)) { notes.push('  ! ' + tag + '：題庫 ' + bank + '、原卷 ' + src.answer); mism++; continue; }
        same++; continue;
      }
      if (bank === String(src.answer)) { same++; continue; }
      notes.push('  ! ' + tag + '：題庫 ' + bank + '、原卷 ' + src.answer + '（選項逐格相同）');
      mism++;
    }
    if (dirty && typeof j.bankVersion === 'number') {
      j.bankVersion += 1;
      console.log('  · ' + exam + ' bankVersion → ' + j.bankVersion);
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  if (notes.length) console.log('\n' + notes.join('\n'));
  console.log('\n答案一致 ' + same + '｜' + (APPLY ? '已改' : '可改') + '送分 ' + give
    + '｜多答案補齊 ' + multi + '｜答案不符（只印不改）' + mism
    + '｜選項對不上不比 ' + optdiff + '｜對不到原卷 ' + nohit);
})();
