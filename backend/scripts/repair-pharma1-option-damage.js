#!/usr/bin/env node
/**
 * 藥師一階（pharma1）兩題選項損壞的修復帳本。
 *
 * 兩題都是在補寫 AI 解說時，用「選項重複／碎片格」稽核掃出來的，
 * 逐題回去對考選部原卷（_tmp/pdf-cache）確認後才寫進這份清單。
 *
 *  1) 115023819  藥物分析 100140 卷二 #10（Soxhlet 抽提器）
 *     原卷：題幹一行、四個選項各一行，圖上的標籤 A~E 散落在選項之間。
 *     題庫：前兩個選項被黏進題幹，剩下的選項整組往前位移，圖標籤「C」
 *           被當成一整格，最後一格重複。屬 project_option_shift 的
 *           「題幹黏選項 + 位移」複合型。
 *     答案不動：100140 清冊「藥物分析與生藥學」01-10 = BDCDADCBCA → #10 = A，
 *           修好後 A 正好是「A 是發生抽提作用之處」（圖中 A 是底部燒瓶，
 *           抽提作用發生在裝 thimble 的 B 室，所以這格是錯的敘述）。
 *
 *  2) 115021283  生藥學 100030 卷二 #51（何首烏成分）
 *     原卷四個選項全是**用線段畫出來的化學結構式**，文字層只抽得到
 *     OH / HO 這些原子標籤。題庫把這些殘字當成選項文字收了進去，
 *     還不知從哪冒出一個「Resveratrol (白藜蘆醇)」（原卷上沒有這行字）。
 *     屬 project_empty_option_cells 的「選項是圖」型。
 *     這裡只把它標成 incomplete='image_options' 並把四格歸位成 (圖)，
 *     真正的切圖交給既有的 scripts/crop-option-images-vector.js。
 *     答案不動：100030 清冊同科 51-60 = DADADACDCC → #51 = D。
 *
 * 帳本式腳本，重跑不具破壞性：每一題都先比對 expect（修之前的值）與
 * expectAnswer，對不上就跳過不動（見 feedback_fix_ledger_rerun）。
 *
 *   node scripts/repair-pharma1-option-damage.js            # 試跑
 *   node scripts/repair-pharma1-option-damage.js --apply
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const APPLY = process.argv.includes('--apply');
const FILE = path.join(__dirname, '..', 'questions-pharma1.json');

const LEDGER = [
  {
    id: '115023819',
    expectAnswer: 'A',
    expectStem: '有關右圖所示之玻璃儀器各部位的敘述，何者錯誤？A 是發生抽提作用之處B 是放置抽提套管（thimble）之處',
    fixStem: '有關右圖所示之玻璃儀器各部位的敘述，何者錯誤？',
    expect: {
      A: 'D 是溶劑上升的通路',
      B: 'C',
      C: 'E 是溶劑回流於A 的通路B',
      D: 'E是溶劑回流於A的通路',
    },
    fix: {
      A: 'A 是發生抽提作用之處',
      B: 'B 是放置抽提套管（thimble）之處',
      C: 'D 是溶劑上升的通路',
      D: 'E 是溶劑回流於A 的通路',
    },
  },
  {
    id: '115021283',
    expectAnswer: 'D',
    expect: {
      A: 'Resveratrol (白藜蘆醇)',
      B: 'OH',
      C: '...',
      D: 'OHOHHOOHOH',
    },
    fix: { A: '(圖)', B: '(圖)', C: '(圖)', D: '(圖)' },
    markIncomplete: 'image_options',   // 交給 crop-option-images-vector.js 切圖
  },
  {
    // 115020928  藥理學 108100 卷一 #14（長期使用 glucocorticoids 的副作用）
    // 原卷 y73 那一列的最後一格是「④血鈉過」，「低」被排到下一列的最左邊
    //（x44），而「⑤血糖過低」在它右邊（x66）。爬蟲照 run 的先後順序接，
    // 把兩個「低」都接到尾巴去，變成「④血鈉過⑤血糖過低低」。
    // ④⑤ 都是誘答（glucocorticoids 造成的是血鈉過**高**、血糖過**高**），
    // 答案 A=①②③ 不受影響。
    id: '115020928',
    expectAnswer: 'A',
    expectStem: '長時間使用glucocorticoids製劑可能導致下列那些副作用？①胃潰瘍②肌肉病變③骨質疏鬆④血鈉過⑤血糖過低低',
    fixStem: '長時間使用glucocorticoids製劑可能導致下列那些副作用？①胃潰瘍 ②肌肉病變 ③骨質疏鬆 ④血鈉過低 ⑤血糖過低',
    expect: {},
    fix: {},
  },
  {
    // 115021114  藥物化學 109100 卷一 #41
    // 原卷：「41.下列何者屬於cyclin-dependent kinase（CDK）抑制劑，可用於治療
    //        HR+/HER2+轉移性乳癌？」，四個選項是畫出來的化學結構式。
    // 題庫把兩個「+」甩到題幹最前面，選項則留著「A.」這種佔位字串
    //（見 project_placeholder_options）。
    // ⚠️ 原卷印的就是「HR+/HER2+」（CDK4/6 抑制劑的適應症其實是 HR+/HER2−），
    //    考選部自己印錯的照原樣留，不要替它改。
    id: '115021114',
    expectAnswer: 'C',
    expectStem: '++ 下列何者屬於cyclin-dependent kinase （CDK）抑制劑，可用於治療HR/HER2轉移性乳癌？',
    fixStem: '下列何者屬於cyclin-dependent kinase（CDK）抑制劑，可用於治療HR+/HER2+轉移性乳癌？',
    expect: { A: 'A.', B: 'B.', C: 'C.', D: 'D.' },
    fix: { A: '(圖)', B: '(圖)', C: '(圖)', D: '(圖)' },
    markIncomplete: 'image_options',
  },
  {
    // 115021475  藥物分析 101030 卷二 #5
    // 原卷選項排成左右兩欄：左 A「使滴定終點易於觀察」、右 B「使氯化碘還原為碘」、
    // 左 C「使氯化碘形成ICl2⁻錯離子」（上標的「-錯離子」自成一個 run）、
    // 右 D「促進氯化碘的生成」。題庫把那個上標 run 當成一整格，整組往後擠掉一格。
    // 答案 A 不動。
    id: '115021475',
    expectAnswer: 'A',
    expect: {
      A: '使滴定終點易於觀察',
      B: '使氯化碘還原為碘',
      C: '使氯化碘形成ICl2',
      D: '-錯離子',
    },
    fix: {
      A: '使滴定終點易於觀察',
      B: '使氯化碘還原為碘',
      C: '使氯化碘形成ICl2⁻錯離子',
      D: '促進氯化碘的生成',
    },
  },
  {
    // 113020_68  藥物化學 113020 卷一 #68
    // 原卷只有一行：「68.下列何者為hydrocortisone 之結構骨架？」。
    // 這一卷每列被切成 2～3 段互相重疊一字的 run，爬蟲只收第一段，
    // 於是 #64~#67 各自掉了後半段，而那些**無主的後半段**全被倒進 #68。
    // #64~#67 已由 repair-stem-first-run-only.js 修回去，#68 要整段重寫
    //（它的題幹本來就只有第一段，沒有可對齊的片段，通用修法進不來）。
    // 答案 D=pregnane（hydrocortisone 是 C21 的 pregnane 骨架）不動。
    id: '113020_68',
    expectAnswer: 'D',
    expectStem: '下列何者為hydrocortisone 之結構 nine 之比較,何者錯誤? 高 便排泄 se 的血基質(heme)產生交互作用? 構差異,主要在於前者比後者: 中,何者位置導入α-methyl 會增加抗炎活性 骨架? 性?',
    fixStem: '下列何者為hydrocortisone 之結構骨架？',
    expect: {},
    fix: {},
  },
  {
    // 112020_2_53  生物藥劑學 112020 卷三 #53
    // 原卷選項是「A.①④ B.②③ C.②④ D.①③」，題庫存成純數字 14/23/24/13。
    // fix-digit-option-markers.js 進不來：那一卷每列被切成互相重疊的多段 run，
    // 它底下的 parseColumnAware 解不出選項，回報「原卷那幾格也沒有圈號」。
    // 題幹（已由 repair-stem-first-run-only 修回）用的是①②③④，選項要跟著對齊。
    id: '112020_2_53',
    expectAnswer: 'A',
    expect: { A: '14', B: '23', C: '24', D: '13' },
    fix: { A: '①④', B: '②③', C: '②④', D: '①③' },
  },
];

const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const arr = Array.isArray(raw) ? raw : raw.questions;

let applied = 0, skipped = 0;
for (const e of LEDGER) {
  const q = arr.find(x => String(x.id) === e.id);
  if (!q) { console.log(`✖ ${e.id}: 題庫找不到`); skipped++; continue; }
  if (q.answer !== e.expectAnswer) {
    console.log(`✖ ${e.id}: 答案是 "${q.answer}"，帳本預期 "${e.expectAnswer}" — 跳過`); skipped++; continue;
  }
  if (e.expectStem != null && q.question !== e.expectStem) {
    console.log(`✖ ${e.id}: 題幹跟帳本預期不同（可能已修過）— 跳過`); skipped++; continue;
  }
  const bad = Object.entries(e.expect).filter(([k, v]) => (q.options || {})[k] !== v);
  if (bad.length) {
    console.log(`✖ ${e.id}: 選項 ${bad.map(b => b[0]).join('')} 跟帳本預期不同（可能已修過）— 跳過`);
    bad.forEach(([k, v]) => console.log(`     ${k} 現值 ${JSON.stringify((q.options || {})[k])} ≠ 預期 ${JSON.stringify(v)}`));
    skipped++; continue;
  }
  if (APPLY) {
    if (e.fixStem != null) q.question = e.fixStem;
    if (Object.keys(e.fix).length) Object.assign(q.options, e.fix);
    if (e.markIncomplete) q.incomplete = e.markIncomplete;
  }
  console.log(`✓ ${e.id} #${q.number} ${q.subject_name} ${q.roc_year}年`);
  if (e.fixStem != null) console.log(`    題幹 → ${e.fixStem}`);
  for (const k of Object.keys(e.fix)) console.log(`    ${k}: ${JSON.stringify(e.expect[k])} → ${JSON.stringify(e.fix[k])}`);
  if (e.markIncomplete) console.log(`    incomplete → ${e.markIncomplete}（待 crop-option-images-vector.js 切圖）`);
  applied++;
}

console.log(`\n${APPLY ? '已套用' : '可套用'} ${applied} 題｜跳過 ${skipped} 題`);
if (!APPLY) console.log('（試跑；加 --apply 才寫入）');
else if (applied) { atomicWriteJson(FILE, raw); console.log('✓ 已寫入 questions-pharma1.json'); }
