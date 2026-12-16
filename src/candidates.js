'use strict';

const EXPANDED_ROWS = 5;

/** 分頁候選字清單（可展開成表格檢視，與微軟注音相同） */
class CandidateList {
  /**
   * @param {Array<{text:string}>} items
   * @param {number} pageSize
   * @param {'normal'|'assoc'} kind normal：轉換候選字；assoc：關聯詞
   */
  constructor(items, pageSize, kind = 'normal') {
    this.items = items;
    this.pageSize = Math.max(1, pageSize | 0);
    this.index = 0;
    this.expanded = false;
    this.kind = kind;
  }

  get length() {
    return this.items.length;
  }

  get page() {
    return Math.floor(this.index / this.pageSize);
  }

  get pageCount() {
    return Math.max(1, Math.ceil(this.items.length / this.pageSize));
  }

  pageItems() {
    const s = this.page * this.pageSize;
    return this.items.slice(s, s + this.pageSize);
  }

  /** 目前反白項目在本頁中的位置 */
  get highlight() {
    return this.index - this.page * this.pageSize;
  }

  current() {
    return this.items[this.index] || null;
  }

  /** 依本頁編號（0 起算）取得項目 */
  pick(k) {
    if (k < 0 || k >= this.pageSize) return null;
    return this.items[this.page * this.pageSize + k] || null;
  }

  move(delta) {
    const n = this.items.length;
    if (!n) return;
    this.index = (((this.index + delta) % n) + n) % n;
  }

  /** 表格檢視中上下移動一列（一頁） */
  moveRow(delta) {
    const n = this.items.length;
    if (!n) return;
    this.index = Math.min(n - 1, Math.max(0, this.index + delta * this.pageSize));
  }

  nextPage() {
    const pc = this.pageCount;
    if (pc <= 1) return;
    this.index = ((this.page + 1) % pc) * this.pageSize;
  }

  prevPage() {
    const pc = this.pageCount;
    if (pc <= 1) return;
    this.index = ((this.page - 1 + pc) % pc) * this.pageSize;
  }

  view() {
    const v = {
      items: this.pageItems().map((i) => i.text),
      highlight: this.highlight,
      page: this.page,
      pageCount: this.pageCount,
      expanded: this.expanded,
      kind: this.kind,
    };
    if (this.expanded) {
      v.rows = [];
      for (let p = this.page; p < Math.min(this.pageCount, this.page + EXPANDED_ROWS); p++) {
        const s = p * this.pageSize;
        v.rows.push(this.items.slice(s, s + this.pageSize).map((i) => i.text));
      }
    }
    return v;
  }
}

/** 取字串最後一個字元（以 code point 計） */
function lastCharOf(s) {
  if (!s) return '';
  const arr = [...s];
  return arr[arr.length - 1];
}

module.exports = { CandidateList, lastCharOf };
