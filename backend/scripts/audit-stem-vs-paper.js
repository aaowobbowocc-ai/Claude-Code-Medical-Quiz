#!/usr/bin/env node
/**
 * 題幹被截斷：題庫的題幹是原卷題幹的**嚴格前綴**，後面少了一截。
 *
 * 既有的 audit-options-vs-paper 只比選項，repair-line-merge-truncation 只認
 * 「A./B./C./D.」行首那種醫事類版型。PUA 標記的公職卷整批沒人看過。
 * 實測 customs 109050「…appear to suffer a double ___」原卷後面還有
 * 「of age and cognitive disability」；114040「developing and ___」後面還有
 * 「knowledge about financial decision making」——使用者看到的是半句話。
 *
 * 判準刻意只收「嚴格前綴」：題庫有的字原卷一定也有、順序一樣，只是少了尾巴。
 * 「中間有字不同」那類交給 audit-options-vs-paper 與 rebuild，兩邊不要打架。
 *
 * 跳過【題組情境】——那是 inline-followup-context 合併過的題幹，比不了。
 *
 *   node scripts/audit-stem-vs-paper.js [--exam=customs] [--json=out.json]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
const { readPaperOptions, nz } = require('./lib/moex-paper-options');

const BK = path.join(__dirname, '..');
const ONLY = (process.argv.find((a) => a.startsWith('--exam=')) || '').slice(7);
const JSONOUT = (process.argv.find((a) => a.startsWith('--json=')) || '').slice(7);
const APPLY = process.argv.includes('--apply');
/* 被閘擋下的也寫出來。閘是為了「能不能自動套用」而設，不代表那些題沒問題 ——
   閘一擋下的 410 筆裡就混著「組合題的項目列整列不見」這種真的壞題。 */
const JSONALL = (process.argv.find((a) => a.startsWith('--json-all=')) || '').slice(11);
const allRows = [];
/* 尾巴超過這個長度的要逐題看過再寫（克漏字整段文章會中，見 112050 英文 #16 少 379 字）。 */
const LONG_TAIL = Number((process.argv.find((a) => a.startsWith('--max-tail=')) || '--max-tail=120').split('=')[1]);
const { atomicWriteJson } = require('./lib/atomic-write');
/** 題庫剛補回的填空底線原卷文字層沒有，比對前要扣掉（見 project_collapsed_blanks）。 */
const U = (t) => nz(t).replace(/_+/g, '');
const MIN_TAIL = 8;

/*
 * 六道閘。沒有這些閘，557 筆裡有一半是假陽性 —— 原卷的「題幹」在 parser 眼中
 * 常常吃到選項、吃到下一題、或把插圖的座標標籤列算進去。
 *   1 題庫題幹必須「被切在句中」（已經收在？。」）的，多出來的幾乎都是選項）
 *   2 尾巴不能含任何一個選項的文字
 *   3 尾巴中間不能有問號（問號在最尾端才是這一題自己的）
 *   4 題幹已有圈號時，尾巴的圈號要接續；重新從 ① 開始＝那是選項清單
 *     （speech-therapist 103100 #9 尾巴是「①③⑤②③⑤②④⑥①④⑤」）
 *   5 題幹已經列完 3 個以上圈號項目、尾巴卻一個圈號都沒有＝吃到下一題
 *   6 尾巴沒有中日文字、沒有空白卻夾著數字＝插圖的座標／標籤列
 *     （pt 100030 #16 的「CurrentamplitudeCarrierfrequency10msec…」）
 */

/*
 * ⚠️ lib 的 nz() 會做 NFKC —— **① 會被壓成 1、全形逗號會被換掉**
 *（同一個坑記在 project_orphan_combo_stems）。所以凡是要判斷圈號的地方
 * 都不能用正規化過的 tail，必須回到原卷的原始字串切。
 * 這裡把「正規化後的長度」換算回原字串的位置：逐字累加各自正規化後的長度。
 */
function rawTailOf(paper, normLen) {
  const raw = String(paper);
  let acc = 0;
  for (let i = 0; i < raw.length; i++) {
    acc += U(raw[i]).length;
    if (acc >= normLen) return raw.slice(i + 1);
  }
  return '';
}

const CIRC = /[\u2460-\u2473]/g;
const ordC = (c) => c.codePointAt(0) - 0x245f;
/* 閘擋不住、人看出來的個案。寫死清單，加註為什麼。 */
const DENY = new Set([
  // ⑥⑦ 本來就是題幹的項目（2026-12-19 已對原卷補回），但後半的
  // 「B ④ ⑥ ① ② M A ③ ⑦ ⑤ m a」是那張腦區圖上的標籤，不能跟著寫進來。
  'speech-therapist|104100|56',
  // 尾巴「下髎中膂俞白環俞」是穴位插圖的標籤列。題庫原本還黏著
  // 「厥陰俞上髎次髎中髎」，已由 strip-figure-text-from-stem.js 截掉。
  'tcm2|102110|17',
]);

/** 尾巴是不是「一整列從 ① 開始的項目」。圈號判斷一律用原始字串（nz 會 NFKC 掉）。 */
function isWholeItemList(bank, tail, options, rawTail) {
  const n = (t) => String(t || '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
  if (/[\u2460-\u2473]/.test(String(bank))) return false;
  if (!/^\s*[\u2460-\u2473]/.test(String(rawTail))) return false;
  const tc = [...String(rawTail).matchAll(/[\u2460-\u2473]/g)].map((m) => m[0].codePointAt(0) - 0x245f);
  if (tc.length < 2 || tc[0] !== 1) return false;
  /*
   * 含圖題的**座標軸標籤**長得跟項目列一模一樣 ——
   * medlab 102030 #29「下圖中何者是異常疾病之判讀曲線？」原卷文字層是
   * 「① 10 8 流 6 4 量 ② 2 L/Sec 0 2 ③ 4 6 ④ 8 6 5 4 3 2 1 0容 積（L）」，
   * 圈號是圖上的曲線編號，中間夾的全是刻度數字。拿掉圈號後數字佔比過半就不是項目列。
   */
  const body = String(rawTail).replace(/[\u2460-\u2473]/g, '').replace(/\s+/g, '');
  if (body.length && (body.match(/[0-9]/g) || []).length / body.length > 0.3) return false;
  for (let i = 1; i < tc.length; i++) if (tc[i] !== tc[i - 1] + 1) return false;
  for (const v of Object.values(options || {})) { const t = n(v); if (t.length >= 5 && tail.includes(t)) return false; }
  return true;
}

function gateReason(bank, tail, options, rawTail) {
  const n = (t) => String(t || '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
  /*
   * 閘一的例外：**組合題的項目列整列不見**。
   * 「進行聽能訓練課程時，…下列何者由易至難的目標設定最有利？」題幹收在問號就結束，
   * 而原卷後面還有「①/m/，/h/ ②/m/，/l/ ③/h/，/p/ ④/h/，/th/」。
   * 四個選項是「①→②→③→④」這種組合，題幹卻一個項目都沒有 —— 完全無法作答。
   * 條件抓很緊：題庫題幹裡一個圈號都沒有、尾巴**從 ① 開始**且逐一遞增、
   * 尾巴不含選項文字。符合就不受閘一限制。
   */
  /*
   * 確認是「一整列從 ① 開始、逐一遞增、不含選項文字」的項目列就直接放行 ——
   * 它已經是形狀最明確的一種，後面每一道閘都會誤殺它：
   * 閘一（題幹收在問號）本來就是它的特徵；閘六更要命 —— 正規化過的 tail 裡
   * 「①/m/，/h/」已經被 NFKC 壓成「1m,h」，沒有中日文字又夾數字，正好命中。
   */
  if (isWholeItemList(bank, tail, options, rawTail)) return null;
  if (/[？?。.！!：:；;」』）)\]】]$/.test(String(bank).trim())) return '題庫題幹本身已收尾';
  for (const v of Object.values(options || {})) { const t = n(v); if (t.length >= 5 && tail.includes(t)) return '尾巴含選項文字'; }
  const qm = [...tail.matchAll(/[？?]/g)].map((m) => m.index);
  if (qm.some((i) => i < tail.length - 3)) return '尾巴中間有問號(疑似下一題)';
  const bc = [...String(bank).matchAll(CIRC)].map((m) => ordC(m[0]));
  const tc2 = [...String(rawTail).matchAll(CIRC)].map((m) => ordC(m[0]));
  if (bc.length && tc2.length && tc2[0] <= bc[bc.length - 1]) return '尾巴圈號重新從頭(是選項清單)';
  if (bc.length >= 3 && tc2.length === 0) return '題幹已列完項目、尾巴是別題';
  if (!/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(String(rawTail)) && /[0-9]/.test(tail) && tail.length > 8) return '尾巴像插圖標籤列';
  return null;
}


(async () => {
  const mupdf = await import('mupdf');
  const groups = new Map();
  for (const f of fs.readdirSync(BK).filter((x) => /^questions.*\.json$/.test(x))) {
    const exam = f.replace(/^questions-?/, '').replace(/\.json$/, '') || 'doctor1';
    if (ONLY && exam !== ONLY) continue;
    const d = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    for (const q of (Array.isArray(d) ? d : d.questions)) {
      const k = exam + '|' + String(q.exam_code || '') + '|' + String(q.subject || '');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(q);
    }
  }
  const rows = [];
  const tally = {};
  let gi = 0;
  for (const [k, items] of groups) {
    gi++;
    const [exam, code, subject] = k.split('|');
    if (gi % 50 === 0) console.log('  … ' + gi + '/' + groups.size + '  目前 ' + rows.length + ' 筆');
    let stems;
    try {
      const p = await resolvePaper({ exam, code, subject, year: String(code).slice(0, 3), items });
      if (!p) { tally['對不到官方卷'] = (tally['對不到官方卷'] || 0) + 1; continue; }
      const r = readPaperOptions(mupdf, await fetchSheet('Q', code, p.c, p.s));
      if (!r.ok) { tally['原卷認不得標記'] = (tally['原卷認不得標記'] || 0) + 1; continue; }
      stems = r.stems;
    } catch (e) { tally['原卷讀取失敗'] = (tally['原卷讀取失敗'] || 0) + 1; continue; }
    for (const q of items) {
      const bank = String(q.question || '');
      if (!bank || /^【題組情境】/.test(bank)) continue;
      const paper = stems[q.number];
      if (!paper) continue;
      const a = U(bank), b = U(paper);
      if (a.length < 10 || b.length <= a.length) continue;
      if (!b.startsWith(a)) continue;
      const tail = b.slice(a.length);
      if (tail.length < MIN_TAIL) continue;
      const why = DENY.has(exam + '|' + code + '|' + q.number) ? '人工排除' : gateReason(bank, tail, q.options, rawTailOf(paper, a.length));
      if (why) {
        tally[why] = (tally[why] || 0) + 1;
        if (JSONALL) allRows.push({ exam, code, subject, id: q.id, n: q.number, answer: q.answer, bank, paper: String(paper), tailLen: tail.length, gate: why, options: q.options });
        continue;
      }
      rows.push({ exam, code, subject, id: q.id, n: q.number, answer: q.answer,
        bank, paper: String(paper), tailLen: tail.length, long: tail.length > LONG_TAIL && !isWholeItemList(bank, tail, q.options, rawTailOf(paper, a.length)) });
    }
  }
  console.log('\n題幹被截斷：' + rows.length + ' 題');
  const by = {};
  for (const r of rows) by[r.exam] = (by[r.exam] || 0) + 1;
  console.log(Object.entries(by).sort((a, b) => b[1] - a[1]));
  console.log('跳過：' + JSON.stringify(tally));
  const longN = rows.filter((r) => r.long).length;
  console.log('其中尾巴 > ' + LONG_TAIL + ' 字（要逐題看）：' + longN + ' 題');
  if (JSONOUT) { fs.writeFileSync(JSONOUT, JSON.stringify(rows, null, 1)); console.log('→ ' + JSONOUT); }
  if (JSONALL) { fs.writeFileSync(JSONALL, JSON.stringify(allRows, null, 1)); console.log('→ ' + JSONALL + '（被閘擋下 ' + allRows.length + ' 筆）'); }

  if (!APPLY) { console.log('\n(試跑；加 --apply 才寫入)'); return; }
  /*
   * 寫回原卷的完整題幹。**原卷文字層沒有填空底線**（那是畫出來的線），
   * 所以寫完要再跑一次 audit-collapsed-blanks --apply 把 _____ 補回去，
   * 否則剛補好的空格會被這一步洗掉。
   */
  const byFile = new Map();
  for (const r of rows) {
    if (r.long) continue;
    const f = r.exam === 'doctor1' ? 'questions.json' : 'questions-' + r.exam + '.json';
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(r);
  }
  let wrote = 0;
  for (const [f, list] of byFile) {
    const fp = path.join(BK, f);
    const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const qs = Array.isArray(d) ? d : d.questions;
    const byId = new Map(qs.map((q) => [String(q.id), q]));
    let n = 0;
    for (const r of list) {
      const q = byId.get(String(r.id));
      if (!q || String(q.question) !== r.bank) continue;   // 可重跑：已改過就跳過
      q.question = r.paper.replace(/\s+/g, ' ').trim().replace(/[>＞→\s]+$/, '');
      n++;
    }
    if (n) { atomicWriteJson(fp, d); wrote += n; console.log('  ✓ ' + f + ' ' + n + ' 題'); }
  }
  console.log('已寫入 ' + wrote + ' 題（長尾巴的 ' + longN + ' 題保留未動）');
})().catch((e) => { console.error(e); process.exit(1); });
