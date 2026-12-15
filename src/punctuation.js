'use strict';
/**
 * 全形標點對照。
 * 注音模式下 , . / ; - 等鍵是注音符號，所以標點改用 Shift 組合（與小麥注音、微軟注音相同）。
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

module.exports = { Punctuator, ZHUYIN, LETTER_BASED };
