#!/usr/bin/env node
/**
 * 查「disputed（爭議題）」這個旗標有沒有官方依據。
 *
 * 前端只要看到 disputed 就在答案面板掛一條琥珀色的「⚠️ 爭議題（經試題疑義更正）」。
 * 但全站有 5,441 題帶這個旗標，而且 doctor1 104030 醫學(二) 一卷 100 題裡有 93 題
 * 帶著 —— 考選部的試題疑義一卷頂多兩三題，所以這顯然不是爭議題。
 * 實際成因：vision_uncertain 還不存在的年代，「答案待驗證」就是借 disputed 標的
 * （見 project_vision_uncertain），後來沒人回頭清，於是一堆答案早就驗過的題
 * 還在對使用者宣告「本題經試題疑義更正」。
 *
 * 真的有依據的留著不動：答案是「送分」或多字母（A,B）的、或是帶著
 * original_answer／correction_note 的，都是更正卷來的。只查「裸旗標」——
 * 單一字母答案、沒有任何更正紀錄的那 3,495 題。
 *
 * 判準是答案卷，不是猜：
 *   · 答案卷給的單一字母跟題庫一樣 → 這題的答案就是原始標準答案，沒被更正過，
 *     旗標沒依據，清掉。
 *   · 答案卷給的字母跟題庫不一樣 → 不清也不改，印出來另案處理
 *     （答案爭議要走 procedure_answer_dispute_check，不能只比字母）。
 *   · 卷末備註段真的寫了「第N題一律給分」的 → 旗標留著。
 *
 * 要注意 S 卷是**更正前**的標準答案，更正答案在另一份「更正清冊」裡
 * （audiologist 100090 聽覺與平衡 #38：S 卷寫 B、更正清冊改成 C）。
 * 所以更正過的題一定會跟 S 卷不一樣 —— 但那些題都帶著 correction_note／
 * original_answer（前一輪跑過整份清冊留下的），已經被 backed() 擋在外面，
 * 不會進到這支的候選裡。
 * 另外一道整卷把關：這張卷的答案對齊率低於 90% 就整卷不動 —— 對不齊的時候
 * 「某一題字母不同」是位移造成的假警報（見 procedure_answer_audit_sitewide）。
 *
 * 順便反查一遍：更正卷有、題庫卻**沒有**旗標的題（那才是漏標的爭議題）。
 *
 *   node scripts/audit-disputed-flags.js [--apply] [--exam=doctor1]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet, pdfText } = require('./lib/moex-paper-resolve');
const { parseCorrections } = require('./lib/moex-pdf-parse');
const { parseAnswerSheet } = require('./lib/moex-answer-sheet');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--exam=')) || '').split('=')[1];

/** 有更正紀錄的旗標不查。 */
const backed = (q) => {
  const ans = String(q.answer || '');
  return !ans || ans === '送分' || /[,，]/.test(ans) || ans.length > 1
    || !!q.original_answer || !!q.correction_note || !!q.disputed_note;
};

(async () => {
  const files = fs.readdirSync(BK).filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak/.test(f));
  let cleared = 0, kept = 0, mism = 0, noSheet = 0, lowAlign = 0, missingFlag = 0;
  const report = [];

  for (const f of files) {
    const exam = f.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '');
    if (ONLY && exam !== ONLY) continue;
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    if (!arr) continue;

    const groups = {};
    for (const q of arr) {
      if (!q.exam_code || q.number == null) continue;
      (groups[q.exam_code + '\u0001' + q.subject] = groups[q.exam_code + '\u0001' + q.subject] || []).push(q);
    }
    const todo = Object.keys(groups).filter((k) => groups[k].some((q) => q.disputed && !backed(q)));
    if (!todo.length) continue;
    let dirty = false;

    for (const key of todo) {
      const code = key.slice(0, key.indexOf('\u0001'));
      const subject = key.slice(code.length + 1);
      const items = groups[key];
      const bare = items.filter((q) => q.disputed && !backed(q));
      const tag = exam + ' ' + code + ' ' + subject;

      let pick = null;
      try { pick = await resolvePaper({ exam, code, year: String(code).slice(0, 3), subject, items }); }
      catch (e) { /* 認不出 */ }
      if (!pick) { console.log('  ⊘ ' + tag + '：認不出是哪張卷（' + bare.length + ' 題保留）'); noSheet += bare.length; continue; }

      let buf = null;
      try { buf = await fetchSheet('S', code, pick.c, pick.s); } catch { }
      if (!buf) { console.log('  ⊘ ' + tag + '：沒有答案卷（' + bare.length + ' 題保留）'); noSheet += bare.length; continue; }
      let answers = {}, corr = {};
      try { answers = await parseAnswerSheet(buf); } catch { }
      try { corr = parseCorrections(await pdfText(buf)); } catch { }
      const letters = Object.keys(answers).filter((n) => /^[ABCDE]$/.test(String(answers[n] || '')));
      if (letters.length < 10) { console.log('  ⊘ ' + tag + '：答案卷解不出字母（' + bare.length + ' 題保留）'); noSheet += bare.length; continue; }

      // 整卷對齊率：對不齊就整卷不動
      const checkable = items.filter((q) => /^[ABCDE]$/.test(String(q.answer || '')) && answers[String(q.number)]);
      const same = checkable.filter((q) => String(answers[String(q.number)]) === String(q.answer)).length;
      const align = checkable.length ? same / checkable.length : 0;
      if (checkable.length < 10 || align < 0.9) {
        console.log('  ⊘ ' + tag + '：答案對齊率 ' + (align * 100).toFixed(0) + '%（' + same + '/' + checkable.length + '），整卷不動');
        lowAlign += bare.length; continue;
      }

      let c = 0, k = 0, m = 0;
      for (const q of bare) {
        if (corr[+q.number]) { k++; continue; }                    // 真的在更正卷裡
        const a = String(answers[String(q.number)] || '');
        if (!/^[ABCDE]$/.test(a)) { k++; continue; }                // 答案卷沒給這題
        if (a !== String(q.answer)) {
          m++; report.push('  ! ' + tag + ' #' + q.number + '：題庫 ' + q.answer + '、答案卷 ' + a);
          continue;
        }
        delete q.disputed; dirty = true; c++;
      }
      // 反查：更正卷有、題庫沒標
      const unflagged = Object.keys(corr).filter((n) => {
        const hit = items.find((q) => +q.number === +n);
        return hit && !hit.disputed;
      });
      if (unflagged.length) {
        missingFlag += unflagged.length;
        report.push('  ? ' + tag + '：更正卷有 #' + unflagged.join(',') + ' 但題庫沒標 disputed');
      }
      console.log('  ' + (c ? '✓' : '○') + ' ' + tag + '（對齊 ' + (align * 100).toFixed(0) + '%）清 ' + c
        + '｜留 ' + k + (m ? '｜答案不符 ' + m : '') + (Object.keys(corr).length ? '｜更正卷 #' + Object.keys(corr).join(',') : ''));
      cleared += c; kept += k; mism += m;
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  if (report.length) console.log('\n--- 要人看的 ---\n' + report.join('\n'));
  console.log('\n' + (APPLY ? '已清' : '可清') + ' ' + cleared + ' 題的無依據旗標｜真的是爭議題或答案卷沒給 ' + kept
    + '｜答案與答案卷不符 ' + mism + '｜漏標 ' + missingFlag
    + '｜認不出卷或沒答案卷 ' + noSheet + '｜對齊率不足整卷不動 ' + lowAlign);
})();
