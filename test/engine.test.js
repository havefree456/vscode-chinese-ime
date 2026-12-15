'use strict';
// 執行：node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { Engine } = require('../src/engine');
const { UserModel, walk } = require('../src/dictionary');
const { LAYOUT, TONES } = require('../src/schemes/zhuyin');

const engine = new Engine(path.join(__dirname, '..', 'data'));
const options = { pageSize: 9, fullWidth: true, maxSyllables: 20 };

let loaded = false;
async function make(id, user = new UserModel()) {
  if (!loaded) {
    await engine.ensure('zhuyin');
    await engine.ensure('pinyin');
    await engine.ensure('cangjie');
    loaded = true;
  }
  return engine.create(id, user, { ...options });
}

/** 模擬按鍵：一般字元直接輸入，{Name} 代表特殊鍵 */
function type(scheme, keys) {
  let out = '';
  const re = /\{(\w+)\}|([\s\S])/g;
  let m;
  while ((m = re.exec(keys))) {
    const input = m[1] ? { kind: 'key', name: m[1] } : { kind: 'char', ch: m[2], lastChar: [...out].pop() || '' };
    const r = scheme.handle(input);
    if (r.commit) out += r.commit;
    if (r.passthrough) out += `<${m[1]}>`;
  }
  return out;
}

const REVERSE = {};
for (const [k, v] of Object.entries(LAYOUT)) REVERSE[v] = String(k);
for (const [k, v] of Object.entries(TONES)) REVERSE[v] = String(k);

/** 注音讀音 → 大千鍵盤按鍵 */
function keysFor(reading) {
  const syms = [...reading];
  const hasTone = /[ˊˇˋ˙]$/.test(reading);
  return syms.map((s) => REVERSE[s]).join('') + (hasTone ? '' : ' ');
}

test('注音：所有單音節讀音都能用大千鍵盤打出來', async () => {
  const s = await make('zhuyin');
  let count = 0;
  for (const key of engine.bopomofo.keys()) {
    if (key.includes('-')) continue;
    // 略過無法用鍵盤組成的讀音（例如單獨的聲調符號）
    if (!/^[ㄅ-ㄩ]/.test(key) || ![...key].every((c) => REVERSE[c] !== undefined)) continue;
    s.reset();
    type(s, keysFor(key));
    assert.deepEqual(s.syllables, [key], `讀音 ${key}`);
    count++;
  }
  assert.ok(count > 1300, `只測了 ${count} 個讀音`);
});

test('注音：小麥注音整句轉換斷言', async () => {
  const s = await make('zhuyin');
  const lines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'asserts.txt'), 'utf8')
    .split('\n')
    .filter(Boolean);
  assert.ok(lines.length > 0);
  const failures = [];
  for (const line of lines) {
    const [readings, expected] = line.split('\t');
    s.reset();
    s.syllables = readings.split('-');
    s.cursor = s.syllables.length;
    const got = s._walk().map((x) => x.text).join('-');
    if (got !== expected) failures.push(`${readings}: 預期 ${expected}，得到 ${got}`);
  }
  assert.deepEqual(failures, []);
});

test('注音：整句輸入', async () => {
  const s = await make('zhuyin');
  assert.equal(type(s, '5j/ jp6{Enter}'), '中文');
  assert.equal(type(s, 'su3cl3{Enter}'), '你好');
  // 今天天氣很好
  assert.equal(type(s, 'rup wu0 wu0 fu4cp3cl3{Enter}'), '今天天氣很好');
});

test('注音：選字（空白鍵開候選窗、數字選字）', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ ');
  assert.equal(s.view().preedit, '中');
  type(s, ' ');
  const v = s.view();
  assert.ok(v.candidates, '應開啟候選窗');
  assert.equal(v.candidates.items[0], '中');
  const second = v.candidates.items[1];
  assert.equal(type(s, '2{Enter}'), second);
});

test('注音：Backspace、Esc 與標點', async () => {
  const s = await make('zhuyin');
  type(s, '5j/');
  assert.equal(s.view().preedit, 'ㄓㄨㄥ');
  type(s, '{Backspace}');
  assert.equal(s.view().preedit, 'ㄓㄨ');
  type(s, '{Escape}');
  assert.equal(s.isComposing(), false);
  assert.equal(type(s, 'su3cl3<'), '你好，');
  assert.equal(type(s, '{Backspace}'), '<Backspace>', '沒有組字時 Backspace 應交回編輯器');
  assert.equal(type(s, 'A'), 'A');
});

test('注音：游標移動後修改中間的字', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ jp6');
  type(s, '{Left}');
  assert.equal(s.cursor, 1);
  assert.equal(s.view().caret, 1);
  type(s, '{Backspace}');
  assert.deepEqual(s.syllables, ['ㄨㄣˊ']);
  assert.equal(type(s, '{Enter}'), '文');
});

test('注音：選字學習', async () => {
  const user = new UserModel();
  const s = await make('zhuyin', user);
  type(s, '5j/  ');
  const items = s.view().candidates.items;
  const third = items[2];
  type(s, '3{Enter}');
  type(s, '5j/ ');
  assert.equal(s.view().preedit, third, '學過的字應優先');
  type(s, '{Escape}');
});

test('拼音：基本輸入', async () => {
  const s = await make('pinyin');
  assert.equal(type(s, 'nihao '), '你好');
  assert.equal(type(s, 'zhongguoren '), '中國人');
  // 拼音不分聲調，xi'an 同時對應 西安／西岸，兩者都要在候選中，且 ' 必須切開音節
  type(s, "xi'an");
  assert.deepEqual(s.segs.map((x) => x.text), ['xi', 'an']);
  assert.ok(s.view().candidates.items.includes('西安'));
  type(s, '{Escape}');
  type(s, 'xian');
  assert.deepEqual(s.segs.map((x) => x.text), ['xian']);
  type(s, '{Escape}');
  assert.equal(type(s, 'jintiantianqihenhao '), '今天天氣很好');
});

test('拼音：分段選字、Enter 送出英文、標點', async () => {
  const s = await make('pinyin');
  type(s, 'zhongwen');
  const v = s.view();
  assert.equal(v.candidates.items[0], '中文');
  assert.equal(type(s, '{Enter}'), 'zhongwen');
  // 只選第一個字，剩下的繼續轉換
  type(s, 'zhongwen');
  const idx = s.cand.items.findIndex((i) => i.count === 1 && i.text === '中');
  assert.ok(idx >= 0);
  s.cand.index = idx;
  type(s, ' ');
  assert.equal(s.view().preedit, '中wen');
  // 刪光 wen 之後，已選的「中」恢復成拼音
  assert.equal(type(s, '{Backspace}{Backspace}{Backspace}'), '');
  assert.equal(s.view().preedit, 'zhong');
  type(s, '{Escape}');
  assert.equal(type(s, 'nihao,'), '你好，');
  assert.equal(type(s, '3.14'), '3.14');
});

test('拼音：簡拼與 v 代替 ü', async () => {
  const s = await make('pinyin');
  type(s, 'zgr');
  // 簡拼有歧義（第一候選可能是「這個人」），只要求「中國人」在候選清單中
  assert.ok(s.cand.items.some((i) => i.text === '中國人' && i.count === 3));
  type(s, '{Escape}');
  assert.equal(type(s, 'lvse '), '綠色');
});

test('倉頡：基本輸入與萬用字元', async () => {
  const s = await make('cangjie');
  assert.equal(type(s, 'hqi '), '我');
  assert.equal(type(s, 'l '), '中');
  assert.equal(type(s, 'o '), '人');
  type(s, 'hqi');
  assert.equal(s.view().preedit, '竹手戈');
  type(s, '{Escape}');
  type(s, 'a*r');
  assert.ok(s.view().candidates.items.length > 0);
  type(s, '{Escape}');
  assert.equal(type(s, 'hqi,'), '我，');
});

test('中文標點：Shift+/ Shift+; Shift+1 在三種輸入法都輸出全形', async () => {
  for (const id of ['zhuyin', 'pinyin', 'cangjie']) {
    const s = await make(id);
    assert.equal(type(s, '?'), '？', id + ' ?');
    assert.equal(type(s, ':'), '：', id + ' :');
    assert.equal(type(s, '!'), '！', id + ' !');
  }
  // 組字中按下：先送出組字內容
  assert.equal(type(await make('zhuyin'), '5j/ ?'), '中？');
  assert.equal(type(await make('pinyin'), 'nihao!'), '你好！');
  assert.equal(type(await make('cangjie'), 'hqi:'), '我：');
});

test('整句轉換：walk 在缺字時仍可走完', () => {
  const segs = walk(3, (i, j) => (j - i === 1 ? { text: 'x', score: -1 } : null), 8);
  assert.equal(segs.length, 3);
});
