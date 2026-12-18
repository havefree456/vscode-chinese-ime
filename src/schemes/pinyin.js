'use strict';
/**
 * 拼音輸入（無聲調，輸出繁體），支援整句轉換、分段選字、聲母簡拼（例如 zgr → 中國人）
 *
 *  a–z      拼音（ü 可用 v 代替，例如 lv、nve）
 *  '        音節分隔（例如 xi'an）
 *  空白鍵    選擇反白的候選字
 *  1–9      選擇候選字
 *  - =      上一頁／下一頁
 *  Enter    送出轉換後的中文
 */

const { walk, applyPreference } = require('../dictionary');
const { CandidateList, lastCharOf } = require('../candidates');
const { Punctuator } = require('../punctuation');

const MAX_SPAN = 8;
const MAX_COMBOS = 3000;
const MAX_ITEMS = 600;

class PinyinScheme {
  /**
   * @param {import('../dictionary').BopomofoDictionary} dict
   * @param {import('../dictionary').PinyinTable} table
   * @param {import('../dictionary').UserModel} user
   * @param {{pageSize:number, fullWidth:boolean}} options
   */
  constructor(dict, table, user, options) {
    this.dict = dict;
    this.table = table;
    this.user = user;
    this.options = options;
    this.punct = new Punctuator('letters');
    this.reset();
  }

  get id() {
    return 'pinyin';
  }

  reset() {
    this.raw = '';
    this.parts = [];
    this.segs = [];
    this.cand = null;
    this._cache = new Map();
  }

  isComposing() {
    return this.raw.length > 0 || this.parts.length > 0;
  }

  handle(input) {
    return input.kind === 'char' ? this._char(input.ch, input.lastChar) : this._key(input.name);
  }

  // -------------------------------------------------------------------------
  _char(ch, lastChar) {
    // 中文模式只輸入中文：大寫字母（Caps Lock 或 Shift）一律當成小寫的拼音
    if (/^[A-Z]$/.test(ch)) ch = ch.toLowerCase();
    if (/^[a-z]$/.test(ch)) {
      const next = this.raw + ch;
      // 不接受組不成拼音的字母（例如以 i、u、v 開頭），避免把英文字母當成結果送出
      if (this.table.segment(next).some((s) => s.kind === 'raw')) {
        return { bell: `「${next.replace(/'/g, '')}」不是有效的拼音` };
      }
      this.raw = next;
      this._refresh();
      return {};
    }

    if (this.isComposing()) {
      if (ch === "'") {
        if (!this.raw.endsWith("'")) this.raw += "'";
        this._refresh();
        return {};
      }
      if (/^[1-9]$/.test(ch)) {
        const item = this.cand && this.cand.pick(Number(ch) - 1);
        return item ? this._select(item) : {};
      }
      if (ch === ' ') {
        const item = this.cand && this.cand.current();
        return item ? this._select(item) : { commit: this.flush() };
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
        if (this.raw) this.raw = this.raw.slice(0, -1);
        if (!this.raw && this.parts.length) this.raw = this.parts.pop().raw;
        if (!this.raw && !this.parts.length) this.reset();
        else this._refresh();
        return {};
      case 'Enter':
        // 中文模式只輸入中文：Enter 送出轉換後的中文（不再送出英文字母）
        return { commit: this.flush() };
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

  // -------------------------------------------------------------------------
  _refresh() {
    this._cache = new Map();
    this.segs = this.table.segment(this.raw);
    this.cand = this.segs.length ? new CandidateList(this._buildCandidates(), this.options.pageSize) : null;
  }

  _prefKey(i, j) {
    const segs = this.segs.slice(i, j);
    if (segs.some((s) => s.kind !== 'full')) return null;
    return 'pinyin:' + segs.map((s) => s.text).join("'");
  }

  /** 第 i 到 j 個音節所有可能的詞（分數高到低） */
  _spanEntries(i, j) {
    const ck = i + ',' + j;
    if (this._cache.has(ck)) return this._cache.get(ck);
    const segs = this.segs.slice(i, j);
    let result = [];
    if (segs.some((s) => s.kind === 'raw')) {
      if (j - i === 1) result = [{ text: segs[0].text, score: -100 }];
    } else {
      const merged = new Map();
      const addAll = (entries) => {
        for (const e of entries) {
          const old = merged.get(e.text);
          if (old === undefined || e.score > old) merged.set(e.text, e.score);
        }
      };
      let combos = 1;
      for (const s of segs) combos *= s.options.length;
      if (combos <= MAX_COMBOS) {
        // 組合數少：直接列舉所有注音組合查表
        const rec = (k, key) => {
          if (k === segs.length) return addAll(this.dict.getToneless(key));
          for (const o of segs[k].options) rec(k + 1, k === 0 ? o : key + '-' + o);
        };
        rec(0, '');
      } else {
        // 組合數多（簡拼）：依第一個音節取出候選詞，再逐一比對其餘音節
        const sets = segs.map((s) => new Set(s.options));
        const len = segs.length;
        for (const first of segs[0].options) {
          for (const tk of this.dict.getTonelessByFirst(first)) {
            // 先用 '-' 的數量快速篩掉長度不符的讀音
            let dashes = 0;
            for (let p = tk.indexOf('-'); p >= 0 && dashes < len; p = tk.indexOf('-', p + 1)) dashes++;
            if (dashes !== len - 1) continue;
            const syls = tk.split('-');
            let ok = true;
            for (let k = 1; k < len && ok; k++) ok = sets[k].has(syls[k]);
            if (ok) addAll(this.dict.getToneless(tk));
          }
        }
      }
      for (const [text, score] of merged) result.push({ text, score });
      result.sort((a, b) => b.score - a.score);
      const pk = this._prefKey(i, j);
      if (pk) result = applyPreference(result, this.user.preferred(pk));
    }
    this._cache.set(ck, result);
    return result;
  }

  _lookupTop(i, j) {
    const list = this._spanEntries(i, j);
    if (!list.length) return null;
    // 學過的詞會被排在最前面；以最高分參與整句計算
    let max = -Infinity;
    for (const e of list) if (e.score > max) max = e.score;
    return list[0].score === max ? list[0] : { text: list[0].text, score: max };
  }

  _sentence(n, start = 0) {
    const segs = walk(n - start, (i, j) => this._lookupTop(start + i, start + j), MAX_SPAN);
    return segs ? segs.map((s) => s.text).join('') : null;
  }

  _buildCandidates() {
    const n = this.segs.length;
    const items = [];
    const seen = new Set();
    const add = (text, count, inDict = true) => {
      const k = count + '|' + text;
      if (seen.has(k)) return;
      seen.add(k);
      items.push({ text, count, inDict });
    };
    if (n >= 2) {
      const s = this._sentence(n);
      if (s) {
        const direct = n <= MAX_SPAN && this._spanEntries(0, n).some((e) => e.text === s);
        add(s, n, direct);
      }
    }
    for (let len = Math.min(n, MAX_SPAN); len >= 1 && items.length < MAX_ITEMS; len--) {
      for (const e of this._spanEntries(0, len)) {
        add(e.text, len, true);
        if (items.length >= MAX_ITEMS) break;
      }
    }
    return items;
  }

  _select(item) {
    let end = this.segs[item.count - 1].end;
    while (this.raw[end] === "'") end++;
    const pk = item.inDict && item.count <= MAX_SPAN ? this._prefKey(0, item.count) : null;
    if (pk) this.user.pick(pk, item.text);
    this.parts.push({ text: item.text, raw: this.raw.slice(0, end) });
    this.raw = this.raw.slice(end);
    if (!this.raw) {
      const out = this.parts.map((p) => p.text).join('');
      this.reset();
      return { commit: out };
    }
    this._refresh();
    return {};
  }

  /** 送出整句轉換結果（採納目前反白的候選項目，其餘音節繼續轉換） */
  flush() {
    let out = this.parts.map((p) => p.text).join('');
    const n = this.segs.length;
    if (n > 0) {
      const item = this.cand && this.cand.current();
      if (item) {
        const pk = item.inDict && item.count <= MAX_SPAN ? this._prefKey(0, item.count) : null;
        if (pk) this.user.pick(pk, item.text);
        out += item.text;
        if (item.count < n) {
          out += this._sentence(n, item.count) || this.raw.slice(this.segs[item.count].start);
        }
      } else {
        out += this._sentence(n) || this.raw;
      }
    }
    this.reset();
    return out;
  }

  /** 送出已選的中文 + 尚未轉換的英文字母 */
  flushRaw() {
    const out = this.parts.map((p) => p.text).join('') + this.raw;
    this.reset();
    return out;
  }

  view() {
    let pre = this.parts.map((p) => p.text).join('') + this.segs.map((s) => s.text).join("'");
    if (this.raw.endsWith("'")) pre += "'";
    return {
      preedit: pre,
      caret: null,
      candidates: this.cand && this.cand.length ? this.cand.view() : null,
    };
  }
}

module.exports = { PinyinScheme };
