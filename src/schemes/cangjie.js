'use strict';
/**
 * 倉頡輸入（字碼來源：Unicode Unihan kCangjie），依常用度排序
 *
 *  a日 b月 c金 d木 e水 f火 g土 h竹 i戈 j十 k大 l中 m一
 *  n弓 o人 p心 q手 r口 s尸 t廿 u山 v女 w田 x難 y卜 z重
 *
 *  最多五碼；* 為萬用字元（例如 a*r）
 *  空白鍵 / Enter：選擇反白的候選字；1–9：選字；- =：翻頁
 */

const { applyPreference } = require('../dictionary');
const { CandidateList, lastCharOf } = require('../candidates');
const { Punctuator } = require('../punctuation');

const RADICALS = '日月金木水火土竹戈十大中一弓人心手口尸廿山女田難卜重';
const MAX_CODE = 5;
const MAX_PREFIX = 100;

class CangjieScheme {
  /**
   * @param {import('../dictionary').CangjieDictionary} dict
   * @param {import('../dictionary').UserModel} user
   * @param {{pageSize:number, fullWidth:boolean}} options
   */
  constructor(dict, user, options) {
    this.dict = dict;
    this.user = user;
    this.options = options;
    this.punct = new Punctuator('letters');
    this.reset();
  }

  get id() {
    return 'cangjie';
  }

  reset() {
    this.code = '';
    this.cand = null;
  }

  isComposing() {
    return this.code.length > 0;
  }

  handle(input) {
    return input.kind === 'char' ? this._char(input.ch, input.lastChar) : this._key(input.name);
  }

  _char(ch, lastChar) {
    // 中文模式只輸入中文：大寫字母（Caps Lock 或 Shift）一律當成小寫的倉頡碼
    if (/^[A-Z]$/.test(ch)) ch = ch.toLowerCase();
    if (/^[a-z]$/.test(ch)) {
      if (this.code.replace(/\*/g, '').length >= MAX_CODE) return { bell: '倉頡碼最多五碼' };
      this.code += ch;
      this._refresh();
      return {};
    }
    if (this.isComposing()) {
      if (ch === '*') {
        if (!this.code.endsWith('*')) this.code += '*';
        this._refresh();
        return {};
      }
      if (/^[1-9]$/.test(ch)) {
        const item = this.cand && this.cand.pick(Number(ch) - 1);
        return item ? this._select(item) : {};
      }
      if (ch === ' ') {
        const item = this.cand && this.cand.current();
        return item ? this._select(item) : { bell: '查無此字碼' };
      }
      if (ch === '-') {
        if (this.cand) this.cand.prevPage();
        return {};
      }
      if (ch === '=') {
        if (this.cand) this.cand.nextPage();
        return {};
      }
      if (ch === '0') return {};
      const pre = this.flush();
      const punct = this.options.fullWidth ? this.punct.convert(ch, lastCharOf(pre) || lastChar) : null;
      return { commit: pre + (punct || ch) };
    }
    const punct = this.options.fullWidth ? this.punct.convert(ch, lastChar) : null;
    return { commit: punct || ch };
  }

  _key(name) {
    if (!this.isComposing()) return { passthrough: true };
    switch (name) {
      case 'Backspace':
        this.code = this.code.slice(0, -1);
        if (this.code) this._refresh();
        else this.reset();
        return {};
      case 'Enter': {
        const item = this.cand && this.cand.current();
        if (item) return this._select(item);
        this.reset();
        return {};
      }
      case 'Escape':
        this.reset();
        return {};
      case 'Tab':
        return { commit: this.flush(), passthrough: true };
      // 與注音相同：↑↓ 移動反白，←→ 與 PageUp/PageDown 換頁
      case 'Up':
        if (this.cand) this.cand.move(-1);
        return {};
      case 'Down':
        if (this.cand) this.cand.move(1);
        return {};
      case 'Left':
      case 'PageUp':
        if (this.cand) this.cand.prevPage();
        return {};
      case 'Right':
      case 'PageDown':
        if (this.cand) this.cand.nextPage();
        return {};
      default:
        return {};
    }
  }

  hasWindow() {
    return !!(this.cand && this.cand.length);
  }

  /** 表格檢視（清單）選取第 index 個候選字 */
  selectAt(index) {
    const item = this.cand && this.cand.items[index];
    return item ? this._select(item) : {};
  }

  _lookup() {
    const code = this.code;
    if (code.includes('*')) return this.dict.wildcard(code).map((text) => ({ text }));
    const exact = applyPreference(
      this.dict.exact(code).map((text) => ({ text })),
      this.user.preferred('cangjie:' + code)
    );
    const more = code.length < MAX_CODE ? this.dict.prefix(code, MAX_PREFIX).map((text) => ({ text })) : [];
    return exact.concat(more.map((e) => ({ ...e, prefix: true })));
  }

  _refresh() {
    this.cand = new CandidateList(this._lookup(), this.options.pageSize);
  }

  _select(item) {
    if (!this.code.includes('*') && !item.prefix) this.user.pick('cangjie:' + this.code, item.text);
    this.reset();
    return { commit: item.text };
  }

  /** 送出反白的候選字（沒有候選字則捨棄） */
  flush() {
    const item = this.cand && this.cand.current();
    this.reset();
    return item ? item.text : '';
  }

  /** 數字等字元：倉頡選字後就送出，組字區只有字碼，所以先送出反白的字再輸入（查不到字的字碼捨棄） */
  insertLiteral(text) {
    const width = this.options.width || ((t) => t);
    return { commit: this.flush() + width(text) };
  }

  /** 切換成英文：刪除沒打完的倉頡碼 */
  leaveChinese() {
    this.reset();
  }

  view() {
    const pre = [...this.code].map((c) => (c === '*' ? '＊' : RADICALS[c.charCodeAt(0) - 97])).join('');
    return {
      preedit: pre,
      caret: null,
      candidates: this.cand && this.cand.length ? this.cand.view() : null,
    };
  }
}

module.exports = { CangjieScheme, RADICALS };
