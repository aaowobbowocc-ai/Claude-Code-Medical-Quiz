#!/usr/bin/env node
/**
 * 組合題的「四格組合碼」跟原卷對不上——題庫四格是 ①②③／②③④／①②④／①③④，
 * 原卷其實是 ①②③④／①③／②④／①②③。四格整組都不是原卷那一組，
 * 答案字母於是指到一個原卷根本沒有的選項（audiologist 102030 #58 答案 D=①③④）。
 *
 * 為什麼既有的 audit-options-vs-paper.js 看不到：
 *   它用 readPaperOptions 讀原卷，遇到圈號字型壞掉的卷會整卷標成 comboSick，
 *   然後把所有組合題格子列進「組合題圈號塌掉(無法比對)」跳過（刻意的，
 *   因為在那條路徑上那幾格確實沒得比）。但同一份 PDF 走 mupdf structured text
 *   （paperQuestions 那條）圈號讀得出來，所以這一類其實比得了，只是沒人去比。
 *
 * 判準：兩邊都還原成數字集合再比**整組**（不看字母順序）。
 *   題庫 {123,234,124,134} vs 原卷 {1234,13,24,123} → 集合不同 → 報。
 *   只是 A/B/C/D 輪轉（集合相同、位置不同）另外標記，那是別一型（選項位移）。
 *
 * ⚠️ 只報不修。改選項會改變「哪個字母才對」，一定要配答案卷重新定答案，
 *    不能照著原卷順序硬填（見 procedure_options_vs_paper）。
 *
 *   node scripts/audit-combo-option-sets.js --exam=audiologist
 *   node scripts/audit-combo-option-sets.js --exam=audiologist,speech-therapist --json=out.json
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper } = require('./lib/moex-paper-resolve');
const { paperQuestions } = require('./fill-civil-gaps');

const BK = path.join(__dirname, '..');
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1];
const EXAMS = (arg('exam') || '').split(',').filter(Boolean);
const OUT = arg('json');
const C = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮';
const FILE = (e) => (e === 'doctor1' ? 'questions.json' : `questions-${e}.json`);

const isCombo = (v) => {
  const t = String(v == null ? '' : v).replace(/[\s\u00a0僅只有以上皆、,，和或及與（）()]/g, '');
  return t.length >= 2 && [...t].every((c) => C.includes(c));
};
/** 組合碼 → 排序後的數字字串，①③ 與 ③① 視為同一格 */
const codeOf = (v) => [...String(v == null ? '' : v)]
  .filter((c) => C.includes(c)).map((c) => C.indexOf(c) + 1)
  .sort((a, b) => a - b).join(',');
/** 格子裡的圈號若非嚴格遞增＝這一側的圈號字型塌掉了，不能拿來比 */
const strictInc = (v) => {
  const s = [...String(v == null ? '' : v)].filter((c) => C.includes(c)).map((c) => C.indexOf(c) + 1);
  return s.length >= 2 && s.every((x, i) => i === 0 || x > s[i - 1]);
};

(async () => {
  const bad = []; const rotated = []; const why = {};
  const bump = (k, n = 1) => { why[k] = (why[k] || 0) + n; };
  let papers = 0; let checked = 0;

  const files = fs.readdirSync(BK)
    .filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();
  for (const f of files) {
    const exam = f.replace(/^questions-?|\.json$/g, '') || 'doctor1';
    if (EXAMS.length && !EXAMS.includes(exam)) continue;
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8')); } catch { continue; }
    const arr = Array.isArray(raw) ? raw : raw.questions;
    if (!Array.isArray(arr)) continue;

    const groups = {};
    for (const q of arr) {
      const o = Object.values(q.options || {}).filter((x) => x != null);
      if (o.length < 4 || o.filter(isCombo).length < 4) continue;
      (groups[q.exam_code + '|' + q.subject] = groups[q.exam_code + '|' + q.subject] || []).push(q);
    }
    for (const key of Object.keys(groups)) {
      const [code, ...rest] = key.split('|');
      const subject = rest.join('|');
      const items = groups[key];
      let src;
      try {
        const p = await resolvePaper({ exam, code, subject, year: String(code).slice(0, 3), items: arr.filter((q) => String(q.exam_code) === code && q.subject === subject) });
        if (!p) { bump('對不到官方卷', items.length); continue; }
        src = await paperQuestions(code, p.c, p.s);
      } catch (e) { bump('取卷/解析失敗: ' + String(e.message).slice(0, 30), items.length); continue; }
      papers++;

      for (const q of items) {
        const s = src.get(+q.number);
        if (!s) { bump('原卷解不到這個題號'); continue; }
        const po = ['A', 'B', 'C', 'D'].map((k) => String((s.options || {})[k] || ''));
        if (!po.every(isCombo)) { bump('原卷那四格不全是組合碼(解析沒對齊)'); continue; }
        if (!po.every(strictInc)) { bump('原卷圈號塌掉(無法比對)'); continue; }
        const mine = ['A', 'B', 'C', 'D'].map((k) => String((q.options || {})[k] || ''));
        if (!mine.every(strictInc)) { bump('題庫圈號塌掉(無法比對)'); continue; }
        /*
         * 交叉驗證：題幹定義了 ①–⑥，原卷那四格却從來沒用到 ⑤⑦ ——
         * 那是**解析漏掉格子的尾巴**，不是題庫錯。
         *   speech-therapist 107110 基礎言語科學 #39 原卷印的是
         *   (A)①②⑤ (B)③④⑥ (C)①③④⑥ (D)①②③④，而尾巴的 ⑤⑥
         *   印在 y 差 1px 的位置，被當成另一列丟掉，於是解成 (A)①②…
         *   —— 題庫其實是對的，報出來就是假警報。
         * 實測這一條剛好擋掉兩題誤報，14 題真壞的一題都沒漏。
         * 承上題（題幹自己沒有標記）不做這個檢查。
         */
        const marksOf = (t) => new Set([...String(t || '')].filter((c) => C.includes(c)).map((c) => C.indexOf(c) + 1));
        const inStem = marksOf(s.stem || q.question);
        const usedByPaper = new Set(po.flatMap((v) => [...marksOf(v)]));
        const usedByBank = new Set(mine.flatMap((v) => [...marksOf(v)]));
        if (inStem.size >= 2 && [...usedByBank].some((m) => inStem.has(m) && !usedByPaper.has(m))) {
          bump('原卷那四格沒用到題幹定義的標記(解析漏了格子尾巴)'); continue;
        }

        checked++;
        const mk = mine.map(codeOf); const pk = po.map(codeOf);
        if (mk.join('|') === pk.join('|')) continue;
        const row = {
          exam, code, subject, n: +q.number, id: q.id, answer: q.answer,
          bank: mk.join(' / '), paper: pk.join(' / '),
          stem: String(q.question || '').replace(/\s+/g, ' ').slice(0, 60),
        };
        // 集合相同、位置不同 → 只是 A/B/C/D 輪轉，屬於選項位移那一型
        if ([...mk].sort().join('|') === [...pk].sort().join('|')) rotated.push(row);
        else bad.push(row);
      }
    }
  }

  console.log(`對過 ${papers} 卷、${checked} 題組合題`);
  console.log(`\n■ 四格整組與原卷不同  ${bad.length} 題（答案字母可能指到原卷沒有的選項）`);
  for (const r of bad) {
    console.log(`   ${r.exam} ${r.code} ${r.subject} #${r.n}  答案 ${r.answer}`);
    console.log(`     題庫 ${r.bank}`);
    console.log(`     原卷 ${r.paper}`);
    console.log(`     ${r.stem}`);
  }
  console.log(`\n■ 只是 A/B/C/D 輪轉  ${rotated.length} 題（集合相同，屬選項位移型）`);
  for (const r of rotated.slice(0, 20)) console.log(`   ${r.exam} ${r.code} ${r.subject} #${r.n} 答案 ${r.answer}｜題庫 ${r.bank}｜原卷 ${r.paper}`);
  console.log('\n略過:', JSON.stringify(why, null, 1));
  if (OUT) { fs.writeFileSync(OUT, JSON.stringify({ bad, rotated, why }, null, 1), 'utf8'); console.log('已寫出', OUT); }
})().catch((e) => { console.error(e.stack); process.exit(1); });
