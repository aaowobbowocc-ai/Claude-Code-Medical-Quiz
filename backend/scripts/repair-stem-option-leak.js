#!/usr/bin/env node
/**
 * 修「選項文字漏進題幹」：題幹問號之後直接黏著選項 A（有時還連著 B）的內容。
 *
 *   題幹  以下身心障礙觀點的論述中，何者論述有誤？文化觀點下的身心障礙是指社會結構…
 *   (A) 文化觀點下的身心障礙是指社會結構…      ← 與題幹尾巴一模一樣
 *
 * 這型在 audit-all-questions.js 叫 `pollution`。2026-09-22 把一批被切壞的選項
 * 依原卷還原之後，本來看不出來的 12 題就浮出來了——選項 A 修對了，才比得出題幹尾巴
 * 就是選項 A。
 *
 * 判準很窄：題幹在最後一個「？：。」之後還有 20 字以上，而且那段的開頭
 * 就是選項 A 的開頭（用 skeleton 比，至少 10 個字相同）。只截題幹，不動選項與答案。
 *
 *   node scripts/repair-stem-option-leak.js [--apply]
 */
const fs = require('fs');
const path = require('path');
const { skeleton } = require('./lib/moex-normalize');
const nzs = (t) => String(t == null ? '' : t).replace(/\s+/g, '').toLowerCase();
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');

// 選項標記 ⒶⒷⒸⒹ。漏進題幹時使用者看到的是豆腐字，而且會讓下面的前綴比對失敗
// （common_constitution 115 #24 的題幹尾巴開頭就是 U+E18C，skeleton 不會移除它）。
// 只清這四個已知的標記，其他 PUA 可能是造字（ast/gsat 的數學符號），不要動。
// 兩個版本：帶 g 的用來取代，不帶 g 的用來判斷。
// 帶 g 的 regex 用 .test() 會記住 lastIndex，連續呼叫會每隔一次回傳 false。
const OPT_MARK = /[-]/g;
const HAS_MARK = /[-]/;

/** 題幹尾巴是不是選項 A 的內容；是的話回傳截斷後的題幹 */
function trimLeak(q) {
  const stem = String(q.question || '').replace(OPT_MARK, '');
  const optA = String((q.options || {}).A || '');
  if (!stem || !optA) return null;
  const skA = skeleton(optA);
  if (skA.length < 10) return null;
  // 只在「？：」截，不要在「。」截——題幹中間本來就有句號，
  // 在那裡切會把真正的問句整句砍掉（counseling-psychology #39 實測：
  // 「…同學周末都會喝酒。社會大眾反對未成年飲酒與…分屬下列何者？」被截成第一句）。
  for (let i = stem.length - 1; i >= 10; i--) {
    if (!/[？?：:]/.test(stem[i])) continue;
    const tail = stem.slice(i + 1).trim();
    if (tail.length < 20) continue;
    /*
     * 原本只要求「尾巴的前 10 個字等於選項 A 的前 10 個字」，太鬆。
     * pharma1 105020 卷二 #36 實測被誤殺：題幹尾巴是
     *   「Voriconazole（pKa 1.8, 5.0, and 11.5）、Naphthalene、Aspirin（pKa 3.5）」
     * 而選項 A 是「Voriconazole<Naphthalene<Aspirin」——前 12 個字一樣，
     * 第 13 個字就分道揚鑣。那一段是**答題必需的 pKa 數據**（原卷印在選項上方），
     * 砍掉就答不出來了。改成要求兩者**互為前綴**：
     * 漏整個選項 A（尾巴以 A 開頭）或漏一半（尾巴是 A 的前綴）都收，
     * 「開頭一樣、後面各走各的」不收。
     */
    const skT = skeleton(tail);
    if (!(skT.startsWith(skA) || skA.startsWith(skT))) continue;
    // 被截掉的那段若自己含問號，它就不是選項而是題幹的一部分——
    // 有些題幹先列舉項目再發問（radiology #62「ICRU 50號報告定義：A、B、C與D。上述何者體積最大？」），
    // 列舉的開頭剛好等於選項 A，照截會把真正的問句砍掉。
    if (/[？?]/.test(tail)) continue;
    const cut = stem.slice(0, i + 1).trim();
    // 截完必須還是個問句，否則代表切點選錯了
    return /[？?：:]$/.test(cut) ? cut : null;
  }
  return null;
}

/**
 * 第二型：**四個選項整組被串到題幹尾巴**（沒有標記、沒有分隔）。
 *
 *   題幹 "The _____ projector is very convenient because it can be used in
 *         different rooms. passive prompt partial portable"
 *   選項 A=passive B=prompt C=partial D=portable
 *
 * trimLeak 抓不到：它比對的是「題幹尾巴以選項 A 開頭」，而且要求切點是「？：」，
 * 英文句子收在句點上，整批漏掉。
 *
 * ⚠️ 判準要加「截完必須收在句尾標點」這一條，否則會誤殺一整類**長得很像、
 *    但壞在選項那邊**的題：中醫／護理那些「下列敘述共幾項正確？①…②…③…④…」，
 *    題庫的四個選項是題幹項目列被切碎的片段（真正的選項是 1/2/3/4），
 *    四個片段接起來剛好也是題幹尾端的一段。照截的話會把題幹的項目列砍掉，
 *    而真正該修的是選項。實測 5 題（nursing 108110、tcm1 ×3、tcm2 ×1）
 *    全部靠這一條擋下來——它們截完會停在「②檢體」這種半截詞上。
 */
function trimAllOptions(q) {
  const stem = String(q.question || '').replace(OPT_MARK, '');
  const o = q.options || {};
  const keys = Object.keys(o).sort();
  if (keys.length < 4) return null;
  const vals = keys.map((k) => nzs(o[k]));
  if (vals.some((v) => v.length < 2)) return null;
  const sn = nzs(stem);
  const ia = sn.lastIndexOf(vals[0]);
  if (ia < 10) return null;
  let pos = ia + vals[0].length;
  for (let i = 1; i < vals.length; i++) {
    if (!sn.startsWith(vals[i], pos)) return null;   // 中間夾了別的字就不是這一型
    pos += vals[i].length;
  }
  if (pos !== sn.length) return null;                 // 必須剛好收在題幹結尾
  // no-space 偏移量換算回原字串
  const map = [];
  for (let i = 0; i < stem.length; i++) if (!/\s/.test(stem[i])) map.push(i);
  const cut = stem.slice(0, map[ia]).replace(/\s+$/, '');
  if (cut.length < 12) return null;
  if (!/[.?!。？！：:]$/.test(cut)) return null;      // ← 擋掉「選項是題幹碎片」那一型
  return cut;
}

const plan = [];
const files = [
  ...fs.readdirSync(BK).filter(n => /^questions(-[a-z0-9-]*)?\.json$/.test(n)).map(n => path.join(BK, n)),
  ...fs.readdirSync(path.join(BK, 'shared-banks')).filter(n => /\.json$/.test(n)).map(n => path.join(BK, 'shared-banks', n)),
];
const banks = {};
for (const p of files) {
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : raw.questions;
  if (!arr) continue;
  banks[p] = { raw, dirty: false };
  for (const q of arr) {
    // 沒有漏選項、但題幹殘留選項標記的，也順手清掉（使用者看到的是豆腐字）
    if (HAS_MARK.test(String(q.question || ''))) {
      const cleaned = String(q.question).replace(OPT_MARK, '').replace(/\s{2,}/g, ' ').trim();
      if (cleaned.length >= 12 && APPLY) { q.question = cleaned; banks[p].dirty = true; }
    }
    const cutA = trimLeak(q);
    const cut = cutA || trimAllOptions(q);
    const rule = cutA ? '題幹黏著選項A' : '四個選項整組串在題幹尾巴';
    if (!cut || cut.length < 12) continue;
    plan.push({ rule, file: path.basename(p), id: q.id, n: q.number, exam: path.basename(p).replace(/^questions-?/, '').replace(/\.json$/, '') || 'doctor1', code: q.exam_code, subject: q.subject, fullBefore: String(q.question), fullAfter: cut,
      before: String(q.question).replace(/\s+/g, ' ').slice(0, 70),
      after: cut.replace(/\s+/g, ' ').slice(0, 70) });
    if (APPLY) { q.question = cut; banks[p].dirty = true; }
  }
}

console.log(`題幹黏著選項 A 的：${plan.length} 題`);
const by = {}; plan.forEach(r => (by[r.file] = (by[r.file] || 0) + 1));
Object.entries(by).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${k} ${v}`));
fs.writeFileSync(path.join(BK, '_tmp', 'stem-leak-plan.json'), JSON.stringify(plan, null, 1), 'utf8');
plan.slice(0, 8).forEach(r => console.log(`  ✓ ${r.file} #${r.n}\n      前: ${r.before}\n      後: ${r.after}`));
if (APPLY) {
  let n = 0;
  for (const p of Object.keys(banks)) if (banks[p].dirty) { atomicWriteJson(p, banks[p].raw); n++; }
  console.log(`\n已寫回 ${n} 個檔`);
} else console.log('\n(試跑；加 --apply 才寫入)');
