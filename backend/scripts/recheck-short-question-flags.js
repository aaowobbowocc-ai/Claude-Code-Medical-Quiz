#!/usr/bin/env node
/**
 * 重新檢查 `incomplete: 'short_question'`（題幹太短）這批旗標，並順手清掉
 * 克漏字題幹尾巴黏著的「原卷選項總表」。
 *
 * 這批旗標是當年 audit-all-questions 用「題幹字數」掃出來的，而英文克漏字
 * 的題幹本來就短 ——【題組情境】段裡有整篇文章與 ＿＿(6)＿＿ 這些空格，
 * 題幹只要寫「（本題為文章中第 6 格）」就答得出來。所以字數短不等於壞。
 *
 * 真正不能答的只有兩種：
 *   1. 文章不在這一題身上（題幹只有「依上文文意，選出最適合填入空格（15）的選項。」
 *      而【題組情境】沒有）—— 保留旗標，印出來另案處理。
 *   2. 連本題的空格標記都找不到 —— 保留旗標。
 *
 * 另外修一種看得到的髒：原卷把**每一格的選項總表**印在文章後面，抽進來就黏在
 * 題幹尾巴（關務 111 英文 #6：「…hyperloop. ＿＿(6)＿＿ ran run runs running
 * ＿＿(7)＿＿ open dig visit destroy …（本題為文章中第 6 格）」）。
 * 那串把別格的答案全攤在使用者眼前，而且本來就不是題幹。
 * 切在「第一個空格標記後面緊接著不成句的字串」那裡：只認
 * 「＿＿(N)＿＿ 之後到下一個 ＿＿(M)＿＿ 之間沒有標點」的那種，才是總表。
 *
 *   node scripts/recheck-short-question-flags.js [--apply]
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const MINE = 'short_question';

/** 本題的空格標記：＿＿(6)＿＿ / __6__ / （6） */
function hasOwnBlank(text, number) {
  const n = String(number);
  const U = '[＿_]{1,4}';
  return new RegExp(U + '\\(?' + n + '\\)?' + U).test(text)
    || new RegExp('__' + n + '__').test(text)
    || new RegExp('[（(]\\s*' + n + '\\s*[）)]').test(text);
}

/**
 * 單題（沒有【題組情境】）的填空：空格不帶題號，
 * 像「A _____ of scandals and revelations has…」。那種答得出來，
 * 不必找「本題的」標記 —— 整個題幹就只問這一格。
 */
const hasBareBlank = (text) => /[＿_]{3,}/.test(text);

/**
 * 「借文章」專用的空格標記：**只認下底線式**（＿＿(15)＿＿ / __15__）。
 * 不能沿用 hasOwnBlank —— 它連「（26）」這種裸括弧數字也算，而文章裡隨處
 * 都有括弧數字（引註、年份、題號）。實測會借錯：牙醫二階 101100 #26 去借 #80 的
 * 文章、獸醫 108100 #1 借 #79 的；而且借到文章的那一題又被下一題當成來源，整串連鎖。
 */
function hasBlankMarker(text, number) {
  const U = '[＿_]{2,4}';
  const n = String(number);
  return new RegExp(U + '[(（]?' + n + '[)）]?' + U).test(text)
    || new RegExp('__' + n + '__').test(text);
}

/** 題幹是「指示語」而不是題目本身 */
const POINTER = /^(?:依上文文意|依上文|依下文|請?依下[文列]|根據上文|依據上文|閱讀下文)/;

/**
 * 切掉文章後面那一串「每一格的選項總表」。
 *
 * 判準是**同一個空格號碼出現第二次**：文章裡每一格只會出現一次，
 * 總表會把 ＿＿(6)＿＿ ＿＿(7)＿＿… 再印一遍、各自後面跟著四個選項。
 * 第二次出現的那個標記就是總表的起點。
 *
 * ⚠️ 不可以改用「兩個標記之間沒有標點就是總表」那種判準。真正的克漏字文章
 * 常常整句沒有標點：警察四等 112070 英文 #39「__39__ depression can be really
 * easy and maybe even fun--the kind of fun __40__」——那樣會把整篇文章砍掉，
 * 15 題裡有 13 題是這種誤殺（2026-11-30 實測）。
 */
function stripOptionRoster(text) {
  const BLANK = /[＿_]{2,4}\(?(\d{1,2})\)?[＿_]{2,4}/g;
  const marks = [...String(text).matchAll(BLANK)];
  if (marks.length < 2) return text;
  const seen = new Set();
  for (const m of marks) {
    if (seen.has(m[1])) return String(text).slice(0, m.index).trim();
    seen.add(m[1]);
  }
  return text;
}

const label = (q) => (q.exam_code || q.source_exam_code + '-' + q.roc_year) + ' #' + q.number;

(async () => {
  const files = [
    ...fs.readdirSync(BK).filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak/.test(f)),
    ...fs.readdirSync(path.join(BK, 'shared-banks')).filter((f) => f.endsWith('.json')).map((f) => path.join('shared-banks', f)),
  ];
  let released = 0, cleaned = 0, kept = 0, borrows = 0, notes = 0;
  const borrowed = new Set();
  for (const f of files) {
    const p = path.join(BK, f);
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw.questions;
    if (!arr) continue;
    let dirty = false;
    for (const q of arr) {
      const name = path.basename(f).replace('.json', '') + ' ' + label(q);
      // 總表不分有沒有旗標，一律清掉 —— 它把別格的選項全攤在使用者眼前。
      const trimmed = stripOptionRoster(String(q.question || ''));
      if (trimmed !== String(q.question || '') && trimmed.length > 60) {
        console.log('  ✂ ' + name + ' 切掉題幹尾巴的選項總表（' + q.question.length + ' → ' + trimmed.length + ' 字）');
        q.question = trimmed;
        dirty = true; cleaned++;
      }
      /*
       * 題幹只有指示語（「依上文文意，選出最適合填入空格（15）的選項。」）的時候，
       * 文章在同一卷別的另一題身上（關務 111 英文：11-15 共用一篇，文章掛在 #12）。
       * 判準很緊：那一題的【題組情境】裡要**真的有本題的空格標記**，才借過來。
       */
      if (!/【題組情境】/.test(String(q.question || '')) && String(q.question || '').length < 60
        && POINTER.test(String(q.question || '').trim())) {
        const sib = arr.find((x) => x !== q && !borrowed.has(x)
          && String(x.exam_code || x.source_exam_code) === String(q.exam_code || q.source_exam_code)
          && String(x.roc_year || '') === String(q.roc_year || '')
          && x.subject === q.subject
          && /【題組情境】/.test(String(x.question || ''))
          && hasBlankMarker(String(x.question || '').split(/\n\n/)[0], q.number));
        if (sib) {
          const ctx = String(sib.question).split(/\n\n/)[0];
          q.question = ctx + '\n\n' + String(q.question).trim();
          console.log('  ⇠ ' + name + ' 從同卷 #' + sib.number + ' 借來題組文章');
          borrowed.add(q);   // 借到文章的不可以再當別人的來源（會連鎖）
          borrows++; dirty = true;
        }
      }
      /*
       * 題幹只有【題組情境】、正文邨是空的時候，使用者看到整篇文章却不知道
       * 在問哪一格（文章裡 (6) 到 (10) 都在）。跟旗標無關，一律補。
       * 不補的話主題庫跟共用題庫也會不一致 —— resync-shared-from-main 會把
       * 共用那份改成主題庫的版本，只改共用題庫的話下一輮就被蓋回去。
       */
      {
        const t0 = String(q.question || '');
        const body0 = /【題組情境】/.test(t0) ? t0.split(/\n\n/).slice(1).join('\n\n').trim() : '';
        if (/【題組情境】/.test(t0) && !body0 && hasBlankMarker(t0, q.number)) {
          q.question = t0.trim() + '\n\n（本題為文章中第 ' + q.number + ' 格）';
          console.log('  ＋ ' + name + ' 補上「第 ' + q.number + ' 格」');
          notes++; dirty = true;
        }
      }
      if (q.incomplete !== MINE) continue;
      const text = String(q.question || '');
      const grouped = /【題組情境】/.test(text);
      const hasPassage = grouped ? text.split(/\n\n/)[0].length > 120 : text.length > 60;
      if (!hasPassage) { kept++; console.log('  · ' + name + ' 保留：文章不在這一題身上（' + text.length + ' 字）'); continue; }
      if (!hasOwnBlank(text, q.number) && !(!grouped && hasBareBlank(text))) {
        kept++; console.log('  · ' + name + ' 保留：找不到本題的空格標記'); continue;
      }
      // 題幹只剩文章的話補一句「第幾格」，不然使用者不知道在問哪一格
      delete q.incomplete;
      delete q.incomplete_note;
      released++; dirty = true;
      console.log('  ○ ' + name + ' 解除隱藏（文章與空格標記都在）');
    }
    if (dirty) {
      if (typeof raw.bankVersion === 'number') {
        raw.bankVersion += 1;
        console.log('  · ' + path.basename(f) + ' bankVersion → ' + raw.bankVersion);
      }
      if (APPLY) atomicWriteJson(p, raw);
    }
  }
  console.log('\n解除隱藏 ' + released + ' 題｜補上「第 N 格」' + notes + ' 題｜借到題組文章 ' + borrows + ' 題｜切掉選項總表 ' + cleaned + ' 題｜保留 ' + kept + ' 題');
  if (!APPLY) console.log('（這是試跑，加 --apply 才寫檔）');
})();
