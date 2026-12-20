#!/usr/bin/env node
/**
 * 圖上的文字黏在題幹尾端。
 *
 * 跟 rebuild-options-from-paper-geometry.js 同一個病根（圖上的小字與題目的
 * 正文在 y 上交錯，解析器按 y 排序就串在一起），只是這次落在題幹不是選項：
 *
 *   tcm2 099010 卷四 #70
 *     題庫：「圖中何者為小腸之募穴？ 中脘Zhongwan－ˇ甲氣海Qìhaiˇ乙丙丁」
 *     原卷：「圖中何者為小腸之募穴？」  後面那整串是圖上標的穴位名與甲乙丙丁
 *   tcm2 100140 卷四 #8
 *     題庫：「下圖中何者為下脘穴？甲乙中脘丙氣海丁戊」
 *
 * 光看文字分不出來 —— 「①紗布固定 ②外敷如意金黃散」這種正常的項目清單
 * 長得像，標籤佔比也差不多。**唯一乾淨的訊號是原卷的字高**：圖上的標注
 * 比正文小一截。所以一律回原卷量。
 *
 * 守門：重建出來的題幹必須是題庫題幹的**前綴**（忽略空白）。也就是這支
 * 只會把題幹**截短**，一個字都不會改寫；對不上前綴就不動，留給人看。
 *
 *   node scripts/strip-figure-text-from-stem.js [--exam=tcm2] [--apply]
 */
const fs = require('fs');
const path = require('path');
const { identifyPaper } = require('./lib/moex-one-question-rebuild');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1];
const onlyExam = arg('exam');
/*
 * 「攤平表格」那一型（尾段是黏成一串的數字）**不自動修**，要用 --allow 指名。
 *
 * 理由：光看文字分不出能不能截。
 *   pt 114020 #12   「身高（公分）<153153-170171-191>191 球直徑（公分）45556575」
 *   pharma1 104020 #53「solubility（mg/mL） f u（%） P app… buffer 1 - 5 serum 1.5 10 5」
 * 兩者結構一模一樣，但前者的表已經裁成圖（recrop-figure-bands.js）、後者的圖
 * 只是抑制區示意圖 A/B，那張數據表**只存在題幹文字裡** —— 截掉就沒人答得出來。
 * 「有圖」不等於「那段文字在圖裡」，所以這一型一律要先看過圖再指名。
 * dental2 113090 #25 更明顯：1~5 是五個臨床狀況的編號（選項寫「僅134」「僅245」），
 * 而那題的圖是**五張分開存的照片**，截掉標籤就分不出哪張是哪個狀況。
 */
const ALLOW = new Set(((arg('allow') || '').split(',').map((x) => x.trim()).filter(Boolean)));
/*
 * --probe：攤平表格型照樣往下走完後面那三道閘（有圖／原卷重建是前綴／截完
 * 收在句末標點），但**只報告不寫入**，用來盤點「這一型到底有幾題是真的修得動的」。
 * HOLD 清單有 243 筆，其中絕大多數後面的閘本來就會擋下來；沒有這個開關會
 * 誤以為有 243 題待人工看圖。--probe 不能跟 --apply 併用。
 */
const PROBE = process.argv.includes('--probe');
if (PROBE && APPLY) { console.error('--probe 不能跟 --apply 一起用'); process.exit(1); }

/*
 * 標籤字不是只有①②③與甲乙丙丁：醫事類很多卷直接在圖上標 A~H
 * （speech-therapist 100090 #25 的「圖中B、D、F 所指依序為下列何者？」，
 * 圖上標著 E A B C D F H）。少了 A-Z 這一整族就永遠進不了場。
 * 放寬只影響「要不要看這題」，截不截仍由後面三道閘決定（有圖、原卷重建
 * 必須是題庫題幹的前綴、截完要收在句末標點），所以不會因此多截任何東西。
 */
const MARK_CHARS = '①-⑳甲乙丙丁戊己庚辛壬癸ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const nz = (s) => String(s == null ? '' : s).replace(/[\s\uE000-\uF8FF]/g, '');
const norm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/[\s\uE000-\uF8FF]/g, '');

/** 四格選項每一格都只是一個標籤字 —— 這才是「圖示四選一」。 */
const OPTS_ALL_MARKS = (q) => {
  const v = Object.values(q.options || {}).map(nz);
  return v.length >= 3 && v.every((x) => x.length === 1 && MARK_CHARS.includes(x));
};

async function pageLines(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const out = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p);
    const st = JSON.parse(page.toStructuredText('preserve-whitespace').asJSON());
    const L = [];
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = (l.text || '').replace(/\s+/g, ' ').trim();
      if (t) L.push({ t, x: l.bbox.x, y: l.bbox.y, h: l.bbox.h });
    }
    L.sort((a, b) => a.y - b.y || a.x - b.x);
    out.push(L);
  }
  return out;
}

(async () => {
  const files = fs.readdirSync(DIR)
    .filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();
  let fixed = 0; const skips = [];

  for (const f of files) {
    if (onlyExam && !f.includes(onlyExam)) continue;
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
    const arr = Array.isArray(raw) ? raw : raw.questions;
    if (!Array.isArray(arr)) continue;
    let dirty = 0;

    for (const q of arr) {
      const segs = String(q.question == null ? '' : q.question).split('\n\n');
      const stem = segs[0].trim();
      /*
       * 「：」也要算收尾。不少圖示題的題幹是「下圖的B 區域為：」而不是問句
       * （speech-therapist 101110 基礎言語科學 #68），只認問號的話整族進不了場。
       * ⚠️ 但不要加「。」—— 題幹中間的句號很常見，在那裡截會砍掉後半段題幹
       * （見 [[procedure_stem_option_leak]]：只在？：截，不在。截）。
       */
      const cut = Math.max(stem.lastIndexOf('？'), stem.lastIndexOf('?'), stem.lastIndexOf('：'), stem.lastIndexOf(':'));
      if (cut < 0 || cut === stem.length - 1) continue;             // 問號就在結尾＝乾淨
      const tailSeg = stem.slice(cut + 1).trim();
      /*
       * 尾段要長得像「圖上的東西」：要味帶著項目標籤（甲乙丙丁／①②③④），
       * 要味是被攝平的表格——標誌是數字黏成一串，因為格與格之間的
       * 空白在文字層裡不存在：pt 114020 #12 的「球直徑（公分）45556575」
       * 其實是 45／55／65／75 四格（使用者回報 reports #973）。
       */
      const looksLikeFlatTable = /\d{4,}/.test(tailSeg.replace(/\s/g, ''));
      /*
       * 兩種候選：
       *   (1) 選項每格都是單一標籤（圖示四選一）且尾段帶標籤 —— 圖上的標註
       *   (2) 尾段是被攝平的表格（數字黏成一串）—— 選項长什麼樣都有可能
       * 兩種都要過後面那三道闘：有圖、原卷重建是前綴、截完收在句末標點。
       */
      /*
       * 原本這裡還要求**尾段自己帶標籤字**，漏掉一整類：
       * tcm2 102110 #17「血症或月經病可選下圖中何穴治療？厥陰俞上髎次髎中髎」
       * 選項是甲乙丙丁，但黏進題幹的是圖上的**穴位名**，一個甲乙丙丁都沒有。
       * 「選項四格都只是標籤」本身就已經說明題幹問完就該結束了 ——
       * 真正的判準是後面那道原卷字高閘，不是尾段長相。所以這裡只排除攤平表格型。
       */
      const byMarks = OPTS_ALL_MARKS(q) && !looksLikeFlatTable;
      /*
       * 第三條進場路徑：尾段**一個中文字都沒有**，整段是西文標籤。
       * speech-therapist 101110 基礎言語科學 #68 的尾段是
       * 「head feet bone bone s t e r n u m v e r t e b r a cartilage cartilage A」
       * —— 圖上的直排標注。這種題的選項是長敘述（外肋間肌…），
       * OPTS_ALL_MARKS 認不得，整族就永遠進不了場。
       * 一樣要過後面三道閘，所以放寬的只是「要不要看」。
       */
      /*
       * ⚠️ 尾段帶圈號的一律不走這條。組合題的**項目列**長得跟西文標籤一樣沒有中文：
       *   audiologist 104100 #52「①T-level②C-level③dynamic range④gain adjustment」
       *   rt 108030 #60「①maximum expiratory pressure ②vital capacity③minute volume…」
       * 那是題目本身，截掉就沒人答得出來（見 [[project_missing_item_list]]）。
       * 圖上的標籤若真的是圈號，會走 byMarks 或攤平表格那兩條路，不必靠這裡。
       */
      const byLatin = !looksLikeFlatTable && !/[\u4e00-\u9fff]/.test(tailSeg)
        && !/[\u2460-\u2473]/.test(tailSeg) && tailSeg.replace(/\s/g, '').length >= 2;
      if (!tailSeg || !(byMarks || byLatin || looksLikeFlatTable)) continue;
      const myTag = `${q.exam_code}#${q.number}`;
      /*
       * 原卷字高閘分不出「圖**裡**的標籤」與「圖**下面**的說明」—— 兩者都排得比正文小。
       * radiology 109100 #29 的尾段是「（大箭號代表血流流速向右，虛線箭號代表各探頭
       * 超音波發射方向）」：那段沒有印在圖上(切出來的圖只有 A~D 四個探頭)，而且不看
       * 這句話根本答不出來。截掉就毀了這題。
       * 所以尾段只要帶成句的中文就轉 HOLD，要人看過圖才放行；純標籤（A B C D）照舊自動修。
       */
      const prose = tailSeg.replace(new RegExp(`[${MARK_CHARS}]`, 'g'), '')
        .replace(/[A-Za-z0-9\s\u00a0]/g, '').replace(/[^\u4e00-\u9fff]/g, '');
      if (prose.length >= 3 && !ALLOW.has(myTag) && !PROBE) {
        if (!process.argv.includes('--quiet')) console.log(`HOLD ${f.replace(/^questions-?|\.json$/g, '')} ${myTag} ${q.subject}｜尾段含中文敘述(${prose.length}字)，可能是答題必需的圖說，要先看過圖，再用 --allow=${myTag}`);
        continue;
      }
      /*
       * 西文標籤型也要人看過圖才放行，而且理由跟攤平表格型不同：
       * 這一型最常見的狀況是**圖被裁得太緊、標籤根本沒切進去**
       * （speech-therapist 101110 基礎言語科學 #62 的圖少了 Relaxation volume
       * 與 Total lung volume 兩個軸標）。這時候題幹尾巴那串是圖上唯一還留著
       * 的標籤，截掉等於把資訊刪光。要先把圖重切，再 --allow。
       */
      if (!byMarks && !ALLOW.has(myTag) && !PROBE) {
        const why = byLatin
          ? `西文標籤型，要先確認圖有切到那些標籤(常見是圖裁太緊)，再用 --allow=${myTag}`
          : `攤平表格型，要先看過圖確認表在圖裡，再用 --allow=${myTag}`;
        if (!process.argv.includes('--quiet')) console.log(`HOLD ${f.replace(/^questions-?|\.json$/g, '')} ${myTag} ${q.subject}｜${why}`);
        continue;
      }
      /*
       * 這題必須真的有圖（或題幹自己說了「圖」）。因為要有圖，
       * 圖上的字才會跑進題幹。沒圖的時候尾端那段往往是題目本身的資料：
       * railway-transport 101080 公民與英文 #19 「下表是她試賣期間四種麵包的
       * 銷售情形」，尾端就是那張表（甲 1200 個、成本 5、售價 15…）——
       * 排版雖醜但資料是齊的，截掉這題就沒人答得出來了。
       */
      const hasImg = Array.isArray(q.images) && q.images.length > 0;
      if (!hasImg && !/圖/.test(stem.slice(0, cut + 1))) continue;

      const tag = `${f.replace(/^questions-?|\.json$/g, '') || 'doctor1'} ${q.exam_code} ${q.subject} #${q.number}`;
      const sibs = arr.filter((x) => String(x.exam_code) === String(q.exam_code) && x.subject === q.subject);
      let paper;
      try { paper = await identifyPaper({ exam: f.replace(/^questions-?|\.json$/g, ''), code: String(q.exam_code), subject: q.subject, siblings: sibs, broken: [q] }); } catch { paper = null; }
      if (!paper) { skips.push(`${tag} 認不出原卷`); continue; }

      const pages = await pageLines(paper.buf);
      /*
       * 拿題幹去卷上定位時，**只能用問號以前那段**。
       * 用整句的前 12 字會把殘渣一起拿去比——tcm2 100140 #8 的
       * 「下圖中何者為下脫穴？甲乙」正好吃到「甲乙」，卷上那行沒有這兩字，
       * 於是整題報「卷上找不到題幹」。
       */
      const key = norm(stem.slice(0, cut + 1)).slice(0, 12);
      let hit = null;
      for (const L of pages) {
        const i = L.findIndex((l) => norm(l.t).includes(key));
        if (i >= 0) { hit = { L, i }; break; }
      }
      if (!hit) { skips.push(`${tag} 卷上找不到題幹`); continue; }
      const { L, i } = hit;
      const stemH = L[i].h, stemX = L[i].x;

      // 題幹＝從這行起、字高與縮排都相當的連續行；字一變小就是圖上的標注了
      const parts = [L[i].t.trim()];
      /*
       * 收到**句末標點就停**。題幹一定以問號（或句號）收尾，後面那幾列
       * 就是表格或圖上的標註。光用字高跟縮排分不出來——pt 114020 這一卷
       * 題幹續行在 x=54、表格在 x=55，字高都是 10，crop-inline-tables.js
       * 就是卡在這裡。
       */
      if (/[？?。！!：:]$/.test(nz(L[i].t))) { /* 題幹只有一行 */ }
      else for (let k = i + 1; k < L.length; k++) {
        const l = L[k];
        if (/^\d{1,3}$/.test(l.t.trim()) && l.x < stemX - 8) break;
        if (Math.abs(l.h - stemH) > 2) continue;
        if (l.x < stemX - 2 || l.x > stemX + 24) continue;
        const t = nz(l.t);
        if (t.length === 1 && MARK_CHARS.includes(t)) break;         // 到選項了
        parts.push(l.t.trim());
        if (/[？?。！!：:]$/.test(t)) break;                          // 題幹收尾了
      }
      // 有些卷的題號與題幹是同一個 run（「12.王爺爺身高165公分…」），要先剝掉
      const rebuilt = parts.join('').replace(/^\s*\d{1,3}\s*[.．、]?\s*/, '');

      // 守門：只准截短，不准改字
      if (!norm(stem).startsWith(norm(rebuilt)) || norm(rebuilt).length < 8) {
        skips.push(`${tag} 原卷重建出「${rebuilt.slice(0, 30)}」對不上題庫前綴，不動`);
        continue;
      }
      if (norm(rebuilt).length >= norm(stem).length) continue;        // 本來就一樣長

      // 截到原卷那個長度，但保留題庫原本的字（空白排版可能不同）
      let keep = stem.length;
      while (keep > 0 && norm(stem.slice(0, keep)).length > norm(rebuilt).length) keep--;
      const newStem = stem.slice(0, keep).trim();
      if (!/[？?。！!：:]$/.test(newStem)) {
        skips.push(`${tag} 截完收在「${newStem.slice(-14)}」，不是句末，不動`);
        continue;
      }

      console.log(`${PROBE && !byMarks ? 'PROBE' : 'FIX  '} ${tag}`);
      console.log(`     before: ${stem.slice(-52)}`);
      console.log(`     after : ${newStem.slice(-52)}`);
      if (APPLY) { q.question = [newStem, ...segs.slice(1)].join('\n\n'); dirty++; }
      fixed++;
    }
    if (APPLY && dirty) { atomicWriteJson(path.join(DIR, f), raw); console.log(`→ ${f} 寫回 ${dirty} 題`); }
  }

  console.log(`\n可修 ${fixed} 題${APPLY ? '（已寫入）' : '（dry-run）'}`);
  if (skips.length) { console.log(`不動 ${skips.length} 題：`); skips.forEach((s) => console.log('  ' + s)); }
})().catch((e) => { console.error(e); process.exit(1); });
