#!/usr/bin/env node
/**
 * 清掉選項尾巴黏著的卷頭／卷尾版面家具。
 *
 * 跨頁的時候「（請接背面）20140、20240 全一張 105年公務人員高等考試三級考試試題」
 * 這一串會整段接在最後一個選項後面。主題庫早就清過了，但**共用題庫沒有**
 * （共用題庫不在 health-report 的守備範圍，見 project_shared_bank_answer_shift）：
 *   common_admin_studies 105 #9 的 D ＝「不定期或數年一次之重大政事（請接背面）
 *   20140|20240全一張20440105年公務人員高等考試三級考試試題20640（背面）22540」
 *
 * 判準用共用模組的 deFurniture（第一個家具標記之後整段切掉），
 * 不要各自抄一份 regex —— 見 reference_moex_shared_libs。
 * 切完剩不到兩個字就不動（代表整格都是家具，那是另一種壞法）。
 *
 * 共用題庫改到會自動 bankVersion += 1（前端靠它發 SW 失效通知）。
 *
 *   node scripts/strip-option-furniture.js [--apply]
 */
const fs = require('fs');
const path = require('path');
const { deFurniture } = require('./lib/moex-one-question-rebuild');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');

(async () => {
  const targets = [
    ...fs.readdirSync(BK).filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak/.test(f)),
    ...fs.readdirSync(path.join(BK, 'shared-banks')).filter((f) => f.endsWith('.json'))
      .map((f) => path.join('shared-banks', f)),
  ];
  let fixed = 0, skipped = 0;
  for (const f of targets) {
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    if (!arr) continue;
    let dirty = false;
    for (const q of arr) {
      for (const k of Object.keys(q.options || {})) {
        const v = String(q.options[k]);
        const next = deFurniture(v);
        if (next === v.trim()) continue;
        if (next.replace(/\s+/g, '').length < 2) {
          console.log('  ⊘ ' + f + ' #' + q.number + ' ' + k + '：切完就空了，不動');
          skipped++; continue;
        }
        console.log('  ✓ ' + path.basename(f).replace('.json', '') + ' '
          + (q.exam_code || (q.source_exam_code + '-' + q.roc_year)) + ' #' + q.number + ' ' + k
          + (String(q.answer) === k ? '（正解）' : ''));
        console.log('      舊 ' + v.replace(/\s+/g, ' ').slice(0, 86));
        console.log('      新 ' + next.replace(/\s+/g, ' ').slice(0, 86));
        q.options[k] = next;
        dirty = true; fixed++;
      }
    }
    if (dirty && typeof j.bankVersion === 'number') {
      j.bankVersion += 1;
      console.log('  · ' + path.basename(f) + ' bankVersion → ' + j.bankVersion);
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  console.log('\n' + (APPLY ? '已清' : '可清') + ' ' + fixed + ' 格｜切完會空掉而保留 ' + skipped);
})();
