#!/usr/bin/env node
/**
 * 把共用題庫裡「現在就壞給使用者看」的題擋下來。
 *
 * health-report.js 2026-11-29 才開始掃 shared-banks/，於是翻出幾題
 * 組合題的圈號被 PDF 字型全壓成 ①（見 project_circled_option_collapse）：
 *   common_admin_studies_junior 105 #32 的四個選項都是「①①①①」，答案 B ——
 *   使用者點哪一個都是在猜，而且四格一字不差。
 * 這種題修不回來就不該出現（原卷重解要走 decode-circled-options.js 的
 * 字形比對＋遞增約束，但那支目前只認 questions*.json，接不到共用題庫）。
 *
 * 判準是規則，不是清單，所以可以重跑：
 *   · 四個非空選項之中有重複的
 *   · 圈號塌掉（某一格出現兩個以上同一個圈號，而且去掉圈號後剩不到三個字），
 *     且四格湊不滿題幹的 ①..K（湊得滿的是排序題，重複是題目本意）
 * 規則不再成立的時候會把自己標的旗標**收回去** —— 內容修好之後不必手動清。
 * 別人標的（reason 不是這支寫的）一律不碰。
 *
 *   node scripts/hide-broken-shared-questions.js [--apply]
 */
const fs = require('fs');
const path = require('path');
const { normText } = require('./lib/moex-normalize');

const BK = path.join(__dirname, '..');
const DIR = path.join(BK, 'shared-banks');
const APPLY = process.argv.includes('--apply');
const KEYS = ['A', 'B', 'C', 'D'];
const MINE = 'broken_options_shared';

/** 這一題壞在哪裡；沒壞回 null。 */
function diagnose(q) {
  const vals = KEYS.map((k) => String((q.options || {})[k] ?? ''));
  const nonEmpty = vals.filter((v) => v.trim()).map(normText);
  const dup = nonEmpty.length >= 2 && new Set(nonEmpty).size < nonEmpty.length;

  const stem = String(q.question ?? '');
  const kStem = Math.max(0, ...[...stem].filter((c) => /[①-⑳]/.test(c)).map((c) => c.codePointAt(0) - 0x245F));
  const seen = new Set(vals.join('').match(/[①-⑳]/g) || []);
  const covers = kStem > 0 && seen.size >= kStem;   // 排序題：四格湊滿題幹的 ①..K
  const bare = vals.map((v) => v.replace(/[①-⑳\s、，和及僅]/g, ''));
  const collapsed = !covers && vals.some((v, i) => /(①)[^①]*\1/.test(v) && bare[i].length <= 2);

  if (collapsed) return '組合題圈號被字型壓成 ①，選項無法分辨';
  if (dup) return '選項重複，無法分辨';
  return null;
}

(async () => {
  let hid = 0, released = 0;
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
    const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    const arr = j.questions || [];
    let dirty = false;
    for (const q of arr) {
      const why = diagnose(q);
      const label = f.replace('.json', '') + ' ' + q.source_exam_code + ' ' + q.roc_year + ' #' + q.number;
      if (why && !q.incomplete) {
        console.log('  ✗ ' + label + '：' + why);
        for (const k of KEYS) console.log('      ' + k + '. ' + JSON.stringify(String((q.options || {})[k])));
        q.incomplete = MINE;
        q.incomplete_note = why;
        dirty = true; hid++;
      } else if (!why && q.incomplete === MINE) {
        console.log('  ○ ' + label + '：已經修好了，解除隱藏');
        delete q.incomplete; delete q.incomplete_note;
        dirty = true; released++;
      }
    }
    if (dirty && typeof j.bankVersion === 'number') {
      j.bankVersion += 1;
      console.log('  · ' + f + ' bankVersion → ' + j.bankVersion);
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(DIR, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  console.log('\n' + (APPLY ? '已' : '可') + '隱藏 ' + hid + ' 題｜解除隱藏 ' + released + ' 題');
})();
