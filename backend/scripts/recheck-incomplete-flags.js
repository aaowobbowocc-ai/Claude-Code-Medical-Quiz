#!/usr/bin/env node
/**
 * 把「標了 incomplete（前端隱藏）」的題再拿回考選部原卷對一次。
 *
 * 標記是歷次修復留下來的待辦，但原卷重解的能力一直在進步（版面幾何、整場次
 * 清冊、欄位重建都是後來才有的），所以有些題其實早就不壞了，只是沒人回頭看：
 *   · 醫師一階 106100 醫學(二) #17 標的是 wrong_source_paper，但題幹、四個選項
 *     與答案跟原卷逐字一樣 —— 標記本身是誤判，隱藏了一題好題。
 *   · 獸醫 104090 獸醫公共衛生學 #63 的題幹被改壞成另一個意思（「真胃」→「真實」、
 *     「牛」→「羊」、「適當設計」→「暴露設計」，D 整句換掉），原卷是完好的。
 *
 * 三種結果：
 *   · 跟原卷逐字一樣 → 解除隱藏。
 *   · 對不上但原卷解得出來 → 就地用原卷覆寫（題組情境保留，原卷那個題號
 *     只印「承上題…」那一段），再解除隱藏。
 *   · 原卷認不出來或解不齊 → 原樣保留，印出原因。
 *
 * 不動 id。image_options／missing_image 這類「原卷有圖、題庫沒圖」的標記不處理，
 * 那是切圖工具的事（見 reference_figure_extractors）。
 *
 *   node scripts/recheck-incomplete-flags.js [--apply] [--exam=vet]
 */
const fs = require('fs');
const path = require('path');
const { identifyPaper, rebuildOne, applyRebuild, KEYS, cmp } = require('./lib/moex-one-question-rebuild');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--exam=')) || '').split('=')[1];
/** 只看「內容壞掉」那幾種標記；缺圖／選項是圖不在這支的守備範圍。 */
const KINDS = ['wrong_source_paper', 'broken_options', 'stem_split_into_options',
  'header_swallowed', 'quote_spill', 'wrong_question_number', 'true'];
const JUNK = /[�-]/;

const MARK = '【題組情境】';
const split = (q) => {
  const s = String(q.question || '');
  if (!s.startsWith(MARK)) return { ctx: null, body: s };
  const seg = s.split('\n\n');
  return { ctx: seg.slice(0, -1).join('\n\n'), body: seg[seg.length - 1] };
};

(async () => {
  const files = fs.readdirSync(BK).filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak/.test(f));
  let ok = 0, fixed = 0, kept = 0;

  for (const f of files) {
    const exam = f.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '');
    if (ONLY && exam !== ONLY) continue;
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    if (!arr) continue;
    const targets = arr.filter((q) => q.incomplete && q.exam_code
      && KINDS.includes(String(q.incomplete_reason || q.incomplete || '')));
    if (!targets.length) continue;

    const papers = {};
    let dirty = false;
    for (const q of targets) {
      const tag = exam + ' ' + q.exam_code + ' ' + q.subject + ' #' + q.number;
      const key = q.exam_code + '|' + q.subject;
      if (papers[key] === undefined) {
        papers[key] = null;
        const items = arr.filter((x) => x.exam_code === q.exam_code && x.subject === q.subject && !x.incomplete);
        if (items.length >= 6) {
          try { papers[key] = await identifyPaper({ exam, code: q.exam_code, subject: q.subject, siblings: items, broken: [] }); }
          catch (e) { console.log('    (認卷例外 ' + e.message + ')'); }
        }
      }
      const p = papers[key];
      if (!p) { console.log('  ⊘ ' + tag + '：認不出原卷'); kept++; continue; }

      const src = p.off.get(+q.number) || p.off.get(String(q.number))
        || (p.off2 && (p.off2.get(+q.number) || p.off2.get(String(q.number))));
      const { ctx, body } = split(q);
      // 逐字一樣 → 標記是誤判
      if (src) {
        const sameStem = cmp(src.stem) === cmp(body) || cmp(src.stem).includes(cmp(body));
        const sameOpts = KEYS.every((k, i) => cmp((q.options || {})[k] || '') === cmp(src.options[i] || ''));
        const sameAns = String(p.answers[String(q.number)] || '') === String(q.answer);
        if (sameStem && sameOpts && sameAns) {
          console.log('  ○ ' + tag + '：跟原卷逐字一樣，解除隱藏');
          delete q.incomplete; delete q.incomplete_reason; dirty = true; ok++; continue;
        }
      }
      const r = rebuildOne(p, q, null);
      if (!r.ok) { console.log('  ⊘ ' + tag + '：' + r.reason); kept++; continue; }
      if (JUNK.test(r.stem + Object.values(r.options).join(''))) {
        console.log('  ⊘ ' + tag + '：原卷這一題的文字層有豆腐字，不拿來蓋'); kept++; continue;
      }
      console.log('  ✓ ' + tag + '（命中率 ' + (p.hit * 100).toFixed(0) + '%）用原卷覆寫');
      console.log('      舊 ' + body.replace(/\s+/g, ' ').slice(0, 80) + '  ans=' + q.answer);
      console.log('      新 ' + r.stem.replace(/\s+/g, ' ').slice(0, 80) + '  ans=' + r.answer);
      for (const k of KEYS) {
        const a = String((q.options || {})[k] || '').replace(/\s+/g, ' ');
        const b = String(r.options[k]).replace(/\s+/g, ' ');
        console.log('        ' + k + '. ' + (cmp(a) === cmp(b) ? '（同）' : a.slice(0, 50) + '  →  ') + (cmp(a) === cmp(b) ? '' : b.slice(0, 50)));
      }
      applyRebuild(q, r);
      if (ctx) q.question = ctx + '\n\n' + r.stem;   // 題組情境是印在卷上的引言，留著
      delete q.incomplete; delete q.incomplete_reason;
      dirty = true; fixed++;
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  console.log('\n' + (APPLY ? '已改' : '可改') + '：誤判解除隱藏 ' + ok + '｜原卷覆寫 ' + fixed + '｜保留 ' + kept);
})();
