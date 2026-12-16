'use strict';
/**
 * 全形標點與全形字元對照。
 * 注音模式下 , . / ; - 等鍵是注音符號，所以標點改用 Shift 組合（與微軟注音相同）。
 * Ctrl + 符號、` + 符號鍵會輸出對應的全形符號（微軟注音的行為）。
 */

const ZHUYIN = {
  '<': '，',
  '>': '。',
  '?': '？',
  ':': '：',
  '"': '；',
  "'": '、',
  '[': '「',
  ']': '」',
  '{': '『',
  '}': '』',
  '!': '！',
  '(': '（',
  ')': '）',
  '~': '～',
};

const LETTER_BASED = {
  ',': '，',
  '.': '。',
  '?': '？',
  '!': '！',
  ':': '：',
  ';': '；',
  '\\': '、',
  '[': '「',
  ']': '」',
  '{': '『',
  '}': '』',
  '(': '（',
  ')': '）',
  '<': '《',
  '>': '》',
  '~': '～',
};

/** Ctrl + 符號、` + 符號 → 全形符號；未列出的符號使用一般全形字元（U+FF01–FF5E） */
const SYMBOL_OVERRIDES = {
  "'": '、',
  ',': '，',
  '.': '。',
  ';': '；',
  '[': '「',
  ']': '」',
  '{': '『',
  '}': '』',
  '<': '《',
  '>': '》',
};

/** 一般全形轉換（全形模式用）：! – ~ → ！ – ～，空白 → 全形空白 */
function fullWidthChar(ch) {
  if (ch === ' ') return '　';
  const o = ch.length === 1 ? ch.charCodeAt(0) : 0;
  return o >= 0x21 && o <= 0x7e ? String.fromCharCode(o + 0xfee0) : ch;
}

function fullWidthText(text) {
  return text.replace(/[\x20-\x7e]/g, fullWidthChar);
}

/** Ctrl + 符號、` + 符號 對應的全形符號 */
function symbolFullWidth(ch) {
  return Object.prototype.hasOwnProperty.call(SYMBOL_OVERRIDES, ch) ? SYMBOL_OVERRIDES[ch] : fullWidthChar(ch);
}

class Punctuator {
  /** @param {'zhuyin'|'letters'} layout */
  constructor(layout) {
    this.table = layout === 'zhuyin' ? ZHUYIN : LETTER_BASED;
    this.quoteLayout = layout !== 'zhuyin';
    this.doubleOpen = false;
    this.singleOpen = false;
  }

  /**
   * 將按鍵轉為全形標點；不是標點則回傳 null。
   * lastChar：游標前一個已輸入的字元（用來判斷 3.14、1,000 這類數字）
   */
  convert(ch, lastChar) {
    if ((ch === '.' || ch === ',') && lastChar && /[0-9]/.test(lastChar)) return null;
    if (this.quoteLayout) {
      if (ch === '"') return (this.doubleOpen = !this.doubleOpen) ? '“' : '”';
      if (ch === "'") return (this.singleOpen = !this.singleOpen) ? '‘' : '’';
    }
    return Object.prototype.hasOwnProperty.call(this.table, ch) ? this.table[ch] : null;
  }
}

module.exports = { Punctuator, ZHUYIN, LETTER_BASED, fullWidthChar, fullWidthText, symbolFullWidth };
