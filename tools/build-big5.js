#!/usr/bin/env node
/*
 * 產生 data/big5.txt（Big5 碼 → 字元對照，供 `B 特殊輸入使用）
 * 範圍：首位元組 A1–F9（標準 Big5 與微軟 CP950 的擴充），次位元組 40–7E、A1–FE。
 * 使用 Node.js 內建的 TextDecoder('big5')（需要完整 ICU，官方 Node.js 預設即有）。
 *
 * 用法：node tools/build-big5.js [輸出檔，預設 data/big5.txt]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const out = process.argv[2] || path.join(__dirname, '..', 'data', 'big5.txt');
const dec = new TextDecoder('big5');
const lines = [];
let count = 0;
for (let lead = 0xa1; lead <= 0xf9; lead++) {
  let row = '';
  for (const trail of [...Array(0x7f - 0x40).keys()].map((i) => 0x40 + i).concat([...Array(0xff - 0xa1).keys()].map((i) => 0xa1 + i))) {
    const s = dec.decode(Uint8Array.from([lead, trail]));
    // 只收單一 BMP 字元；其他（未定義或多個 code point）記為 U+FFFD
    const ok = s.length === 1 && s !== '�';
    row += ok ? s : '�';
    if (ok) count++;
  }
  lines.push(lead.toString(16).toUpperCase() + '\t' + row);
}
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(`已產生 ${out}：${count} 個字元`);
