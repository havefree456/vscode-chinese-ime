'use strict';
/**
 * 注音輸入（標準／大千鍵盤排列），整句智慧選字，操作方式比照微軟注音
 *
 *  1ㄅ 2ㄉ 3ˇ 4ˋ 5ㄓ 6ˊ 7˙ 8ㄚ 9ㄞ 0ㄢ -ㄦ
 *  qㄆ wㄊ eㄍ rㄐ tㄔ yㄗ uㄧ iㄛ oㄟ pㄣ
 *  aㄇ sㄋ dㄎ fㄑ gㄕ hㄘ jㄨ kㄜ lㄠ ;ㄤ
 *  zㄈ xㄌ cㄏ vㄒ bㄖ nㄙ mㄩ ,ㄝ .ㄡ /ㄥ
 *  空白鍵：一聲
 *
 * 組字區：
 *   ↓ 或 空白鍵（沒有注音符號時）  開啟候選字視窗
 *   ↑                         不開視窗，直接換成下一個候選字
 *   ← → Home End              移動游標；候選字是游標後面那個字（游標在最後時為最後一個字）
 *   Enter                     送出；Esc 清除整個組字區
 * 候選字視窗：
 *   ↓ ↑ 移動、空白鍵／PageDown 下一頁、PageUp 上一頁、Tab 或 → 展開成表格、
 *   數字鍵或 Enter 選字（選字後游標移到下一個字）、Esc 關閉；最後一個候選是注音本身
 * 關聯詞（設定開啟時）：選字後顯示接續的詞，Shift + 數字選取、空白鍵下一頁
 *
 * 組字區中的數字、英文、符號（比照微軟注音）：
 *   組字區有內容時，數字鍵盤的數字、符號、切換成英文後打的英文依序放進組字區（游標處），
 *   按 Enter 才一起送出；放進去時，沒打完的注音直接刪除。組字區空的時候直接輸入。
 */

const { walk, applyPreference, topEntry } = require('../dictionary');
const { CandidateList, lastCharOf } = require('../candidates');
const { Punctuator } = require('../punctuation');

const LAYOUT = {
  1: 'ㄅ', q: 'ㄆ', a: 'ㄇ', z: 'ㄈ',
  2: 'ㄉ', w: 'ㄊ', s: 'ㄋ', x: 'ㄌ',
  e: 'ㄍ', d: 'ㄎ', c: 'ㄏ',
  r: 'ㄐ', f: 'ㄑ', v: 'ㄒ',
  5: 'ㄓ', t: 'ㄔ', g: 'ㄕ', b: 'ㄖ',
  y: 'ㄗ', h: 'ㄘ', n: 'ㄙ',
  u: 'ㄧ', j: 'ㄨ', m: 'ㄩ',
  8: 'ㄚ', i: 'ㄛ', k: 'ㄜ', ',': 'ㄝ',
  9: 'ㄞ', o: 'ㄟ', l: 'ㄠ', '.': 'ㄡ',
  0: 'ㄢ', p: 'ㄣ', ';': 'ㄤ', '/': 'ㄥ',
  '-': 'ㄦ',
};
const TONES = { 6: 'ˊ', 3: 'ˇ', 4: 'ˋ', 7: '˙' };
const INITIALS = 'ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙ';
const MEDIALS = 'ㄧㄨㄩ';
const MAX_SPAN = 8;
const SHIFT_DIGITS = '!@#$%^&*('; // 美式鍵盤的 Shift+1 … Shift+9
const LIT = '\x1f'; // 組字區中原樣輸出的字元（數字、英文、符號）：以 LIT + 字元存放在 syllables 中

const isLiteral = (syllable) => syllable.startsWith(LIT);
const identity = (t) => t;

class ZhuyinScheme {
  /**
   * @param {import('../dictionary').BopomofoDictionary} dict
   * @param {import('../dictionary').UserModel} user
   * @param {{pageSize:number, fullWidth:boolean, maxSyllables:number, associated?:boolean}} options
   */
  constructor(dict, user, options) {
    this.dict = dict;
    this.user = user;
    this.options = options;
    this.punct = new Punctuator('zhuyin');
    this.reset();
  }

  get id() {
    return 'zhuyin';
  }

  reset() {
    this.syllables = [];
    this.cursor = 0;
    this.pins = []; // [{start, end, text, learn}]：learn 為延後學習的 key（↑ 換字用）
    this.partial = { i: '', m: '', f: '' };
    this.cand = null; // 轉換候選字視窗
    this.assoc = null; // 關聯詞視窗
  }

  partialText() {
    return this.partial.i + this.partial.m + this.partial.f;
  }

  isComposing() {
    return this.syllables.length > 0 || this.partialText() !== '';
  }

  hasWindow() {
    return this.cand !== null || this.assoc !== null;
  }

  handle(input) {
    return input.kind === 'char' ? this._char(input.ch, input.lastChar) : this._key(input.name);
  }

  // -------------------------------------------------------------------------
  _char(ch, lastChar) {
    // 中文模式只輸入中文：大寫字母（Caps Lock 或 Shift）一律當成小寫的注音鍵
    if (/^[A-Z]$/.test(ch)) ch = ch.toLowerCase();

    if (this.assoc) {
      const k = SHIFT_DIGITS.indexOf(ch);
      if (k >= 0) {
        const item = this.assoc.pick(k);
        if (item) this._selectAssoc(item);
        return {};
      }
      if (ch === ' ') {
        this.assoc.nextPage();
        return {};
      }
      this.assoc = null; // 其他按鍵：關閉關聯詞並照常處理
    }

    if (this.cand) {
      if (/^[1-9]$/.test(ch)) {
        const item = this.cand.pick(Number(ch) - 1);
        if (item) this._select(item);
        return {};
      }
      if (ch === ' ') {
        this.cand.nextPage();
        return {};
      }
      this.cand = null; // 其他按鍵：關閉候選窗並照常處理
    }

    const comp = LAYOUT[ch];
    if (comp) {
      if (INITIALS.includes(comp)) this.partial.i = comp;
      else if (MEDIALS.includes(comp)) this.partial.m = comp;
      else this.partial.f = comp;
      return {};
    }

    if (ch === ' ' || TONES[ch]) {
      const p = this.partialText();
      if (p) return this._completeSyllable(p + (ch === ' ' ? '' : TONES[ch]));
      if (ch === ' ') {
        if (this.syllables.length) {
          this._openCandidates();
          // 游標處是數字、英文等沒有候選字的字元：當成空白放進組字區
          if (!this.cand) return this.insertLiteral(' ');
          return {};
        }
        return { commit: ' ' };
      }
      return { bell: '請先輸入注音符號（要輸入數字請用數字鍵盤，或按兩下 Shift 切換英文）' };
    }

    // 其他字元（標點、符號）：沒打完的注音刪除；組字區有內容時依序放進組字區，否則直接輸入
    this.discardPartial();
    const composing = this.syllables.length > 0;
    const prev = composing ? lastCharOf(this._splitText().before) : '';
    const punct = this.options.fullWidth ? this.punct.convert(ch, prev || lastChar) : null;
    const sym = punct || ch;
    return composing ? this.insertLiteral(sym) : { commit: sym };
  }

  _key(name) {
    if (!this.isComposing()) return { passthrough: true };

    if (this.assoc) {
      if (name === 'Escape') {
        this.assoc = null;
        return {};
      }
      if (name === 'PageDown') {
        this.assoc.nextPage();
        return {};
      }
      if (name === 'PageUp') {
        this.assoc.prevPage();
        return {};
      }
      this.assoc = null;
    }

    const c = this.cand;
    if (c) {
      switch (name) {
        case 'Down':
          if (c.expanded) c.moveRow(1);
          else c.move(1);
          return {};
        case 'Up':
          if (c.expanded) c.moveRow(-1);
          else c.move(-1);
          return {};
        case 'Right':
        case 'Tab':
          if (c.expanded) c.move(1);
          else c.expanded = true;
          return {};
        case 'Left':
          if (c.expanded) c.move(-1);
          else c.prevPage();
          return {};
        case 'PageDown':
          c.nextPage();
          return {};
        case 'PageUp':
          c.prevPage();
          return {};
        case 'Enter': {
          const item = c.current();
          if (item) this._select(item);
          return {};
        }
        case 'Escape':
        case 'Backspace':
          this.cand = null;
          return {};
        default:
          this.cand = null;
          return this._key(name);
      }
    }

    const p = this.partialText();
    const n = this.syllables.length;
    switch (name) {
      case 'Backspace':
        if (p) {
          if (this.partial.f) this.partial.f = '';
          else if (this.partial.m) this.partial.m = '';
          else this.partial.i = '';
        } else if (this.cursor > 0) {
          this._removeAt(this.cursor - 1);
          this.cursor--;
        }
        return {};
      case 'Delete':
        if (!p && this.cursor < n) this._removeAt(this.cursor);
        return {};
      case 'Left':
        if (p) return { bell: '請先完成目前的注音' };
        if (this.cursor > 0) this.cursor--;
        return {};
      case 'Right':
        if (p) return { bell: '請先完成目前的注音' };
        if (this.cursor < n) this.cursor++;
        return {};
      case 'Home':
        if (!p) this.cursor = 0;
        return {};
      case 'End':
        if (!p) this.cursor = n;
        return {};
      case 'Down':
        if (!p && n) this._openCandidates();
        return {};
      case 'Up':
        if (!p && n) this._cycleCandidate();
        return {};
      case 'Enter':
        return { commit: this.flush() };
      case 'Escape':
        this.reset(); // 微軟注音：Esc 清除整個組字區
        return {};
      case 'Tab':
        return { commit: this.flush(), passthrough: true };
      default:
        return {};
    }
  }

  // -------------------------------------------------------------------------
  _completeSyllable(reading) {
    if (!this.dict.has(reading)) return { bell: `查無此讀音：${reading}` };
    this._insertAt(this.cursor, reading);
    this.cursor++;
    this.partial = { i: '', m: '', f: '' };
    return this._checkLimit();
  }

  /**
   * 把數字、英文、符號依序放進組字區（游標處），按 Enter 才送出；沒打完的注音直接刪除（比照微軟注音）。
   * 全形模式由 options.width 轉換。回傳 {commit?}：組字區太長時自動送出最前面的詞。
   */
  insertLiteral(text) {
    this.discardPartial();
    const width = this.options.width || identity;
    let commit = '';
    for (const ch of width(text)) {
      this._insertAt(this.cursor, LIT + ch);
      this.cursor++;
      commit += this._checkLimit().commit || '';
    }
    return commit ? { commit } : {};
  }

  /** 刪除沒打完的注音（並關閉候選字、關聯詞視窗） */
  discardPartial() {
    this.partial = { i: '', m: '', f: '' };
    this.cand = null;
    this.assoc = null;
  }

  /** 切換成英文：刪除沒打完的注音，已組好的字留在組字區 */
  leaveChinese() {
    this.discardPartial();
  }

  /** 組字區太長時，自動送出最前面的詞 */
  _checkLimit() {
    const max = Math.max(4, this.options.maxSyllables | 0);
    if (this.syllables.length > max) {
      const first = this._walk()[0];
      const k = first.end;
      this._learnPins((p) => p.end <= k);
      this.syllables.splice(0, k);
      this.pins = this.pins
        .filter((p) => p.start >= k)
        .map((p) => ({ ...p, start: p.start - k, end: p.end - k }));
      this.cursor = Math.max(0, this.cursor - k);
      return { commit: first.text };
    }
    return {};
  }

  _insertAt(k, reading) {
    this.syllables.splice(k, 0, reading);
    this.pins = this.pins
      .filter((p) => !(p.start < k && k < p.end))
      .map((p) => (p.start >= k ? { ...p, start: p.start + 1, end: p.end + 1 } : p));
  }

  _removeAt(k) {
    this.syllables.splice(k, 1);
    this.pins = this.pins
      .filter((p) => !(p.start <= k && k < p.end))
      .map((p) => (p.start > k ? { ...p, start: p.start - 1, end: p.end - 1 } : p));
  }

  _prefKey(key) {
    return 'zhuyin:' + key;
  }

  _lookup(i, j) {
    if (this._hasLiteral(i, j)) return j - i === 1 ? { text: this.syllables[i].slice(LIT.length), score: 0 } : null;
    for (const p of this.pins) {
      if (p.start === i && p.end === j) return { text: p.text, score: 0 };
      if (p.start < j && i < p.end) return null;
    }
    const key = this.syllables.slice(i, j).join('-');
    const entries = this.dict.get(key);
    if (!entries.length) return j - i === 1 ? { text: key, score: -100 } : null;
    return topEntry(entries, this.user.preferred(this._prefKey(key)));
  }

  _walk() {
    return walk(this.syllables.length, (i, j) => this._lookup(i, j), MAX_SPAN) || [];
  }

  _hasLiteral(i, j) {
    for (let k = i; k < j; k++) if (isLiteral(this.syllables[k])) return true;
    return false;
  }

  /** 候選字的目標：游標後面那個字；游標在最後時為最後一個字 */
  _target() {
    const n = this.syllables.length;
    return this.cursor < n ? this.cursor : n - 1;
  }

  _candidateItems() {
    const n = this.syllables.length;
    if (!n) return [];
    const spans = [];
    if (this.cursor < n) {
      // 游標在中間：從游標開始的詞（長的在前）
      const s = this.cursor;
      for (let len = Math.min(MAX_SPAN, n - s); len >= 1; len--) spans.push([s, s + len]);
    } else {
      // 游標在最後：以最後一個字結尾的詞（長的在前）
      for (let len = Math.min(MAX_SPAN, n); len >= 1; len--) spans.push([n - len, n]);
    }
    const items = [];
    for (const [s, e] of spans) {
      if (this._hasLiteral(s, e)) continue; // 數字、英文沒有候選字
      const key = this.syllables.slice(s, e).join('-');
      const entries = applyPreference(this.dict.get(key), this.user.preferred(this._prefKey(key)));
      for (const en of entries) items.push({ text: en.text, start: s, end: e, key });
    }
    // 最後一個候選字：注音本身
    const t = this._target();
    const reading = this.syllables[t];
    if (isLiteral(reading)) return items;
    if (!items.some((i) => i.text === reading && i.end - i.start === 1)) {
      items.push({ text: reading, start: t, end: t + 1, key: reading, reading: true });
    }
    return items;
  }

  _openCandidates() {
    const items = this._candidateItems();
    this.cand = items.length ? new CandidateList(items, this.options.pageSize) : null;
  }

  _replacePin(start, end, text, learn = null) {
    this.pins = this.pins.filter((p) => !(p.start < end && start < p.end));
    this.pins.push({ start, end, text, learn });
  }

  /** 從候選窗選字 */
  _select(item, advance = true) {
    this._replacePin(item.start, item.end, item.text);
    if (!item.reading) this.user.pick(this._prefKey(item.key), item.text);
    this.cand = null;
    if (advance && this.cursor < this.syllables.length) this.cursor = item.end; // 選字後游標移到所選字詞後面
    if (this.options.associated && !item.reading && item.end === this.syllables.length) this._openAssoc(item);
  }

  /** 表格檢視（清單）選取第 index 個候選字 */
  selectAt(index) {
    const item = this.cand && this.cand.items[index];
    if (item) this._select(item);
    return {};
  }

  /** ↑：不開候選窗，直接換成下一個候選字 */
  _cycleCandidate() {
    const items = this._candidateItems();
    if (!items.length) return;
    const segs = this._walk();
    const t = this._target();
    const current = segs.find((seg) => seg.start <= t && t < seg.end);
    let idx = -1;
    if (current) idx = items.findIndex((it) => it.start === current.start && it.end === current.end && it.text === current.text);
    let next = items[(idx + 1) % items.length];
    if (idx === -1) {
      // 游標位於多字詞內部時，從候選清單挑出第一個會改變畫面的項目
      const pos = [];
      for (const seg of segs) {
        const chars = [...seg.text];
        if (chars.length === seg.end - seg.start) {
          for (let k = 0; k < chars.length; k++) pos[seg.start + k] = chars[k];
        }
      }
      const diff = items.find((it) => pos.slice(it.start, it.end).join('') !== it.text);
      if (diff) next = diff;
    }
    // 連按 ↑ 會經過很多候選字，送出時才學習最後選定的字
    this._replacePin(next.start, next.end, next.text, next.reading ? null : this._prefKey(next.key));
  }

  _openAssoc(item) {
    const nSel = item.end - item.start;
    const items = this.dict.associated(item.text, item.key).map(([phrase, key]) => ({
      text: phrase.slice(item.text.length),
      phrase,
      key,
      start: item.start,
      selEnd: item.end,
      rest: key.split('-').slice(nSel),
    }));
    this.assoc = items.length ? new CandidateList(items, this.options.pageSize, 'assoc') : null;
  }

  _selectAssoc(item) {
    const { start, selEnd, rest } = item;
    rest.forEach((syl, k) => this._insertAt(selEnd + k, syl));
    this._replacePin(start, selEnd + rest.length, item.phrase);
    this.user.pick(this._prefKey(item.key), item.phrase);
    if (this.cursor >= selEnd) this.cursor += rest.length;
    this.assoc = null;
  }

  _learnPins(predicate = () => true) {
    for (const p of this.pins) if (p.learn && predicate(p)) this.user.pick(p.learn, p.text);
  }

  _splitText() {
    const segs = this._walk();
    const c = this.cursor;
    let before = '';
    let after = '';
    for (const s of segs) {
      if (s.end <= c) before += s.text;
      else if (s.start >= c) after += s.text;
      else {
        // 游標落在詞中間：依字數切開
        const chars = [...s.text];
        if (chars.length === s.end - s.start) {
          before += chars.slice(0, c - s.start).join('');
          after += chars.slice(c - s.start).join('');
        } else before += s.text;
      }
    }
    return { before, partial: this.partialText(), after };
  }

  /** 送出目前組字結果（整句轉換），並清空組字區 */
  flush() {
    const { before, partial, after } = this._splitText();
    this._learnPins();
    this.reset();
    return before + partial + after;
  }

  view() {
    const { before, partial, after } = this._splitText();
    const win = this.cand || this.assoc;
    return {
      preedit: before + partial + after,
      caret: this.cursor === this.syllables.length ? null : (before + partial).length,
      candidates: win ? win.view() : null,
    };
  }
}

module.exports = { ZhuyinScheme, LAYOUT, TONES };
