'use strict';
/**
 * 注音輸入（標準／大千鍵盤排列），整句智慧選字
 *
 *  1ㄅ 2ㄉ 3ˇ 4ˋ 5ㄓ 6ˊ 7˙ 8ㄚ 9ㄞ 0ㄢ -ㄦ
 *  qㄆ wㄊ eㄍ rㄐ tㄔ yㄗ uㄧ iㄛ oㄟ pㄣ
 *  aㄇ sㄋ dㄎ fㄑ gㄕ hㄘ jㄨ kㄜ lㄠ ;ㄤ
 *  zㄈ xㄌ cㄏ vㄒ bㄖ nㄙ mㄩ ,ㄝ .ㄡ /ㄥ
 *  空白鍵：一聲
 */

const { walk, applyPreference, topEntry, cpLen } = require('../dictionary');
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

class ZhuyinScheme {
  /**
   * @param {import('../dictionary').BopomofoDictionary} dict
   * @param {import('../dictionary').UserModel} user
   * @param {{pageSize:number, fullWidth:boolean, maxSyllables:number}} options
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
    this.pins = [];
    this.partial = { i: '', m: '', f: '' };
    this.cand = null;
  }

  partialText() {
    return this.partial.i + this.partial.m + this.partial.f;
  }

  isComposing() {
    return this.syllables.length > 0 || this.partialText() !== '';
  }

  handle(input) {
    return input.kind === 'char' ? this._char(input.ch, input.lastChar) : this._key(input.name);
  }

  // -------------------------------------------------------------------------
  _char(ch, lastChar) {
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
          return {};
        }
        return { commit: ' ' };
      }
      return { bell: '請先輸入注音符號（要輸入數字請用數字鍵盤，或按 Shift+Space 切換英文）' };
    }

    // 其他字元（大寫英文、標點、符號）：先送出組字內容，再輸入該字元
    const pre = this.flush();
    const punct = this.options.fullWidth ? this.punct.convert(ch, lastCharOf(pre) || lastChar) : null;
    return { commit: pre + (punct || ch) };
  }

  _key(name) {
    if (!this.isComposing()) return { passthrough: true };

    if (this.cand) {
      switch (name) {
        case 'Left':
          this.cand.move(-1);
          return {};
        case 'Right':
          this.cand.move(1);
          return {};
        case 'Up':
        case 'PageUp':
          this.cand.prevPage();
          return {};
        case 'Down':
        case 'PageDown':
          this.cand.nextPage();
          return {};
        case 'Enter': {
          const item = this.cand.current();
          if (item) this._select(item);
          return {};
        }
        case 'Escape':
        case 'Backspace':
          this.cand = null;
          return {};
        default:
          this.cand = null;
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
      case 'Enter':
        return { commit: this.flush() };
      case 'Escape':
        if (p) this.partial = { i: '', m: '', f: '' };
        else this.reset();
        return {};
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

    // 組字區太長時，自動送出最前面的詞
    const max = Math.max(4, this.options.maxSyllables | 0);
    if (this.syllables.length > max) {
      const first = this._walk()[0];
      const k = first.end;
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

  _openCandidates() {
    const n = this.syllables.length;
    const e = Math.min(n, Math.max(this.cursor, 1));
    const items = [];
    for (let len = Math.min(MAX_SPAN, e); len >= 1; len--) {
      const s = e - len;
      const key = this.syllables.slice(s, e).join('-');
      const entries = applyPreference(this.dict.get(key), this.user.preferred(this._prefKey(key)));
      for (const en of entries) items.push({ text: en.text, start: s, end: e, key });
    }
    this.cand = items.length ? new CandidateList(items, this.options.pageSize) : null;
  }

  _select(item) {
    this.pins = this.pins.filter((p) => !(p.start < item.end && item.start < p.end));
    this.pins.push({ start: item.start, end: item.end, text: item.text });
    this.user.pick(this._prefKey(item.key), item.text);
    this.cand = null;
  }

  /** 送出目前組字結果（整句轉換），並清空組字區 */
  flush() {
    const text = this._walk().map((s) => s.text).join('') + this.partialText();
    this.reset();
    return text;
  }

  view() {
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
    const p = this.partialText();
    return {
      preedit: before + p + after,
      caret: c === this.syllables.length ? null : (before + p).length,
      candidates: this.cand ? this.cand.view() : null,
    };
  }
}

module.exports = { ZhuyinScheme, LAYOUT, TONES, cpLen };
