#!/usr/bin/env node
/**
 * 組合題的選項圈號被壓成純數字：「僅②④⑤」變成「僅245」。
 *
 * 全站有 1,255 題是這樣，但其中 1,214 題**題幹也是純數字**，內部一致、
 * 使用者看得懂，動它沒有好處。真正會對不起來的只有兩種：
 *   (1) 題幹寫①②③、選項寫 123（41 題）
 *   (2) 題幹沒有編號，但**圖上**印著①②③（dental2 113090 卷三 #25 的
 *       五張照片各配一個圈號，選項卻寫「僅245」）
 * 這支只處理這兩種，而且一律回原卷重解選項，不自己把 1 換成 ①。
 *
 * 守門：原卷重解出來的每一格，把圈號換回數字之後必須與題庫那一格**一字不差**。
 * 也就是只換標記的字形，內容與順序都不准變；對不上就不動。答案字母不碰。
 *
 * 同家族的別種壞法（不要混用）：
 *   decode-circled-options.js  ①②③④ 全塌成同一個 ①（選項字型的 ToUnicode 壞掉）
 *   fix-garbled-circled.js     ①②③ 被改碼成「荛荜荝」這類 CJK 字
 *   fix-multichoice-circled.js 題幹的①②③敘述整段漏進選項
 * 這支只處理「圈號變成半形數字」。
 *
 *   node scripts/fix-digit-option-markers.js            # dry-run
 *   node scripts/fix-digit-option-markers.js --apply
 *   node scripts/fix-digit-option-markers.js --only=113090#25
 */
const fs = require('fs');
const path = require('path');
const { identifyPaper, rebuildOne } = require('./lib/moex-one-question-rebuild');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').split('=')[1];

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
const deCircle = (s) => String(s == null ? '' : s)
  .replace(/[\u2460-\u2473]/g, (c) => String(CIRCLED.indexOf(c) + 1))
  .replace(/[\uE800-\uE813]/g, (c) => String(c.charCodeAt(0) - 0xE800 + 1));
/*
 * ⚠️ NFKC 會把 ① 正規化成 1 —— 這支整支就是在分辨這兩者，直接 normalize
 * 等於把要比的東西先抹平，結果每一題都回報「原卷那幾格也沒有圈號」。
 * 所以先把圈號換成私用區佔位字再 NFKC，比完再換回來。
 */
const GUARD = (s) => String(s == null ? '' : s)
  .replace(/[\u2460-\u2473]/g, (c) => String.fromCharCode(0xE800 + c.charCodeAt(0) - 0x2460));
const nz = (s) => GUARD(s).normalize('NFKC').replace(/[\s\u00a0]/g, '')
  .replace(/[\uE000-\uE7FF\uE900-\uF8FF]/g, '');
const DIGIT_CELL = /^(僅)?[1-9]{2,5}$/;

(async () => {
  const files = fs.readdirSync(DIR)
    .filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();
  let fixed = 0; const held = [];

  for (const f of files) {
    const exam = f.replace(/^questions-?|\.json$/g, '') || 'doctor1';
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
    const arr = Array.isArray(raw) ? raw : raw.questions;
    if (!Array.isArray(arr)) continue;
    let dirty = 0;

    for (const q of arr) {
      const cells = Object.values(q.options || {}).map((s) => String(s == null ? '' : s).trim());
      if (cells.length < 3) continue;
      /*
       * 數字與圈號**混用**也要收：speech-therapist 106110 #68 的四格是
       * 「僅14」「僅1②③」「僅①②④」「1234」—— 只有兩格是純數字，
       * 舊的進場條件（三格以上純數字）看不到它，整題就這樣隱形。
       * 判斷「是不是組合碼」改成「去掉圈號之後是不是組合碼」，
       * 再要求至少有一格真的出現半形數字（全圈號的沒東西可修）。
       * 後面三道閘（原卷那幾格要有圈號、去圈號後與題庫一字不差、官方答案相符）不變。
       */
      if (cells.filter((c) => DIGIT_CELL.test(deCircle(c).replace(/\s/g, ''))).length < 3) continue;
      if (!cells.some((c) => /[1-9]/.test(c))) continue;
      const stem = String(q.question || '');
      const hasImg = Array.isArray(q.images) && q.images.length > 0;
      // 題幹自己也是純數字、又沒有圖 ⇒ 內部一致，不動
      if (!/[\u2460-\u2473]/.test(stem) && !hasImg) continue;
      const tag = `${q.exam_code}#${q.number}`;
      if (ONLY && tag !== ONLY) continue;

      const sibs = arr.filter((x) => String(x.exam_code) === String(q.exam_code) && x.subject === q.subject);
      let paper = null;
      try {
        paper = await identifyPaper({ exam, code: String(q.exam_code), subject: q.subject, siblings: sibs, broken: [q] });
      } catch { paper = null; }
      if (!paper) { held.push(`${exam} ${tag} ${q.subject}｜認不出原卷`); continue; }
      const r = rebuildOne(paper, q);
      if (!r.ok) { held.push(`${exam} ${tag} ${q.subject}｜${r.reason}`); continue; }

      const keys = Object.keys(q.options);
      const now = keys.map((k) => nz(q.options[k]));
      const want = keys.map((k) => nz(r.options[k]));
      if (want.some((w) => !/[\uE800-\uE813]/.test(w))) { held.push(`${exam} ${tag} ${q.subject}｜原卷那幾格也沒有圈號`); continue; }
      /*
       * 兩邊都要去圈號再比。只去原卷那一側的話，題庫**混用**數字與圈號的格子
       * （「僅1②③」）永遠對不上 —— 比的是「同一組編號」，不是「怎麼寫」。
       * 嚴格度不變：內容仍然要一字不差。
       */
      if (keys.some((k, i) => nz(deCircle(want[i])) !== nz(deCircle(now[i])))) {
        held.push(`${exam} ${tag} ${q.subject}｜原卷重解的選項去掉圈號後對不上題庫，不動`);
        continue;
      }
      if (String(r.answer) !== String(q.answer)) { held.push(`${exam} ${tag} ${q.subject}｜官方答案 ${r.answer} ≠ 題庫 ${q.answer}`); continue; }

      console.log(`FIX  ${exam} ${q.exam_code} ${q.subject} #${q.number}`);
      console.log(`     before: ${keys.map((k) => q.options[k]).join(' / ')}`);
      console.log(`     after : ${keys.map((k) => r.options[k]).join(' / ')}`);
      if (APPLY) { keys.forEach((k) => { q.options[k] = r.options[k]; }); dirty++; }
      fixed++;
    }
    if (APPLY && dirty) { atomicWriteJson(path.join(DIR, f), raw); console.log(`→ ${f} 寫回 ${dirty} 題`); }
  }
  console.log(`\n可修 ${fixed} 題${APPLY ? '（已寫入）' : '（dry-run）'}`);
  if (held.length) { console.log(`不動 ${held.length} 題：`); held.slice(0, 40).forEach((h) => console.log('  ' + h)); }
})().catch((e) => { console.error(e); process.exit(1); });
