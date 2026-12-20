#!/usr/bin/env node
/**
 * 重切「插圖帶」—— 題幹最後一行與選項第一行之間的那一整段。
 *
 * 為什麼要重切：這幾題的圖是四選一的圖示題，考選部把 ①②③④ 印在圖的
 * 旁邊（上、下、或左側都有），而既有的補圖工具切的時候沒帶到標籤：
 *   · ot 107100 #46 / rt 108030 #67 / medlab 106020·107020·114020
 *     —— 標籤在圖的左側，切出來只剩半個括號
 *   · counseling-psychology 100140 #11 —— 標籤在圖的正下方，被切掉
 *   · tcm2 101110 #25 —— 底部標籤被切掉，頂端反而多切進一行題幹文字
 *   · public-health 115100 #29 —— 四張圖完全沒帶標籤
 * 這幾題的選項就是「①」「②」「③」「④」，看不到標籤等於答不了
 * （見 project_figure_label_markers）。
 *
 * 作法刻意很笨：**整段照原卷切一張**，不去分割成四張小圖。
 * 分割才是這批圖壞掉的原因 —— 每多一刀就多一次切掉標籤的機會，
 * 而且考選部的排版本身（橫排四張／直排四張／2×2）就是題目的一部分。
 * 照抄整段也符合「含圖題題幹 100% 等同考選部」（feedback_image_questions_verbatim）。
 *
 * 座標是人工對過原卷文字層定出來的（每一題的 y 上界＝題幹最後一行的底，
 * 下界＝選項第一行的頂），寫死在 JOBS 裡。重跑是冪等的：同一份 PDF
 * 切出同一張圖，覆寫自己沒有副作用。
 *
 * 用法：
 *   node scripts/recrop-figure-bands.js            # 只切圖，存到 _tmp/recrop/
 *   node scripts/recrop-figure-bands.js --apply    # 寫進 public/question-images 並改題庫
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { identifyPaper } = require('./lib/moex-one-question-rebuild');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const IMG_DIR = path.join(DIR, '..', 'frontend', 'public', 'question-images');
const OUT_DIR = path.join(DIR, '_tmp', 'recrop');
const APPLY = process.argv.includes('--apply');
// 只跑某幾個 job（tag 的子字串）。全部重跑是冪等的，但一次要重抓二十幾份原卷。
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').split('=')[1];
const ZOOM = 4;          // 300dpi 等級，標籤的圈號才不會糊掉
const PAD = 1;           // 上下各留一點，免得標籤的邊被削掉

/**
 * page 是 0-based。y0/y1 是 PDF 座標（72dpi），x0/x1 同。
 * 取法：y0 = 題幹最後一行的 (y + h)，y1 = 選項第一行的 y。
 */
const JOBS = [
  /*
   * 以下這批是「攤平表格／圖上標籤黏進題幹」那一型（strip-figure-text-from-stem.js
   * 的 --probe 清單）。回原卷一題一題看過才發現：題幹裡那串亂碼確實是圖上的字，
   * 但**現存的圖本身就把那些字切掉了**（座標軸、刻度、標號）。
   * 所以順序是：先把圖重切到含標籤，再清題幹，不能倒過來。
   */
  { tag: 'speech-therapist_101110_q5', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '101110', subject: '基礎言語科學', number: 5,
    page: 0, y0: 516, y1: 694, x0: 200, x1: 395 },          // 橫膈膜圖的 1~5 原本整圈被切在框外
  { tag: 'speech-therapist_099130_q11', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '099130', subject: '基礎言語科學', number: 11,
    page: 1, y0: 137, y1: 254, x0: 128, x1: 468 },
  { tag: 'speech-therapist_099130_q12', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '099130', subject: '基礎言語科學', number: 12,
    page: 1, y0: 297, y1: 418, x0: 135, x1: 458 },
  { tag: 'medlab_099010_q18', file: 'questions-medlab.json', exam: 'medlab', code: '099010', subject: '臨床生理學與病理學', number: 18,
    page: 1, y0: 523, y1: 697, x0: 175, x1: 420 },          // 流量-容積環，橫軸「容積(L)」原本被切掉
  { tag: 'pharma1_099010_q75', file: 'questions-pharma1.json', exam: 'pharma1', code: '099010', subject: '卷三', number: 75,
    page: 6, y0: 305, y1: 470, x0: 185, x1: 420 },          // 橫軸 -20~80 與「Css (mg/L)」原本被切掉
  { tag: 'pharma1_101030_q34', file: 'questions-pharma1.json', exam: 'pharma1', code: '101030', subject: '卷二', number: 34,
    page: 2, y0: 524, y1: 618, x0: 112, x1: 475 },          // 這題本來一張圖都沒有，三個結構式只剩題幹裡的亂碼
  { tag: 'audiologist_099130_q67', file: 'questions-audiologist.json', exam: 'audiologist', code: '099130', subject: '行為聽力學', number: 67,
    page: 9, y0: 330, y1: 600, x0: 150, x1: 440 },          // 上緣的 Frequency 列與下緣的 Plateau 列原本都在框外
  /*
   * 五個臨床狀況是五張分開印的照片，圈號 ①~⑤ 印在每張的左邊，而 ① 還在上一頁的頁底。
   * 原本五張都把圈號切在框外，使用者看到五張一模一樣的上顎照片卻分不出誰是誰
   * （選項是「僅②④⑤」）。
   */
  { tag: 'dental2_113090_q25', file: 'questions-dental2.json', exam: 'dental2', code: '113090', subject: '卷三', number: 25,
    bands: [
      { page: 4, y0: 612, y1: 697, x0: 45, x1: 175 },
      { page: 5, y0: 26, y1: 152, x0: 45, x1: 230 },
      { page: 5, y0: 152, y1: 250, x0: 45, x1: 230 },
      { page: 5, y0: 250, y1: 348, x0: 45, x1: 230 },
      { page: 5, y0: 348, y1: 468, x0: 45, x1: 230 },
    ] },
  { tag: 'ot_107100_q46', file: 'questions-ot.json', exam: 'ot', code: '107100', subject: '生理疾病職能治療學', number: 46,
    page: 6, y0: 532, y1: 688, x0: 25, x1: 572 },
  { tag: 'rt_108030_q67', file: 'questions-rt.json', exam: 'rt', code: '108030', subject: '呼吸疾病學', number: 67,
    page: 10, y0: 20, y1: 400, x0: 25, x1: 572 },
  { tag: 'medlab_106020_q38', file: 'questions-medlab.json', exam: 'medlab', code: '106020', subject: '臨床血液學與血庫學', number: 38,
    page: 3, y0: 455, y1: 565, x0: 25, x1: 572 },
  { tag: 'medlab_107020_q38', file: 'questions-medlab.json', exam: 'medlab', code: '107020', subject: '臨床血液學與血庫學', number: 38,
    page: 5, y0: 318, y1: 418, x0: 25, x1: 572 },
  { tag: 'medlab_114020_q40', file: 'questions-medlab.json', exam: 'medlab', code: '114020', subject: '臨床血液學與血庫學', number: 40,
    page: 8, y0: 502, y1: 632, x0: 25, x1: 572 },
  { tag: 'counseling-psychology_100140_q11', file: 'questions-counseling-psychology.json', exam: 'counseling-psychology', code: '100140', subject: '諮商的心理學基礎', number: 11,
    page: 1, y0: 383, y1: 504, x0: 25, x1: 572 },
  { tag: 'tcm2_101110_q25', file: 'questions-tcm2.json', exam: 'tcm2', code: '101110', subject: '中醫臨床醫學(三)', number: 25,
    page: 2, y0: 260, y1: 398, x0: 40, x1: 572 },
  { tag: 'public-health_115100_q29', file: 'questions-public-health.json', exam: 'public-health', code: '115100', subject: '環境與職業衛生', number: 29,
    page: 2, y0: 642, y1: 744, x0: 25, x1: 572 },

  /*
   * 第二批（2026-12-14）。把判準從「尾端、連續 >=2 個、限 ①-⑳」放寬之後
   * 掃出來的同類題：圖上的標籤用的是**甲乙丙丁**或**圖①圖②**，既有的
   * 補圖工具同樣沒帶到。最慘的三張（tcm2 106030/106110/107030）是四個
   * 標籤全被切掉，引線指向空白，題目根本答不了。
   *
   * tcm2 中醫臨床醫學(四) 的耳穴／頭皮針／經穴圖：標籤在圖的左右兩側。
   */
  { tag: 'tcm2_100140_q46', file: 'questions-tcm2.json', exam: 'tcm2', code: '100140', subject: '中醫臨床醫學(四)', number: 46,
    page: 4, y0: 330, y1: 512, x0: 25, x1: 572 },
  { tag: 'tcm2_103100_q17', file: 'questions-tcm2.json', exam: 'tcm2', code: '103100', subject: '中醫臨床醫學(四)', number: 17,
    page: 1, y0: 98, y1: 297, x0: 25, x1: 572 },
  { tag: 'tcm2_103100_q20', file: 'questions-tcm2.json', exam: 'tcm2', code: '103100', subject: '中醫臨床醫學(四)', number: 20,
    page: 1, y0: 427, y1: 626, x0: 25, x1: 572 },
  { tag: 'tcm2_103100_q46', file: 'questions-tcm2.json', exam: 'tcm2', code: '103100', subject: '中醫臨床醫學(四)', number: 46,
    page: 3, y0: 606, y1: 778, x0: 25, x1: 572 },
  { tag: 'tcm2_106030_q48', file: 'questions-tcm2.json', exam: 'tcm2', code: '106030', subject: '中醫臨床醫學(四)', number: 48,
    page: 4, y0: 408, y1: 598, x0: 25, x1: 572 },
  { tag: 'tcm2_106110_q48', file: 'questions-tcm2.json', exam: 'tcm2', code: '106110', subject: '中醫臨床醫學(四)', number: 48,
    page: 3, y0: 189, y1: 350, x0: 25, x1: 572 },
  { tag: 'tcm2_107030_q47', file: 'questions-tcm2.json', exam: 'tcm2', code: '107030', subject: '中醫臨床醫學(四)', number: 47,
    page: 3, y0: 264, y1: 429, x0: 25, x1: 572 },
  { tag: 'tcm2_108020_q46', file: 'questions-tcm2.json', exam: 'tcm2', code: '108020', subject: '中醫臨床醫學(四)', number: 46,
    page: 3, y0: 250, y1: 413, x0: 25, x1: 572 },
  { tag: 'tcm2_099010_q42', file: 'questions-tcm2.json', exam: 'tcm2', code: '099010', subject: '中醫臨床醫學(四)', number: 42,
    page: 3, y0: 283, y1: 542, x0: 25, x1: 572 },

  // medlab 臨床血液學：標籤是「圖①」「圖②」，印在每張抹片的左側。
  { tag: 'medlab_103020_q34', file: 'questions-medlab.json', exam: 'medlab', code: '103020', subject: '臨床血液學與血庫學', number: 34,
    page: 3, y0: 288, y1: 402, x0: 25, x1: 572 },
  { tag: 'medlab_106020_q25', file: 'questions-medlab.json', exam: 'medlab', code: '106020', subject: '臨床血液學與血庫學', number: 25,
    page: 2, y0: 253, y1: 361, x0: 25, x1: 572 },
  // 這題的圖整組在下一頁的頁頂（p5 底只剩題幹最後一行），所以 y0 從 0 起算。
  { tag: 'medlab_107020_q41', file: 'questions-medlab.json', exam: 'medlab', code: '107020', subject: '臨床血液學與血庫學', number: 41,
    page: 6, y0: 0, y1: 100, x0: 20, x1: 578 },
  { tag: 'medlab_110100_q14', file: 'questions-medlab.json', exam: 'medlab', code: '110100', subject: '臨床血液學與血庫學', number: 14,
    page: 2, y0: 93, y1: 202, x0: 25, x1: 572 },

  // 三張散布圖的**下半部**整個被切掉（X 軸、迴歸線、甲乙丙標籤都在 y>700）。
  { tag: 'public-health_110180_q32', file: 'questions-public-health.json', exam: 'public-health', code: '110180', subject: '生物統計學', number: 32,
    page: 6, y0: 576, y1: 741, x0: 25, x1: 572 },
  { tag: 'pharma1_104090_q46', file: 'questions-pharma1.json', exam: 'pharma1', code: '104090', subject: '卷二', number: 46,
    page: 5, y0: 112, y1: 248, x0: 25, x1: 572 },
  // 099130 的 #35/#36/#37 是題組共用這張圖，檔名不變所以三題一起受益。
  { tag: 'doctor2_099130_q35', file: 'questions-doctor2.json', exam: 'doctor2', code: '099130', subject: '醫學(五)', number: 35,
    page: 4, y0: 147, y1: 346, x0: 25, x1: 572 },
  // 大考中心的卷：原本反過來切太大，整頁（題幹＋選項＋頁碼）都進去了。
  { tag: 'gsat_106_social_q49', file: 'questions-gsat.json', code: 'gsat_106', subject: '社會', number: 49,
    pdf: '_tmp/ceec-pdf/gsat_106_social.pdf', page: 10, y0: 500, y1: 769, x0: 60, x1: 560 },

  /*
   * 不是切壞，是**整組掛錯圖**：這題問「小腦萎縮用頭皮針針刺下圖中何穴位」，
   * 掛的卻是四張藥材照片（tcm2_102255_0..3），跟題目毫不相干。
   * 原卷 p5 y=100~296 才是那張後頭部穴區圖，甲乙丙丁標籤齊全。
   */
  { tag: 'tcm2_102110_q50', file: 'questions-tcm2.json', exam: 'tcm2', code: '102110', subject: '中醫臨床醫學(四)', number: 50,
    page: 5, y0: 100, y1: 296, x0: 25, x1: 572 },

  /*
   * 郵局外勤 114 年臺灣自然及人文地理。卷是**橫式 A3 雙欄**（頁寬 1190），
   * 圖是向量畫的（文字層與 image block 都是空的），所以 extract-post-figures.js
   * 回報「選項右邊沒有圖也沒有表」，兩題就這樣一直缺著：
   *   #53 四張氣候圖 —— 題幹寫「下列甲~丁的氣候圖」，但題庫一張圖都沒有
   *   #31 四張氣溫/雨量散布圖 —— 只切到其中一張，另外三張與標籤都不見了
   * 標籤「甲 乙 丙 丁」排在圖的**上方**，所以 y0 要往上含到標籤那一列。
   *
   * PDF 走 extract-post-figures.js 那套快取（_tmp/_post-official-index.json 的
   * url 取 md5）。快取不在就先跑那支把卷抓下來。
   */
  { tag: 'post-outdoor_post-114_q31', file: 'questions-post-outdoor.json', code: 'post-114', subject: '臺灣自然及人文地理', number: 31,
    pdf: '_tmp/post-official-cache/292b5b8dd99123d9b3c19caee11312ab.pdf', page: 1, y0: 56, y1: 161, x0: 18, x1: 592 },
  { tag: 'post-outdoor_post-114_q53', file: 'questions-post-outdoor.json', code: 'post-114', subject: '臺灣自然及人文地理', number: 53,
    pdf: '_tmp/post-official-cache/292b5b8dd99123d9b3c19caee11312ab.pdf', page: 1, y0: 270, y1: 437, x0: 600, x1: 1185 },

  /*
   * 使用者回報（reports #973）：「題目異常」。治療球尺寸表被攤平塞進題幹，
   * 變成「身高（公分）<153153-170171-191>191 球直徑（公分）45556575」——
   * 數字全黏在一起（其實是 45／55／65／75），根本看不出哪個身高對哪顆球。
   *
   * crop-inline-tables.js 在這一卷認不出表格列：它用「x > 全卷眾數 + 18」當
   * 判準，而這卷題幹續行在 x=54、表格在 x=55，只差 1pt，分不開。
   * 答案 C 經官方答案卷核對無誤（全髖置換後髖屈曲不得超過 90 度，所以要選
   * 大一號的球，不是照身高直接查表的 55）。
   */
  { tag: 'pt_114020_q12', file: 'questions-pt.json', exam: 'pt', code: '114020', subject: '神經疾病物理治療學', number: 12,
    page: 2, y0: 437, y1: 490, x0: 45, x1: 310 },

  /*
   * 2026-12-20 第二批，同樣來自 strip-figure-text-from-stem.js 的 --probe 清單
   * （「西文標籤型」）。這一批的共通點是：題幹尾巴那串字母是圖上**唯一還留著**
   * 的標籤，因為現存的圖把標籤切在框外 —— 所以不能先清題幹，要先重切。
   *
   * 語言治療師 101110 嗓音與吞嚥障礙 #47~#49 是同一頁的三張圖，三張都裁太緊：
   *   #47 少了最上面的標籤 a（選項 (A) a 無從對應）
   *   #48 右側的 c 被切掉一半、d 整個在框外
   *   #49 四個標籤分布在圖的上下兩端，下緣的 a、b 被切掉
   */
  { tag: 'speech-therapist_101110_p2_q47', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '101110', subject: '嗓音與吞嚥障礙', number: 47,
    page: 5, y0: 99, y1: 246, x0: 205, x1: 395 },
  { tag: 'speech-therapist_101110_p2_q48', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '101110', subject: '嗓音與吞嚥障礙', number: 48,
    page: 5, y0: 268, y1: 455, x0: 335, x1: 492 },
  { tag: 'speech-therapist_101110_p2_q49', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '101110', subject: '嗓音與吞嚥障礙', number: 49,
    page: 5, y0: 478, y1: 640, x0: 200, x1: 380 },

  // 同一批其餘七題，每一題的壞法都是「標籤／軸標／圖說被切在框外」。
  { tag: 'speech-therapist_099010_p3_q7', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '099010', subject: '基礎言語科學', number: 7,
    page: 0, y0: 657, y1: 765, x0: 55, x1: 340 },           // 肌節圖，最上緣的標籤 A 原本在框外
  { tag: 'speech-therapist_100090_p3_q55', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '100090', subject: '基礎言語科學', number: 55,
    page: 7, y0: 478, y1: 653, x0: 75, x1: 480 },           // 語音波形短期分析，A~D 四個標籤全被切掉
  { tag: 'speech-therapist_101110_p3_q62', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '101110', subject: '基礎言語科學', number: 62,
    page: 6, y0: 99, y1: 244, x0: 78, x1: 500 },            // 少了 Relaxation volume 與 Total lung volume 兩個軸標
  { tag: 'rt_099020_p4_q41', file: 'questions-rt.json', exam: 'rt', code: '099020', subject: '呼吸器原理及應用', number: 41,
    page: 8, y0: 57, y1: 187, x0: 30, x1: 345 },            // 舊圖只剩一條線，整張流量-時間波形都在框外
  { tag: 'pharma1_099010_p2_q75', file: 'questions-pharma1.json', exam: 'pharma1', code: '099010', subject: '卷二', number: 75,
    page: 5, y0: 356, y1: 476, x0: 105, x1: 495 },          // 三個結構式被攔腰切斷，藥名那一列也在框外
  { tag: 'pharma1_103090_p3_q74', file: 'questions-pharma1.json', exam: 'pharma1', code: '103090', subject: '卷三', number: 74,
    page: 8, y0: 558, y1: 707, x0: 30, x1: 570 },           // 兩張圖的 drug-A／drug-B 標題被切掉，分不出哪張是哪個
  { tag: 'dental2_100130_p3_q30', file: 'questions-dental2.json', exam: 'dental2', code: '100130', subject: '卷三', number: 30,
    page: 3, y0: 266, y1: 436, x0: 30, x1: 570 },           // 表格標題（cobalt-chromium alloys）被切掉
  { tag: 'doctor2_099130_p3_q2', file: 'questions-doctor2.json', exam: 'doctor2', code: '099130', subject: '醫學(三)', number: 2,
    page: 0, y0: 322, y1: 583, x0: 40, x1: 560 },           // 心電圖少了「ECG Speed:25 mm/s」，算心率要用到
  { tag: 'speech-therapist_100090_p3_q24', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '100090', subject: '基礎言語科學', number: 24,
    page: 2, y0: 396, y1: 580, x0: 72, x1: 410 },           // 標籤 A(x385)、B(x388) 被切在右緣外，選項全在問 A/B 是什麼
  /*
   * 以下四題題庫裡 images 是空的 —— 不是圖裁太緊，是**從頭到尾沒切過**。
   * 這四題是 strip-figure-text-from-stem.js --probe 的副產品：尾段看起來
   * 像圖標（「12」「+ polarity」「Channel 1」「213」），一查才發現根本沒圖，
   * 題幹的標號也就沒有任何東西可以對照。截掉只會讓題目更不能答，要補圖。
   */
  { tag: 'medlab_101030_p6_q70', file: 'questions-medlab.json', exam: 'medlab', code: '101030', subject: '臨床血液學與血庫學', number: 70,
    page: 5, y0: 106, y1: 280, x0: 150, x1: 430 },          // flow cytometry 散點圖，Label 1~5 在圖上
  { tag: 'pt_100030_p2_q16', file: 'questions-pt.json', exam: 'pt', code: '100030', subject: '物理治療技術學', number: 16,
    page: 1, y0: 604, y1: 718, x0: 160, x1: 430 },          // 波形圖，+/- polarity、2500 Hz carrier 是判俄羅斯波的依據
  { tag: 'pt_099130_p3_q15', file: 'questions-pt.json', exam: 'pt', code: '099130', subject: '物理治療技術學', number: 15,
    page: 2, y0: 84, y1: 212, x0: 370, x1: 575 },           // 題幹說「右側」—— 圖在選項右邊的欄外，Channel 1/2 交叉的葉狀圖
  { tag: 'tcm2_108020_p5_q37', file: 'questions-tcm2.json', exam: 'tcm2', code: '108020', subject: '中醫臨床醫學(三)', number: 37,
    page: 4, y0: 226, y1: 374, x0: 218, x1: 415 },          // 肩關節韌帶圖，標號 1/2/3 全部在圖上，四個選項都在問這三條
  /*
   * 這題一度被判成「尾段是題目本身的化合物列，不可截」—— 判錯了。
   * 原卷 p4 的結構式底下**還有兩列圖說**（藥名 y=131、pKa y=145），
   * 舊圖只切到結構式就停了，pKa 正是解題依據（CZE 遷移順序看解離狀態）。
   * 圖說補回來之後，題幹尾端那段就真的只是洩漏出來的圖說。
   */
  { tag: 'pharma1_105020_p4_q36', file: 'questions-pharma1.json', exam: 'pharma1', code: '105020', subject: '卷二', number: 36,
    page: 4, y0: 18, y1: 158, x0: 35, x1: 400 },
  /*
   * 以下六題是查「229 張看不到的 _patrol 圖」時順手抓出來的：
   * 這些題的 images（使用者真正看到的那張）本身切壞了 —— 多半只切到
   * 圖的一條（聽力圖只剩最底下的空白格線、六宮格只剩中間那個圖示）。
   * 當年 patrol 補圖正是為了修這些，但 patrol 寫進 image_url 而前端
   * images 優先，所以那次修完全沒生效。這次直接重切 images。
   */
  { tag: 'audiologist_100090_p2_q5', file: 'questions-audiologist.json', exam: 'audiologist', code: '100090', subject: '行為聽力學', number: 5,
    page: 1, y0: 290, y1: 444, x0: 72, x1: 520 },          // 舊圖只有 80~120 dB 那幾條空格線，兩耳的曲線全不在
  { tag: 'speech-therapist_100090_p3_q52', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '100090', subject: '基礎言語科學', number: 52,
    page: 7, y0: 120, y1: 249, x0: 72, x1: 520 },          // 舊圖只有口腔矢狀面的頂端，X/Y 頻譜圖整個不見（那才是題目要問的）
  { tag: 'speech-therapist_102030_p5_q52', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '102030', subject: '神經性溝通障礙學', number: 52,
    page: 5, y0: 118, y1: 255, x0: 180, x1: 420 },         // 舊圖只有中間那個澆花圖示，題幹講的「六個問題」方框全沒切到
  { tag: 'speech-therapist_102030_p5_q76', file: 'questions-speech-therapist.json', exam: 'speech-therapist', code: '102030', subject: '神經性溝通障礙學', number: 76,
    page: 7, y0: 372, y1: 424, x0: 72, x1: 520 },          // 積木堆最上面那顆被切掉
  { tag: 'doctor2_101030_p5_q35', file: 'questions-doctor2.json', exam: 'doctor2', code: '101030', subject: '醫學(四)', number: 35,
    page: 4, y0: 461, y1: 613, x0: 335, x1: 553 },         // 照片在選項「右邊」的半欄，不是下面；舊圖只切到一條皮膚
  { tag: 'doctor2_100140_p5_q30', file: 'questions-doctor2.json', exam: 'doctor2', code: '100140', subject: '醫學(四)', number: 30,
    page: 4, y0: 296, y1: 455, x0: 40, x1: 555 },          // 舊圖只切到照片的一橫條
];

async function renderBand(buf, band) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const page = doc.loadPage(band.page);
  const pix = page.toPixmap(mupdf.Matrix.scale(ZOOM, ZOOM), mupdf.ColorSpace.DeviceRGB, false, true);
  const png = Buffer.from(pix.asPNG());
  const meta = await sharp(png).metadata();
  const box = {
    left: Math.max(0, Math.round(band.x0 * ZOOM)),
    top: Math.max(0, Math.round((band.y0 - PAD) * ZOOM)),
    width: Math.min(meta.width, Math.round((band.x1 - band.x0) * ZOOM)),
    height: Math.round((band.y1 - band.y0 + PAD * 2) * ZOOM),
  };
  box.width = Math.min(box.width, meta.width - box.left);
  box.height = Math.min(box.height, meta.height - box.top);
  // ⚠️ extract 之後一定要 toBuffer 再接下一步：sharp 的 stats()/trim() 不吃
  //    同一條 pipeline 上的 extract（見 reference_sharp_stats_trap）。
  const cropped = await sharp(png).extract(box).png().toBuffer();
  /*
   * trim 只拿來**量邊界**，不直接拿它的輸出。
   *
   * trim 會把細筆畫連同背景一起削掉：tcm2 103100 #17 的標籤「甲乙丙丁」
   * 是淡色細線，直接用 trim 的結果，左緣剛好少半個字 —— 那正是這批圖
   * 本來就壞在「標籤被切掉」，再削一次等於白修。
   * 所以量完邊界往外放 MARGIN，寧可多留白也不要碰到標籤。
   */
  const MARGIN = 4 * ZOOM;
  const t = await sharp(cropped).trim({ threshold: 12 }).png().toBuffer({ resolveWithObject: true });
  const ci = await sharp(cropped).metadata();
  const left = Math.max(0, (t.info.trimOffsetLeft ? -t.info.trimOffsetLeft : 0) - MARGIN);
  const top = Math.max(0, (t.info.trimOffsetTop ? -t.info.trimOffsetTop : 0) - MARGIN);
  const width = Math.min(ci.width - left, t.info.width + MARGIN * 2);
  const height = Math.min(ci.height - top, t.info.height + MARGIN * 2);
  return sharp(cropped).extract({ left, top, width, height }).png().toBuffer();
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const edits = [];
  /*
   * 同一個題庫檔會被好幾個 job 用到（medlab 就有三題）。一定要共用同一份
   * 解析結果 —— 各自讀一份的話，三份 raw 互不相干，最後只有最後一個 job 的
   * 那一份被寫回去，前兩題的改動安靜消失（第一版就是這樣，106020 與
   * 107020 的 images 沒換到）。
   */
  const banks = new Map();
  const loadBank = (f) => {
    if (!banks.has(f)) banks.set(f, JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')));
    return banks.get(f);
  };

  for (const job of JOBS) {
    if (ONLY && !job.tag.includes(ONLY)) continue;
    const raw = loadBank(job.file);
    const arr = Array.isArray(raw) ? raw : raw.questions;
    const sibs = arr.filter((q) => String(q.exam_code) === job.code && q.subject === job.subject);
    const q = sibs.find((x) => Number(x.number) === job.number);
    if (!q) { console.log(`SKIP ${job.tag} 題庫找不到這題`); continue; }

    /*
     * 不是考選部的卷（大考中心、郵局）就不經過 identifyPaper —— 那是考選部的
     * postback 流程。這些 job 直接帶 pdf 路徑，走各自爬蟲的快取。
     */
    let buf, hitTxt = '';
    if (job.pdf) {
      const pp = path.join(DIR, job.pdf);
      if (!fs.existsSync(pp)) { console.log(`SKIP ${job.tag} 找不到 ${job.pdf}，先跑 scrape-ceec.js 把卷抓下來`); continue; }
      buf = fs.readFileSync(pp);
      hitTxt = '（直接給卷）';
    } else {
      const paper = await identifyPaper({ exam: job.exam, code: job.code, subject: job.subject, siblings: sibs, broken: [q] });
      if (!paper) { console.log(`SKIP ${job.tag} 認不出原卷`); continue; }
      buf = paper.buf;
      hitTxt = `命中率 ${(paper.hit * 100).toFixed(0)}%`;
    }

    /*
     * 一題可以有好幾張圖：dental2 113090 卷三 #25 的五個臨床狀況是五張分開
     * 印的照片，各自左邊配一個圈號（①~⑤），而且 ① 在上一頁的頁底。
     * 這種的用 bands: [...]，每一段切一張，題庫的 images 依序換成這幾張。
     */
    const bands = job.bands || [{ page: job.page, y0: job.y0, y1: job.y1, x0: job.x0, x1: job.x1 }];
    const pngs = [];
    for (const band of bands) pngs.push(await renderBand(buf, band));
    const sizes = [];
    for (let i = 0; i < pngs.length; i++) {
      const m = await sharp(pngs[i]).metadata();
      sizes.push(`${m.width}×${m.height}`);
      fs.writeFileSync(path.join(OUT_DIR, job.tag + (pngs.length > 1 ? `_${i + 1}` : '') + '.png'), pngs[i]);
    }
    console.log(`CROP ${job.tag}  ${hitTxt}  ${sizes.join(' ')}  舊圖 ${(q.images || []).length} 張`);
    edits.push({ job, q, raw, pngs });
  }

  if (!APPLY) { console.log(`\n切了 ${edits.length} 張到 _tmp/recrop/（dry-run，加 --apply 才會換掉題庫的圖）`); return; }

  const byFile = new Map();
  for (const e of edits) {
    const rels = [];
    for (let i = 0; i < e.pngs.length; i++) {
      const rel = `/question-images/${e.job.tag}_fig${e.pngs.length > 1 ? i + 1 : ''}.webp`;
      await sharp(e.pngs[i]).webp({ quality: 92 }).toFile(path.join(IMG_DIR, path.basename(rel)));
      rels.push(rel);
    }
    const old = e.q.images || [];
    e.q.images = rels;
    console.log(`→ ${e.job.tag}: ${old.length} 張 → ${rels.join(' ')}`);
    byFile.set(e.job.file, e.raw);
  }
  for (const [f, raw] of byFile) {
    atomicWriteJson(path.join(DIR, f), raw);
    console.log(`→ ${f} 寫回`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
