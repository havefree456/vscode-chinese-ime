'use strict';
/**
 * 詞庫與整句轉換（不依賴 vscode，可單獨測試）
 */

const fs = require('fs');
const path = require('path');

const TONE_RE = /[ˊˇˋ˙]/g;
const EMPTY = Object.freeze([]);

/** 以 code point 計算字串長度 */
const cpLen = (s) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

function forEachLine(text, fn) {
  let start = 0;
  const n = text.length;
  while (start < n) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = n;
    let line = text.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    start = end + 1;
    if (line) fn(line);
  }
}

/** 簡單的 FIFO 快取 */
class Cache {
  constructor(limit) {
    this.limit = limit;
    this.map = new Map();
  }
  get(k) {
    return this.map.get(k);
  }
  set(k, v) {
    if (this.map.size >= this.limit) this.map.delete(this.map.keys().next().value);
    this.map.set(k, v);
  }
}

/**
 * 注音詞庫：reading（例如 "ㄓㄨㄥ-ㄨㄣˊ"）→ [{text, score}]（分數高到低）
 *
 * 為了節省記憶體，原始文字整份保留，只建立「讀音 → 該行位置」的索引，
 * 查詢時才解析該行並放入快取。
 */
class BopomofoDictionary {
  constructor(text) {
    this.text = text;
    this.index = new Map();
    const n = text.length;
    let start = 0;
    while (start < n) {
      let nl = text.indexOf('\n', start);
      if (nl < 0) nl = n;
      const tab = text.indexOf('\t', start);
      if (tab > start && tab < nl) this.index.set(text.slice(start, tab), tab + 1);
      start = nl + 1;
    }
    this._cache = new Cache(20000);
    this._toneless = null;
    this._assoc = null;
  }

  static loadSync(file) {
    return new BopomofoDictionary(fs.readFileSync(file, 'utf8'));
  }

  /** 讀音那一行未解析的欄位：[詞, 分數, 詞, 分數, ...] */
  _rawParts(reading) {
    const off = this.index.get(reading);
    if (off === undefined) return null;
    let end = this.text.indexOf('\n', off);
    if (end < 0) end = this.text.length;
    if (this.text.charCodeAt(end - 1) === 13) end--;
    return this.text.slice(off, end).split('\t');
  }

  /**
   * 關聯詞：以 text（讀音 reading）開頭的較長詞，分數高到低。回傳 [[完整詞, 完整讀音]]
   * 第一次呼叫時才建立索引。
   */
  associated(text, reading, limit = 100) {
    if (!text) return [];
    if (!this._assoc) this._buildAssoc();
    const first = String.fromCodePoint(text.codePointAt(0));
    const prefix = reading + '-';
    const n = cpLen(text);
    const out = [];
    const seen = new Set();
    for (const [phrase, key] of this._assoc.get(first) || EMPTY) {
      if (cpLen(phrase) > n && phrase.startsWith(text) && key.startsWith(prefix) && !seen.has(phrase)) {
        seen.add(phrase);
        out.push([phrase, key]);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  _buildAssoc() {
    const tmp = new Map();
    for (const key of this.index.keys()) {
      if (!key.includes('-')) continue;
      const n = key.split('-').length;
      const parts = this._rawParts(key);
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const phrase = parts[i];
        if (cpLen(phrase) !== n) continue; // 只收字數與音節數相同的詞，才能補上讀音
        const first = String.fromCodePoint(phrase.codePointAt(0));
        let list = tmp.get(first);
        if (!list) tmp.set(first, (list = []));
        list.push([Number(parts[i + 1]), phrase, key]);
      }
    }
    this._assoc = new Map();
    for (const [ch, list] of tmp) {
      list.sort((a, b) => b[0] - a[0]);
      this._assoc.set(
        ch,
        list.map(([, p, k]) => [p, k])
      );
    }
  }

  get(reading) {
    let list = this._cache.get(reading);
    if (list) return list;
    const parts = this._rawParts(reading);
    if (!parts) return EMPTY;
    list = [];
    for (let i = 0; i + 1 < parts.length; i += 2) list.push({ text: parts[i], score: Number(parts[i + 1]) });
    this._cache.set(reading, list);
    return list;
  }

  has(reading) {
    return this.index.has(reading);
  }

  /** 所有讀音 */
  keys() {
    return this.index.keys();
  }

  /** 無聲調查詢（拼音用），例如 "ㄓㄨㄥ-ㄨㄣ" */
  getToneless(tk) {
    if (!this._toneless) this._buildToneless();
    let list = this._tonelessCache.get(tk);
    if (list) return list;
    const keys = this._toneless.get(tk);
    if (!keys) return EMPTY;
    if (keys.length === 1) list = this.get(keys[0]);
    else {
      const merged = new Map();
      for (const k of keys) {
        for (const e of this.get(k)) {
          const old = merged.get(e.text);
          if (old === undefined || e.score > old) merged.set(e.text, e.score);
        }
      }
      list = [];
      for (const [text, score] of merged) list.push({ text, score });
      list.sort((a, b) => b.score - a.score);
    }
    this._tonelessCache.set(tk, list);
    return list;
  }

  /**
   * 第一個音節為 syllable 的所有無聲調讀音（字串陣列）。
   * 用於簡拼（例如 zgr）這類每個位置都有很多可能音節的查詢。
   */
  getTonelessByFirst(syllable) {
    if (!this._toneless) this._buildToneless();
    return this._byFirst.get(syllable) || EMPTY;
  }

  _buildToneless() {
    this._toneless = new Map();
    this._byFirst = new Map();
    this._tonelessCache = new Cache(20000);
    for (const key of this.index.keys()) {
      const tk = key.replace(TONE_RE, '');
      const keys = this._toneless.get(tk);
      if (keys) {
        keys.push(key);
        continue;
      }
      this._toneless.set(tk, [key]);
      const dash = tk.indexOf('-');
      const first = dash < 0 ? tk : tk.slice(0, dash);
      let group = this._byFirst.get(first);
      if (!group) this._byFirst.set(first, (group = []));
      group.push(tk);
    }
  }
}

/**
 * 倉頡字表：code → [字]（依常用度），並支援前綴與萬用字元（*）查詢
 */
class CangjieDictionary {
  constructor(text) {
    this.byCode = new Map();
    this.rank = new Map();
    let i = 0;
    forEachLine(text, (line) => {
      const tab = line.indexOf('\t');
      if (tab < 0) return;
      const ch = line.slice(0, tab);
      const code = line.slice(tab + 1);
      if (!this.rank.has(ch)) this.rank.set(ch, i++);
      let list = this.byCode.get(code);
      if (!list) this.byCode.set(code, (list = []));
      list.push(ch);
    });
    this.codes = [...this.byCode.keys()].sort();
  }

  static loadSync(file) {
    return new CangjieDictionary(fs.readFileSync(file, 'utf8'));
  }

  exact(code) {
    return this.byCode.get(code) || EMPTY;
  }

  /** 以 code 為前綴（不含完全相同）的字，依常用度排序 */
  prefix(code, limit = 200) {
    const out = [];
    // 二分搜尋第一個 >= code 的位置
    let lo = 0;
    let hi = this.codes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.codes[mid] < code) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < this.codes.length && this.codes[k].startsWith(code); k++) {
      if (this.codes[k] === code) continue;
      for (const ch of this.byCode.get(this.codes[k])) out.push(ch);
    }
    return this._sortByRank(out).slice(0, limit);
  }

  /** 萬用字元查詢：* 代表任意多個碼 */
  wildcard(pattern, limit = 200) {
    const re = new RegExp('^' + pattern.replace(/\*/g, '[a-z]*') + '$');
    const out = [];
    for (const code of this.codes) {
      if (re.test(code)) for (const ch of this.byCode.get(code)) out.push(ch);
    }
    return this._sortByRank(out).slice(0, limit);
  }

  _sortByRank(chars) {
    const r = this.rank;
    return chars.sort((a, b) => r.get(a) - r.get(b));
  }
}

/**
 * 拼音音節表：無聲調拼音 → 無聲調注音
 */
class PinyinTable {
  constructor(json) {
    const table = typeof json === 'string' ? JSON.parse(json) : json;
    /** @type {Map<string,string[]>} */
    this.full = new Map(Object.entries(table));
    // ü 的替代拼法：lv/nv 已在資料中；補上 jv qv xv yv → ju qu xu yu、lve nve → lue nue
    for (const [py, opts] of [...this.full]) {
      if (/^[jqxy]u/.test(py)) this._alias(py.replace(/^([jqxy])u/, '$1v'), opts);
      if (/^[ln]ue$/.test(py)) this._alias(py.replace('ue', 've'), opts);
    }
    this.maxLen = Math.max(...[...this.full.keys()].map((k) => k.length));
    /** 前綴 → 所有以此開頭的音節對應的注音（不含本身即完整音節者） */
    this.prefixes = new Map();
    for (const [py, opts] of this.full) {
      for (let k = 1; k < py.length; k++) {
        const p = py.slice(0, k);
        let set = this.prefixes.get(p);
        if (!set) this.prefixes.set(p, (set = new Set()));
        for (const o of opts) set.add(o);
      }
    }
  }

  _alias(alias, opts) {
    if (!this.full.has(alias)) this.full.set(alias, opts);
  }

  static loadSync(file) {
    return new PinyinTable(fs.readFileSync(file, 'utf8'));
  }

  /**
   * 將拼音字串切成音節。回傳 [{text, start, end, options, kind}]，
   * kind：'full' 完整音節、'partial' 未打完（前綴）、'raw' 無法解析的字元。
   * 切分原則：未完成音節最少 → 音節數最少 → 前面的音節盡量長。
   */
  segment(input) {
    const result = [];
    let offset = 0;
    for (const chunk of input.split("'")) {
      if (chunk) this._segmentChunk(chunk, offset, result);
      offset += chunk.length + 1;
    }
    return result;
  }

  _segmentChunk(s, base, out) {
    const n = s.length;
    // best[i] = 從 i 到結尾的最佳切法成本 [partial 數, 段數]
    const best = new Array(n + 1);
    const next = new Array(n + 1);
    best[n] = [0, 0];
    for (let i = n - 1; i >= 0; i--) {
      let bestCost = null;
      let bestJ = -1;
      let bestKind = 'raw';
      for (let j = Math.min(n, i + this.maxLen); j > i; j--) {
        const sub = s.slice(i, j);
        let kind = null;
        if (this.full.has(sub)) kind = 'full';
        else if (this.prefixes.has(sub)) kind = 'partial';
        if (!kind) continue;
        const rest = best[j];
        const cost = [rest[0] + (kind === 'partial' ? 1 : 0), rest[1] + 1];
        if (!bestCost || cost[0] < bestCost[0] || (cost[0] === bestCost[0] && cost[1] < bestCost[1])) {
          bestCost = cost;
          bestJ = j;
          bestKind = kind;
        }
      }
      if (!bestCost) {
        // 無法解析的字元：自成一段，成本很高
        const rest = best[i + 1];
        bestCost = [rest[0] + 100, rest[1] + 1];
        bestJ = i + 1;
        bestKind = 'raw';
      }
      best[i] = bestCost;
      next[i] = [bestJ, bestKind];
    }
    for (let i = 0; i < n; ) {
      const [j, kind] = next[i];
      const text = s.slice(i, j);
      let options;
      if (kind === 'full') options = this.full.get(text);
      else if (kind === 'partial') options = [...this.prefixes.get(text)];
      else options = [];
      out.push({ text, start: base + i, end: base + j, options, kind });
      i = j;
    }
  }
}

/**
 * 最佳路徑（整句轉換）：在 n 個位置上找出分數總和最高的詞組切分。
 * lookup(i, j) 回傳 {text, score} 或 null。
 * 回傳 [{start, end, text}]，若無法走完則回傳 null。
 */
function walk(n, lookup, maxSpan) {
  const best = new Array(n + 1).fill(-Infinity);
  const back = new Array(n + 1);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = Math.max(0, j - maxSpan); i < j; i++) {
      if (best[i] === -Infinity) continue;
      const e = lookup(i, j);
      if (!e) continue;
      const s = best[i] + e.score;
      if (s > best[j]) {
        best[j] = s;
        back[j] = { start: i, end: j, text: e.text };
      }
    }
  }
  if (best[n] === -Infinity) return null;
  const segs = [];
  for (let j = n; j > 0; j = back[j].start) segs.unshift(back[j]);
  return segs;
}

/**
 * 選字學習：記錄使用者對某個讀音／字碼選過的字詞（最近使用者優先）
 */
class UserModel {
  constructor(data, onChange) {
    this.data = data && typeof data === 'object' ? data : {};
    this.onChange = onChange || (() => {});
    this.enabled = true;
  }

  preferred(key) {
    return (this.enabled && this.data[key]) || EMPTY;
  }

  pick(key, text) {
    if (!this.enabled) return;
    const list = (this.data[key] || []).filter((t) => t !== text);
    list.unshift(text);
    this.data[key] = list.slice(0, 5);
    this.onChange(this.data);
  }

  clear() {
    this.data = {};
    this.onChange(this.data);
  }
}

/**
 * 依學習記錄重新排序候選：學過的字詞排前面。
 * entries: [{text, score}]（已依分數排序）
 */
function applyPreference(entries, preferred) {
  if (!preferred.length || !entries.length) return entries;
  const front = [];
  const pset = new Set();
  for (const p of preferred) {
    const e = entries.find((x) => x.text === p);
    if (e) {
      front.push(e);
      pset.add(p);
    }
  }
  if (!front.length) return entries;
  return front.concat(entries.filter((e) => !pset.has(e.text)));
}

/** 取得最適合用於整句轉換的詞：有學習記錄時以學過的詞取代第一名（分數沿用第一名） */
function topEntry(entries, preferred) {
  if (!entries.length) return null;
  for (const p of preferred) {
    const e = entries.find((x) => x.text === p);
    if (e) return e === entries[0] ? e : { text: e.text, score: entries[0].score };
  }
  return entries[0];
}

function dataPath(...p) {
  return path.join(__dirname, '..', 'data', ...p);
}

module.exports = {
  BopomofoDictionary,
  CangjieDictionary,
  PinyinTable,
  UserModel,
  walk,
  applyPreference,
  topEntry,
  cpLen,
  dataPath,
  TONE_RE,
};
