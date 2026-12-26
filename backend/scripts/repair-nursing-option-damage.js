#!/usr/bin/env node
/**
 * repair-nursing-option-damage.js
 *
 * 修護理師題庫四題的選項破損（2026-12-22）。每筆都帶 expect（修前的值），
 * 只有當目前的值「完全等於 expect」時才套用 —— 重跑不會把後來的改進蓋回去
 * （見 feedback_fix_ledger_rerun）。
 *
 * 四種破損型態：
 *   116625 選項跨行被切成碎片，且原卷後兩個選項整個遺失（P > W > C / W > C > P）
 *   116682 「0.9%」與「生理食鹽水」跨行被當成兩格，後兩個選項遺失
 *   116781 數字「3」被甩到句尾（下標甩位的同族）
 *   117317 下一個題組的「情況：…」整段黏在選項 D 尾巴
 *
 * 原卷依據（_tmp/pdf-cache/）：
 *   nursing_104030_c109_s0501.pdf p.7  → #62
 *   nursing_104030_c109_s0502.pdf p.4  → #39
 *   nursing_104030_c109_s0503.pdf p.6  → #58
 *   100年 #35 依題幹自身的題組邊界判定（情況段屬第 36-37 題）
 *
 * 用法：node scripts/repair-nursing-option-damage.js [--apply]
 */

const fs = require('fs')
const path = require('path')
const { atomicWriteJson } = require('./lib/atomic-write')

const APPLY = process.argv.includes('--apply')
const FILE = path.join(__dirname, '..', 'questions-nursing.json')

const LEDGER = [
  {
    id: '116625',
    note: '104年 護理行政 #62：選項跨行碎片化，原卷四選項為 P>C=W / C=W>P / P>W>C / W>C>P',
    expect: { A: 'P > C = W', B: 'P > C', C: '= W', D: 'C = W > P' },
    fix: { A: 'P > C = W', B: 'C = W > P', C: 'P > W > C', D: 'W > C > P' },
    // 原答案 B 在修復後的選項集中仍指向「C = W > P」（能力與表現高於薪資 → 不滿與疏離），答案不動
    expectAnswer: 'B',
  },
  {
    id: '116682',
    note: '104年 內外科 #39：濃度與溶液名跨行被切成兩格，原卷為 0.9%/0.45% 生理食鹽水、5%/10% 葡萄糖水',
    expect: { A: '0.9% 生理食鹽水', B: '0.9%', C: '生理食鹽水', D: '5% 葡萄糖水' },
    fix: { A: '0.9% 生理食鹽水', B: '0.45% 生理食鹽水', C: '5% 葡萄糖水', D: '10% 葡萄糖水' },
    expectAnswer: 'A',
  },
  {
    id: '116781',
    note: '104年 產兒科 #58：原卷「3」獨立成行，解析時被甩到句尾',
    expect: { B: '歲以下兒童容易併發重症，需特別注意3' },
    fix: { B: '3 歲以下兒童容易併發重症，需特別注意' },
    expectAnswer: 'D',
  },
  {
    id: '117317',
    note: '100年 精神科 #35：第 36-37 題的「情況：」整段黏在選項 D 尾巴',
    expect: {
      D: '「張小姐，妳知道病房有規範，任何人都需要遵守，違反規範是不被接受的。」情況：王先生，45 歲，是一位患病多年的精神分裂症個案，因症狀惡化入院治療4 週，病情穩定後，院方通知其父母來辦出院，但父母不願帶王先生回家，希望他轉至慢性療養院長期收容。依此回答下列第36 題至第37 題。',
    },
    fix: { D: '「張小姐，妳知道病房有規範，任何人都需要遵守，違反規範是不被接受的。」' },
    expectAnswer: 'B',
  },
]

function main() {
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  const arr = Array.isArray(raw) ? raw : raw.questions
  if (!Array.isArray(arr)) throw new Error('questions-nursing.json 結構不符預期')

  let applied = 0
  let skipped = 0

  for (const entry of LEDGER) {
    const q = arr.find(x => String(x.id) === entry.id)
    if (!q) {
      console.log(`✗ ${entry.id} 找不到，跳過`)
      skipped++
      continue
    }
    if (!q.options) {
      console.log(`✗ ${entry.id} 沒有 options，跳過`)
      skipped++
      continue
    }

    // 閘門一：答案必須符合預期（確保題目沒被別的修復動過）
    if (entry.expectAnswer && String(q.answer) !== entry.expectAnswer) {
      console.log(`⚠ ${entry.id} 答案是 ${JSON.stringify(q.answer)}，不是預期的 "${entry.expectAnswer}"，跳過`)
      skipped++
      continue
    }

    // 閘門二：每一格目前的值必須「完全等於」修前的值
    const mismatched = Object.entries(entry.expect).filter(([k, v]) => q.options[k] !== v)
    if (mismatched.length) {
      console.log(`⚠ ${entry.id} 選項已與修前的值不同（${mismatched.map(([k]) => k).join(',')}），跳過不覆寫`)
      skipped++
      continue
    }

    for (const [k, v] of Object.entries(entry.fix)) q.options[k] = v
    console.log(`✓ ${entry.id} ${entry.note}`)
    for (const [k, v] of Object.entries(entry.fix)) console.log(`    ${k}: ${v}`)
    applied++
  }

  console.log(`\n套用 ${applied} 題｜跳過 ${skipped} 題`)

  if (!APPLY) {
    console.log('（dry-run，未寫檔。加 --apply 才會寫入）')
    return
  }
  if (applied === 0) {
    console.log('沒有要套用的變更，不寫檔。')
    return
  }
  atomicWriteJson(FILE, raw)
  console.log(`✓ 已寫入 ${FILE}`)
}

main()
