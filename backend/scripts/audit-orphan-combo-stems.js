#!/usr/bin/env node
/**
 * 組合題的「項目列」整段不在題幹裡——選項是 `僅①②③` 這種純組合碼，
 * 題幹卻一個 ① 都沒有，使用者看到的是一題無從作答的空題。
 *
 * 跟同家族另外兩支的分工：
 *   decode-circled-options.js        選項格的圈號塌掉（題幹是好的）
 *   fix-collapsed-stem-item-markers.js  題幹的圈號塌成 ①①③③（標記還在，次序壞了）
 *   這一支                            題幹連標記都沒有（整列不見，或標記被整批拔掉）
 *
 * 成因在原卷版面：項目列常常自成一行印在題幹與選項之間，
 *   21
 *   下列電生理聽力檢查…那些檢查會採用短聲（click）為刺激音？
 *   ①ASSR ②DPOAE ③TEOAE ④ABR ⑤ECochG
 *   ①②③④⑤
 * 解析器把以圈號開頭的那一行當成選項列給吃了，於是題幹收在問號就結束。
 *
 * 判準：
 *   1. 至少三格選項是純組合碼（去掉「僅」與標點後只剩標記字），確定是組合題。
 *   2. 選項引用到的標記，在題幹裡一個都找不到。
 *      —— 只要題幹還有任何一個，那就是別型（次序壞掉／少列一兩項），交給上面兩支。
 *
 * ⚠️ 有圖的題要分開看：裸標記列（①②③④ 之間沒有文字）是**插圖的標籤**，
 *    不是題幹文字，補回去會把 project_figure_label_markers 那批白修。
 *    預設只輸出無圖的；--with-images 才把有圖的一起寫進候選清單。
 *
 * 輸出 _tmp/fragment-stems.json，直接餵給 repair-fragment-stems.js（它只改題幹、
 * 不動選項與答案，而且會比對選項確認不是整題被蓋掉）。
 *
 *   node scripts/audit-orphan-combo-stems.js            # 只看，不覆寫候選清單
 *   node scripts/audit-orphan-combo-stems.js --write    # 寫出 _tmp/fragment-stems.json
 */
const fs = require('fs');
const path = require('path');

const BK = path.join(__dirname, '..');
const WRITE = process.argv.includes('--write');
const WITH_IMAGES = process.argv.includes('--with-images');
const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮';
const STEMS = '甲乙丙丁戊己庚辛壬癸';
const KINDS = [{ name: '圈號', chars: CIRCLED }, { name: '天干', chars: STEMS }];

/*
 * 純組合碼：去掉「僅」「只」與標點後只剩標記字。
 * ⚠️ 這裡不能先 normalize('NFKC')——NFKC 會把 ① 變成 "1"，標記全消失，判準永遠是 false。
 */
const isCombo = (v, chars) => {
  const t = String(v == null ? '' : v).replace(/[\s\u00a0僅只有以上皆、,，和或及與（）()]/g, '');
  return t.length >= 2 && [...t].every((ch) => chars.includes(ch));
};

const rows = [];
const withImg = [];
const files = fs.readdirSync(BK)
  .filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();

for (const f of files) {
  const exam = f.replace(/^questions-?|\.json$/g, '') || 'doctor1';
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8')); } catch { continue; }
  const arr = Array.isArray(raw) ? raw : raw.questions;
  if (!Array.isArray(arr)) continue;

  for (const q of arr) {
    const opts = Object.values(q.options || {}).filter((x) => x != null).map(String);
    if (opts.length < 3) continue;
    const stem = String(q.question || '');
    // 題組題的題幹是併進來的情境文字，長度與原卷單題天生對不上，repair 那支也不處理
    if (/【題組/.test(stem)) continue;

    for (const k of KINDS) {
      const combo = opts.filter((o) => isCombo(o, k.chars));
      if (combo.length < 3) continue;
      const used = new Set();
      for (const o of combo) for (const ch of o) if (k.chars.includes(ch)) used.add(ch);
      if ([...used].some((ch) => stem.includes(ch))) break;   // 還找得到標記 → 交給別支
      const row = {
        exam, code: String(q.exam_code), subject: q.subject, n: +q.number, id: q.id,
        ans: q.answer || '', stem, kind: k.name, marks: [...used].join(''),
      };
      (((q.images && q.images.length) || q.image) ? withImg : rows).push(row);
      break;
    }
  }
}

const by = {};
for (const r of rows) by[r.exam] = (by[r.exam] || 0) + 1;
console.log(`選項是組合碼、題幹卻一個標記都沒有：無圖 ${rows.length} 題｜有圖 ${withImg.length} 題`);
console.log(Object.entries(by).sort((a, b) => b[1] - a[1])
  .map(([e, n]) => `  ${e} ${n}`).join('\n'));
if (withImg.length) {
  console.log(`\n有圖的 ${withImg.length} 題預設不進候選清單（裸標記列是插圖標籤，補回去會白修既有的圖題）：`);
  for (const r of withImg.slice(0, 12)) console.log(`  ${r.exam} ${r.code} ${r.subject} #${r.n} ${r.marks}`);
  if (withImg.length > 12) console.log(`  …另外 ${withImg.length - 12} 題`);
}

const out = WITH_IMAGES ? rows.concat(withImg) : rows;
if (WRITE) {
  fs.writeFileSync(path.join(BK, '_tmp', 'fragment-stems.json'), JSON.stringify(out, null, 1), 'utf8');
  console.log(`\n已寫出 _tmp/fragment-stems.json（${out.length} 筆）→ node scripts/repair-fragment-stems.js`);
} else {
  console.log('\n(只看；加 --write 才覆寫 _tmp/fragment-stems.json)');
}
