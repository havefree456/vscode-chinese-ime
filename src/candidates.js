'use strict';

/** 分頁候選字清單 */
class CandidateList {
  constructor(items, pageSize) {
    this.items = items;
    this.pageSize = Math.max(1, pageSize | 0);
    this.index = 0;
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
    return {
      items: this.pageItems().map((i) => i.text),
      highlight: this.highlight,
      page: this.page,
      pageCount: this.pageCount,
    };
  }
}

/** 取字串最後一個字元（以 code point 計） */
function lastCharOf(s) {
  if (!s) return '';
  const arr = [...s];
  return arr[arr.length - 1];
}

module.exports = { CandidateList, lastCharOf };
