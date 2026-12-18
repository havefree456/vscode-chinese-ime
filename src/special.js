'use strict';
/**
 * ` 開頭的特殊輸入（與微軟注音相同）
 *
 *   ` + 符號鍵             → 對應的全形符號（例如 `, → ，）
 *   ` + U + 十六進位 + 空白  → Unicode 字元（例如 `U4e00 空白 → 一）
 *   ` + B + 四位十六進位     → Big5 字元（例如 `BA440 → 一）
 *   Backspace 刪除、Esc 取消
 */

const { symbolFullWidth } = require('./punctuation');

const HEX = /^[0-9a-fA-F]$/;

class SpecialInput {
  /** @param {(code: string) => string|null} big5Lookup 四位 Big5 碼 → 字元 */
  constructor(big5Lookup) {
    this.buf = null; // null：未啟用；否則為目前輸入（以 ` 開頭）
    this.big5Lookup = big5Lookup || (() => null);
  }

  get active() {
    return this.buf !== null;
  }

  start() {
    this.buf = '`';
  }

  cancel() {
    this.buf = null;
  }

  /** input: {kind:'char', ch} 或 {kind:'key', name}；回傳 {commit?, bell?} */
  handle(input) {
    if (!this.active) return {};
    if (input.kind === 'key') {
      if (input.name === 'Escape') this.cancel();
      else if (input.name === 'Backspace') this.buf = this.buf.slice(0, -1) || null;
      else if (input.name === 'Enter') {
        if (this.buf.startsWith('`U')) return this._finishUnicode();
        if (this.buf.startsWith('`B')) return { bell: 'Big5 碼需要四位十六進位數字（按 Esc 取消）' };
        this.cancel();
        return { commit: '`' };
      }
      return {};
    }
    const ch = input.ch;
    if (this.buf === '`') {
      if (ch === 'u' || ch === 'U') {
        this.buf = '`U';
        return {};
      }
      if (ch === 'b' || ch === 'B') {
        this.buf = '`B';
        return {};
      }
      this.cancel();
      if (ch === ' ') return { commit: '`' };
      return { commit: symbolFullWidth(ch) };
    }
    if (this.buf.startsWith('`U')) {
      if (ch === ' ') return this._finishUnicode();
      if (HEX.test(ch) && this.buf.length < 8) {
        this.buf += ch;
        return {};
      }
      return { bell: 'Unicode 碼只能輸入十六進位數字，按空白鍵送出' };
    }
    if (this.buf.startsWith('`B')) {
      if (HEX.test(ch)) {
        this.buf += ch;
        if (this.buf.length === 6) return this._finishBig5();
        return {};
      }
      return { bell: 'Big5 碼只能輸入四位十六進位數字' };
    }
    return {};
  }

  _finishUnicode() {
    const digits = this.buf.slice(2);
    this.cancel();
    const cp = parseInt(digits, 16);
    if (digits && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      return { commit: String.fromCodePoint(cp) };
    }
    return { bell: '不是有效的 Unicode 碼：' + (digits || '（空白）') };
  }

  _finishBig5() {
    const digits = this.buf.slice(2);
    this.cancel();
    const ch = this.big5Lookup(digits);
    return ch ? { commit: ch } : { bell: '不是有效的 Big5 碼：' + digits };
  }

  view() {
    return { preedit: this.buf || '', caret: null, candidates: null };
  }
}

/**
 * Big5 對照表：data/big5.txt 每行「首位元組（兩位十六進位）<TAB>157 個字元」，
 * 依序對應次位元組 40–7E、A1–FE；U+FFFD 代表未定義。
 */
class Big5Table {
  constructor(text) {
    this.rows = new Map();
    for (const line of text.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab > 0) this.rows.set(parseInt(line.slice(0, tab), 16), [...line.slice(tab + 1).replace(/\r$/, '')]);
    }
  }

  lookup(code) {
    if (!/^[0-9a-fA-F]{4}$/.test(code)) return null;
    const lead = parseInt(code.slice(0, 2), 16);
    const trail = parseInt(code.slice(2), 16);
    const row = this.rows.get(lead);
    let idx = -1;
    if (trail >= 0x40 && trail <= 0x7e) idx = trail - 0x40;
    else if (trail >= 0xa1 && trail <= 0xfe) idx = 63 + trail - 0xa1;
    const ch = row && idx >= 0 ? row[idx] : null;
    return ch && ch !== '�' ? ch : null;
  }
}

module.exports = { SpecialInput, Big5Table };
