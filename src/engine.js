'use strict';
/**
 * 輸入法引擎：負責載入詞庫並建立各輸入法方案（不依賴 vscode）
 */

const fs = require('fs');
const path = require('path');
const { BopomofoDictionary, CangjieDictionary, PinyinTable } = require('./dictionary');
const { ZhuyinScheme } = require('./schemes/zhuyin');
const { PinyinScheme } = require('./schemes/pinyin');
const { CangjieScheme } = require('./schemes/cangjie');
const { Big5Table } = require('./special');

const SCHEMES = {
  zhuyin: { label: '注音', detail: '標準（大千）鍵盤排列，整句選字' },
  pinyin: { label: '拼音', detail: '漢語拼音（不需聲調），輸出繁體' },
  cangjie: { label: '倉頡', detail: '倉頡碼，* 為萬用字元' },
};

class Engine {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.bopomofo = null;
    this.pinyin = null;
    this.cangjie = null;
    this.big5 = null;
  }

  async _read(name) {
    return fs.promises.readFile(path.join(this.dataDir, name), 'utf8');
  }

  /** Big5 碼 → 字元（`B 特殊輸入用；第一次使用時才載入對照表） */
  big5Lookup(code) {
    if (!this.big5) this.big5 = new Big5Table(fs.readFileSync(path.join(this.dataDir, 'big5.txt'), 'utf8'));
    return this.big5.lookup(code);
  }

  /** 確保指定方案需要的詞庫已載入 */
  async ensure(schemeId) {
    if ((schemeId === 'zhuyin' || schemeId === 'pinyin') && !this.bopomofo) {
      this.bopomofo = new BopomofoDictionary(await this._read('bopomofo.txt'));
    }
    if (schemeId === 'pinyin' && !this.pinyin) {
      this.pinyin = new PinyinTable(await this._read('pinyin.json'));
    }
    if (schemeId === 'cangjie' && !this.cangjie) {
      this.cangjie = new CangjieDictionary(await this._read('cangjie.txt'));
    }
  }

  isLoaded(schemeId) {
    if (schemeId === 'zhuyin') return !!this.bopomofo;
    if (schemeId === 'pinyin') return !!(this.bopomofo && this.pinyin);
    if (schemeId === 'cangjie') return !!this.cangjie;
    return false;
  }

  create(schemeId, user, options) {
    switch (schemeId) {
      case 'zhuyin':
        return new ZhuyinScheme(this.bopomofo, user, options);
      case 'pinyin':
        return new PinyinScheme(this.bopomofo, this.pinyin, user, options);
      case 'cangjie':
        return new CangjieScheme(this.cangjie, user, options);
      default:
        throw new Error('未知的輸入法方案：' + schemeId);
    }
  }
}

module.exports = { Engine, SCHEMES };
