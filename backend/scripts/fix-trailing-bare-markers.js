#!/usr/bin/env node
/**
 * 題幹尾端掛著一串「裸圈號」（①②③④，後面完全沒有文字）的題。
 *
 * 這不是題幹的一部分，是解析殘渣，而且有兩種來源：
 *
 *  1. 圖上的標籤列。插圖本身是四張小圖，考選部把 ①②③④ 印在圖的下方
 *     （tcm2 099010 卷三 #24：題幹收在 y=331「…其手法復位的順序為何？」，
 *     四個標記全在 y=466 的同一列，x=87/192/298/415，正好是四張圖的正下方）。
 *     解析器把那一列當成題幹換行接了上去，於是題庫多出一截「① ② ④ ③」——
 *     連次序都是錯的，因為 ④ 與 ③ 的 y 差了 2px，排序時被對調。
 *     這些標記已經印在圖檔裡，留在題幹只是重複的雜訊。
 *
 *  2. 選項格被拆成兩個 text run，後半段漏回題幹。
 *     （railway 108070 公民與英文 #21：選項 D 在原卷是 y=693 x=450「①」
 *      ＋ y=692 x=461「②③」兩個 run。前半進了選項、後半因為 y 少 1px
 *      被排到題幹尾巴。選項 D 自己是完整的「①②③」，所以尾巴那段是純重複。）
 *
 * 兩種的處置一樣：把尾端那串裸標記整段刪掉，題幹其餘一字不動
 * （含圖題題幹要 100% 等同考選部，見 feedback_image_questions_verbatim）。
 *
 * ⚠️ 不能只憑「尾端有裸標記」就刪 —— 題幹真的缺了項目文字的時候
 *    （tcm2 099010 卷三 #24 一開始就被誤判成這種）長相一模一樣，刪掉等於
 *    把損壞藏起來。所以要有第二個訊號證明那些標記在別處還找得到：
 *      · 這題有圖（標記是圖上的標籤），或
 *      · 題幹前面已經出現過同一批標記而且後面帶著文字（＝選項碎片重複）。
 *    兩個都不成立就跳過，留給人看。
 *
 * 冪等：刪過之後尾端不再有裸標記，重跑一定是 0 題。
 *
 * 用法：
 *   node scripts/fix-trailing-bare-markers.js            # dry-run
 *   node scripts/fix-trailing-bare-markers.js --apply
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');

/*
 * 標籤字集。考選部與大考中心印圖標籤至少用過四種寫法：
 *   ①②③④      中醫、醫檢、職治各卷都有
 *   甲乙丙丁      tcm2 耳穴／tcm2 頭皮針／pharma1 藥材／public-health 散布圖
 *   圖① 圖②    medlab 血液抹片／doctor2 影像（原卷其實印的是「圖㎏」）
 *   （甲）（乙）  學測社會的投影地圖
 * 軸標籤（X、Y）也會跟著跑進來，public-health 110180 #32 的尾巴
 * 就是「Y Y Y X X X甲乙丙」。
 */
const MARK_CHARS = '①-⑳甲乙丙丁戊己庚辛壬癸';
/** 一個 token：圖① 、（甲）、甲、①，或跟在標記旁邊的單個軸標籤 X／Y。 */
const TOKEN = `(?:【\\s*圖\\s*\\d{1,3}\\s*】|圖\\s*[${MARK_CHARS}]|[（(]\\s*[${MARK_CHARS}]\\s*[）)]|[${MARK_CHARS}]|[XY])`;
const TAIL = new RegExp(`((?:${TOKEN}\\s*[、，,]?\\s*){2,})$`);
const MARKS = (s) => String(s).match(new RegExp(`[${MARK_CHARS}]`, 'g')) || [];
/** 選項每一格都只是標籤（含「甲丙」這種組合與「甲>乙>丙」這種比較）。 */
const OPTS_ARE_MARKS = (q) => {
  const v = Object.values(q.options || {}).map((x) => String(x == null ? '' : x).replace(/\s/g, ''));
  if (v.length < 2) return false;
  return v.every((x) => x.length > 0 && x.length <= 5 && new RegExp(`^[${MARK_CHARS}><＞＜=]+$`).test(x));
};
/** 題幹前段是否用「圖①」、「如圖②」這種形式引用過這批標記。 */
const FIG_REF = (head) => {
  const out = new Set();
  const re = new RegExp(`圖\\s*([${MARK_CHARS}])`, 'g');
  let m; while ((m = re.exec(head))) out.add(m[1]);
  return out;
};

/**
 * 題幹前段（扣掉尾巴那串）裡「後面帶著文字」的標記。
 * 「①親赴知名餅店…」算，單獨一個「①」不算。
 */
function labelledMarks(head) {
  const out = new Set();
  const re = /([①-⑳])\s*([^\s①-⑳]{2,})/g;
  let m;
  while ((m = re.exec(head))) out.add(m[1]);
  return out;
}

const files = fs.readdirSync(DIR)
  .filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f))
  .sort();

let fixed = 0; let skipped = 0;
const reasons = {};
const rej = (why) => { reasons[why] = (reasons[why] || 0) + 1; skipped++; };

for (const f of files) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
  const arr = Array.isArray(raw) ? raw : raw.questions;
  if (!Array.isArray(arr)) continue;
  let dirty = 0;

  for (const q of arr) {
    const whole = String(q.question == null ? '' : q.question).trim();
    /*
     * 「承上題」的題幹把母題整段拷貝在前面（見 project_followup_questions），
     * 所以母題的殘渣也跟著複製了一份。只對**第一段**套尾端規則，
     * 後面的「承上題，…」一字不動，這樣 doctor2 099130 的 #35/#36/#37
     * 三題能一起清乾淨。
     */
    const segs = whole.split('\n\n');
    const stem = segs[0].trim();
    const rest = segs.slice(1);
    const m = stem.match(TAIL);
    if (!m) continue;
    const tag = `${f.replace(/^questions-?|\.json$/g, '') || 'doctor1'} ${q.exam_code} ${q.subject} #${q.number}`;

    const head = stem.slice(0, m.index).trim();
    const tail = MARKS(m[1]);

    // 刪完之後題幹要還是一題題目，不是只剩半句。門檻跟 rebuildOne 一致（8 字）——
    // 「圖示的有核細胞各為何？」只有 11 字但完全正常，門檻訂太高會把它誤殺。
    if (head.length < 8) { rej("刪掉之後題幹太短"); console.log(`SKIP ${tag} 刪掉之後只剩 ${head.length} 字`); continue; }
    if (new RegExp(`[${MARK_CHARS}]\\s*$`).test(head)) { rej('前面還黏著標記'); console.log(`SKIP ${tag} 前段仍以標記結尾`); continue; }

    /*
     * 第二個訊號。尾端有裸標記本身不足以判定——「題幹真的缺了項目文字」
     * 長得一模一樣，刪掉等於把損壞藏起來。三條其一才動：
     *   (a) 有圖 且 選項每一格本身就是標籤（甲／乙／丙／丁、甲丙、甲>乙>丙）
     *   (b) 有圖 且 題幹前段用「圖①」「如圖②」引用過這批標記
     *   (c) 題幹前段已經有同一批標記且後面帶著文字（選項碎片重複）
     *
     * (a)(b) 都要求有圖，是為了擋下學測的「選項表格表頭」：
     * ast 113 化學 #6、gsat 101/102/111/112 的尾巴也是「甲 乙 丙」，
     * 但那是選項表格的表頭，跟圖無關，且選項是「花岡岩 玄武岩 砂岩」
     * 這種詞語——兩條都不成立，正好排掉。post-outdoor post-114 沒有圖
     * （題幹說「甲~丁的氣候圖」卻一張都沒有），也被擋下，殘渣留著當線索。
     */
    const hasImg = Array.isArray(q.images) && q.images.length > 0;
    const labelled = labelledMarks(head);
    const figRef = FIG_REF(head);
    const dup = tail.length > 0 && tail.every((c) => labelled.has(c));
    const byOpts = hasImg && OPTS_ARE_MARKS(q);
    const byFigRef = hasImg && tail.length > 0 && tail.some((c) => figRef.has(c));
    if (!byOpts && !byFigRef && !dup) {
      rej('沒有圖、選項不是標籤、題幹前面也找不到這些標記');
      console.log(`SKIP ${tag} 尾端 ${tail.join('')} 可能是真的缺項目文字，不動`);
      continue;
    }

    /*
     * 最後一道防呆：圖標籤列一定排在題目問完之後，所以刪完之後
     * 題幹應該收在句末標點。收不到就表示還有別的東西沒清乾淨：
     * tcm2 099010 卷四 #70 刪完是「…小腸之募穴？ 中脪Zhongwan－ˇ甲氣海Qìhaiˇ」，
     * 前面那串也是圖上的穴名標注，要整段拿掉才對。半套比不動更難發現。
     */
    if (!/[？?。！!：:]$/.test(head)) {
      rej('刪完之後題幹收不到句末標點');
      console.log(`SKIP ${tag} 刪掉尾巴後收在「${head.slice(-16)}」，前面還有殘渣`);
      continue;
    }

    const why = byOpts ? '圖上的標籤（選項就是標籤）' : byFigRef ? '圖上的標籤（題幹引用過圖）' : '選項碎片重複';
    console.log(`FIX  ${tag}  ${why}  去掉「${m[1].trim()}」`);
    console.log(`     before: …${stem.slice(-46)}`);
    console.log(`     after : …${head.slice(-46)}`);
    if (APPLY) { q.question = [head, ...rest].join('\n\n'); dirty++; }
    fixed++;
  }

  if (APPLY && dirty) {
    atomicWriteJson(path.join(DIR, f), raw);
    console.log(`→ ${f} 寫回 ${dirty} 題`);
  }
}

console.log(`\n可修 ${fixed} 題${APPLY ? '（已寫入）' : '（dry-run，加 --apply 才會寫）'}`);
if (skipped) {
  console.log(`不動 ${skipped} 題：`);
  for (const [k, v] of Object.entries(reasons)) console.log(`  ${v} 題 — ${k}`);
}
