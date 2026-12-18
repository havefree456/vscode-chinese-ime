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
  assert.equal(type(s, 'su3cl3<'), '', '組字中的標點放進組字區');
  assert.equal(type(s, '{Enter}'), '你好，');
  assert.equal(type(s, '{Backspace}'), '<Backspace>', '沒有組字時 Backspace 應交回編輯器');
  assert.equal(type(s, 'A'), '', '大寫字母也當成注音鍵（ㄇ），不輸出英文');
  type(s, '{Escape}');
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

test('拼音：分段選字、Enter 送出中文、標點', async () => {
  const s = await make('pinyin');
  type(s, 'zhongwen');
  const v = s.view();
  assert.equal(v.candidates.items[0], '中文');
  assert.equal(type(s, '{Enter}'), '中文');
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
  assert.equal(type(s, 'nihao,'), '', '組字中的標點放進組字區');
  assert.equal(type(s, '{Enter}'), '你好，');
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
  // 組字中按下：放進組字區，Enter 才送出（倉頡選字就送出，組字區只有字碼，所以直接送出）
  assert.equal(type(await make('zhuyin'), '5j/ ?{Enter}'), '中？');
  assert.equal(type(await make('pinyin'), 'nihao!{Enter}'), '你好！');
  assert.equal(type(await make('cangjie'), 'hqi:'), '我：');
});

// ---------------------------------------------------------------------------
// 比照微軟注音的操作
// ---------------------------------------------------------------------------
test('微軟注音：Esc 清除整個組字區', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ jp6su');
  assert.ok(s.isComposing());
  type(s, '{Escape}');
  assert.equal(s.isComposing(), false);
});

test('微軟注音：候選窗 ↓↑ 移動、Enter 選字', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ {Down}');
  const v = s.view().candidates;
  assert.equal(v.highlight, 0);
  type(s, '{Down}{Down}');
  assert.equal(s.view().candidates.highlight, 2);
  type(s, '{Up}');
  assert.equal(s.view().candidates.highlight, 1);
  type(s, '{Enter}');
  assert.equal(s.view().candidates, null);
  assert.equal(type(s, '{Enter}'), v.items[1]);
});

test('微軟注音：空白鍵換頁、最後一個候選為注音本身', async () => {
  const s = await make('zhuyin');
  type(s, '5j/  ');
  assert.equal(s.view().candidates.page, 0);
  type(s, ' ');
  assert.equal(s.view().candidates.page, 1);
  assert.equal(s.cand.items[s.cand.items.length - 1].text, 'ㄓㄨㄥ');
  s.cand.index = s.cand.items.length - 1;
  assert.equal(type(s, '{Enter}{Enter}'), 'ㄓㄨㄥ');
});

test('微軟注音：↑ 不開視窗直接換字，送出後才學習', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ ');
  const items = s._candidateItems().map((i) => i.text);
  type(s, '{Up}');
  assert.equal(s.view().candidates, null);
  assert.equal(s.view().preedit, items[1]);
  type(s, '{Up}');
  assert.equal(s.view().preedit, items[2]);
  assert.equal(type(s, '{Enter}'), items[2]);
  type(s, '5j/ ');
  assert.equal(s.view().preedit, items[2]);
  type(s, '{Escape}');
});

test('微軟注音：候選字為游標後的字，選字後游標前進', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ jp6{Home}{Down}');
  const items = s.cand.items;
  assert.deepEqual([items[0].start, items[0].end, items[0].text], [0, 2, '中文']);
  s.cand.index = items.findIndex((it) => it.text === '終' && it.end === 1);
  type(s, '{Enter}');
  assert.equal(s.cursor, 1);
  assert.equal(s.view().preedit, '終文');
});

test('微軟注音：Tab 展開成表格', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ {Down}{Tab}');
  const v = s.view().candidates;
  assert.ok(v.expanded);
  assert.ok(v.rows.length > 1);
  type(s, '{Down}');
  assert.equal(s.cand.index, s.cand.pageSize);
  // 清單選字
  s.selectAt(1);
  assert.equal(s.cand, null);
});

test('微軟注音：關聯詞（Shift+數字）', async () => {
  const user = new UserModel();
  await make('zhuyin');
  const s = engine.create('zhuyin', user, { ...options, associated: true });
  type(s, 'cl3{Down}');
  s.cand.index = s.cand.items.findIndex((it) => it.text === '好');
  type(s, '{Enter}');
  assert.equal(s.view().candidates.kind, 'assoc');
  const first = s.assoc.items[0];
  type(s, '!');
  assert.equal(s.view().candidates, null);
  assert.equal(s.view().preedit, first.phrase);
  assert.equal(type(s, '{Enter}'), first.phrase);
});

test('微軟注音：關聯詞預設關閉', async () => {
  const s = await make('zhuyin');
  type(s, 'cl3{Down}{Enter}');
  assert.equal(s.view().candidates, null);
});

test('` 特殊輸入：全形符號、Unicode、Big5', async () => {
  await make('zhuyin');
  const { SpecialInput } = require('../src/special');
  const sp = new SpecialInput((code) => engine.big5Lookup(code));
  const run = (keys) => {
    sp.start();
    let out = '';
    const re = /\{(\w+)\}|([\s\S])/g;
    let m;
    while ((m = re.exec(keys))) {
      const r = sp.handle(m[1] ? { kind: 'key', name: m[1] } : { kind: 'char', ch: m[2] });
      if (r.commit) out += r.commit;
      if (r.bell) out += '<bell>';
    }
    return [out, sp.active];
  };
  assert.deepEqual(run(','), ['，', false]);
  assert.deepEqual(run('?'), ['？', false]);
  assert.deepEqual(run('U4e00 '), ['一', false]);
  assert.deepEqual(run('u1F600 '), ['😀', false]);
  assert.deepEqual(run('BA440'), ['一', false]);
  assert.deepEqual(run('ba44'), ['', true]);
  sp.cancel();
  assert.deepEqual(run('U4e01{Backspace}0{Enter}'), ['一', false]);
  assert.deepEqual(run('{Escape}'), ['', false]);
});

test('全形轉換與 Ctrl 符號', () => {
  const { fullWidthText, symbolFullWidth } = require('../src/punctuation');
  assert.equal(fullWidthText('ab 1!'), 'ａｂ　１！');
  assert.equal(fullWidthText('中a'), '中ａ');
  assert.equal(symbolFullWidth(','), '，');
  assert.equal(symbolFullWidth('.'), '。');
  assert.equal(symbolFullWidth('?'), '？');
  assert.equal(symbolFullWidth('('), '（');
});

test('拼音／倉頡：↑↓ 移動反白、←→ 換頁、Tab 先送出', async () => {
  for (const id of ['pinyin', 'cangjie']) {
    const s = await make(id);
    type(s, id === 'pinyin' ? 'zhong' : 'a');
    type(s, '{Down}{Down}');
    assert.equal(s.cand.index, 2, id);
    type(s, '{Up}');
    assert.equal(s.cand.index, 1, id);
    type(s, '{Right}');
    assert.equal(s.cand.page, 1, id);
    const r = s.handle({ kind: 'key', name: 'Tab' });
    assert.ok(r.passthrough && r.commit, id);
    assert.equal(s.isComposing(), false, id);
  }
});

test('中文模式只輸入中文：Caps Lock／Shift 的大寫字母照樣轉成中文', async () => {
  assert.equal(type(await make('zhuyin'), 'SU3CL3{Enter}'), '你好');
  assert.equal(type(await make('zhuyin'), 'Su3Cl3{Enter}'), '你好');
  assert.equal(type(await make('pinyin'), 'NIHAO '), '你好');
  assert.equal(type(await make('pinyin'), 'NiHao{Enter}'), '你好');
  assert.equal(type(await make('cangjie'), 'HQI '), '我');
});

test('拼音：不接受組不成拼音的字母', async () => {
  const s = await make('pinyin');
  for (const bad of ['i', 'u', 'v']) {
    const r = s.handle({ kind: 'char', ch: bad, lastChar: '' });
    assert.ok(r.bell, bad);
    assert.equal(r.commit, undefined, bad);
    assert.equal(s.isComposing(), false, bad);
  }
  type(s, 'ni');
  const r = s.handle({ kind: 'char', ch: 'i', lastChar: '' });
  assert.ok(r.bell);
  assert.equal(s.raw, 'ni');
  assert.equal(type(s, 'hao '), '你好');
  // 簡拼與未打完的音節仍然可以
  type(s, 'zgr');
  assert.equal(s.raw, 'zgr');
  type(s, '{Escape}');
});

test('整句轉換：walk 在缺字時仍可走完', () => {
  const segs = walk(3, (i, j) => (j - i === 1 ? { text: 'x', score: -1 } : null), 8);
  assert.equal(segs.length, 3);
});

test('注音：游標在中間且有未完成注音時送出保留原位置', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ jp6{Left}1');
  assert.equal(s.view().preedit, '中ㄅ文');
  assert.equal(s.view().caret, 2);
  assert.equal(type(s, '{Enter}'), '中ㄅ文');
  // 打符號時，沒打完的注音直接刪除，符號放在組字區的游標處（比照微軟注音）
  assert.equal(type(s, '5j/ jp6{Left}1<'), '');
  assert.equal(s.view().preedit, '中，文');
  assert.equal(type(s, '{Enter}'), '中，文');
});

test('注音：↑ 位於多字詞內部時首次按鍵即換字', async () => {
  const s = await make('zhuyin');
  type(s, 'rup wu0 wu0 fu4{Left}{Up}');
  assert.notEqual(s.view().preedit, '今天天氣');
  assert.equal(s.view().preedit, '今天天器');
  type(s, '{Escape}');

  type(s, 'rup wu0 wu0 fu4{Home}{Right}{Up}');
  assert.notEqual(s.view().preedit, '今天天氣');
  type(s, '{Escape}');
});

test('拼音：Enter 與標點採納反白候選字，不學習非詞庫整句鍵', async () => {
  const user = new UserModel();
  const s = await make('pinyin', user);
  type(s, 'zhong{Down}{Down}');
  assert.equal(s.cand.current().text, '重');
  assert.equal(type(s, '{Enter}'), '重');
  assert.equal(type(s, 'zhong{Enter}'), '重');

  const s2 = await make('pinyin', new UserModel());
  type(s2, 'zgr{Down}');
  assert.equal(s2.cand.current().text, '這個人');
  assert.equal(type(s2, '{Enter}'), '這個人');

  type(s2, 'zhong{Down}{Down}');
  assert.equal(type(s2, ',{Enter}'), '重，');

  const s3 = await make('pinyin', new UserModel());
  type(s3, 'nihao');
  const idx = s3.cand.items.findIndex((it) => it.count === 1 && it.text === '妳');
  assert.ok(idx >= 0);
  s3.cand.index = idx;
  assert.equal(type(s3, '{Enter}'), '妳好');

  const uLearn = new UserModel();
  const s4 = await make('pinyin', uLearn);
  assert.equal(type(s4, 'jintiantianqihenhao '), '今天天氣很好');
  assert.deepEqual(uLearn.data, {}, '非詞庫既有詞條不應寫入學習記錄');
  assert.equal(type(s4, 'nihao '), '你好');
  assert.deepEqual(uLearn.data["pinyin:ni'hao"], ['你好']);
});

test('注音：關聯詞不重複顯示同詞異音', async () => {
  await make('zhuyin');
  const s = engine.create('zhuyin', new UserModel(), { ...options, associated: true });
  type(s, '1l {Down}{Enter}');
  assert.ok(s.assoc);
  const texts = s.assoc.items.map((it) => it.text);
  assert.equal(new Set(texts).size, texts.length);

  for (const key of engine.bopomofo.keys()) {
    if (key.includes('-')) continue;
    const entries = engine.bopomofo.get(key);
    if (!entries.length) continue;
    const assoc = engine.bopomofo.associated(entries[0].text, key, 20);
    const phrases = assoc.map(([p]) => p);
    assert.equal(new Set(phrases).size, phrases.length, `${entries[0].text} (${key}) 關聯詞重複`);
  }
});

test('` 特殊輸入：未啟用與 Enter 邊界處理', async () => {
  await make('zhuyin');
  const { SpecialInput } = require('../src/special');
  const sp = new SpecialInput((code) => engine.big5Lookup(code));
  assert.deepEqual(sp.handle({ kind: 'key', name: 'Enter' }), {});
  sp.start();
  assert.deepEqual(sp.handle({ kind: 'key', name: 'Enter' }), { commit: '`' });
  assert.equal(sp.active, false);
  sp.start();
  sp.handle({ kind: 'char', ch: 'B' });
  sp.handle({ kind: 'char', ch: 'a' });
  const r = sp.handle({ kind: 'key', name: 'Enter' });
  assert.ok(r.bell);
  assert.equal(sp.active, true);
});

test('注音：數字、英文依序放進組字區，Enter 才送出；沒打完的注音刪除', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ jp6');
  assert.deepEqual(s.insertLiteral('3'), {});
  assert.equal(s.view().preedit, '中文3');
  assert.equal(s.isComposing(), true);
  assert.equal(type(s, 'su3'), '', '數字後面接著打的中文也留在組字區');
  assert.equal(s.view().preedit, '中文3你');
  assert.equal(type(s, '{Enter}'), '中文3你');

  // 沒打完的注音在放進數字、英文時刪除
  type(s, '5j/ jp6su');
  assert.equal(s.view().preedit, '中文ㄋㄧ');
  s.insertLiteral('3');
  assert.equal(s.view().preedit, '中文3');
  assert.equal(type(s, '{Enter}'), '中文3');

  // 游標在中間時，插在游標處
  type(s, '5j/ jp6{Left}');
  s.insertLiteral('ab');
  assert.equal(s.view().preedit, '中ab文');
  assert.equal(type(s, '{Enter}'), '中ab文');
});

test('注音：組字區中的數字、英文沒有候選字，不影響其他字選字', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ ');
  s.insertLiteral('3');
  type(s, '{Down}');
  assert.equal(s.cand, null, '數字沒有候選字');
  type(s, '{Up}');
  assert.equal(s.view().preedit, '中3');
  assert.equal(type(s, ' '), '', '游標處是數字時，空白鍵當成空白放進組字區');
  assert.equal(s.view().preedit, '中3 ');
  type(s, '{Home}{Down}');
  assert.ok(s.cand, '中文字仍可選字');
  assert.equal(s.view().candidates.items[0], '中');
  type(s, '{Escape}{Escape}');
  assert.equal(s.isComposing(), false);

  // Backspace 一次刪一個數字、英文
  type(s, '5j/ ');
  s.insertLiteral('ab');
  type(s, '{Backspace}');
  assert.equal(s.view().preedit, '中a');
  assert.equal(type(s, '{Enter}'), '中a');
});

test('注音：切換成英文時刪除沒打完的注音，組好的字留在組字區；全形與長度上限', async () => {
  const s = await make('zhuyin');
  type(s, '5j/ jp6su');
  s.leaveChinese();
  assert.equal(s.view().preedit, '中文');
  assert.equal(s.isComposing(), true);
  s.insertLiteral('abc');
  assert.equal(s.view().preedit, '中文abc');
  assert.equal(type(s, '{Enter}'), '中文abc');

  const fw = engine.create('zhuyin', new UserModel(), { ...options, width: (t) => t.replace(/[0-9]/g, (d) => String.fromCharCode(d.charCodeAt(0) + 0xfee0)) });
  type(fw, '5j/ ');
  fw.insertLiteral('3');
  assert.equal(fw.view().preedit, '中３');

  // 組字區超過上限時，自動送出最前面的詞
  const lim = engine.create('zhuyin', new UserModel(), { ...options, maxSyllables: 4 });
  type(lim, '5j/ jp6');
  assert.deepEqual(lim.insertLiteral('12'), {});
  assert.deepEqual(lim.insertLiteral('3'), { commit: '中文' });
  assert.equal(lim.view().preedit, '123');
});

test('拼音：數字、英文依序放進組字區，Enter 才送出', async () => {
  const s = await make('pinyin');
  type(s, 'nihao');
  s.insertLiteral('3');
  assert.equal(s.view().preedit, '你好3', '還沒轉換的拼音先轉成中文');
  assert.equal(s.view().candidates, null);
  assert.equal(type(s, '5 '), '', '沒有候選字時，數字與空白也放進組字區');
  assert.equal(s.view().preedit, '你好35 ');
  // Backspace：數字、空白直接刪除，轉換好的字恢復成拼音
  type(s, '{Backspace}{Backspace}{Backspace}');
  assert.equal(s.view().preedit, '你好');
  type(s, '{Backspace}');
  assert.equal(s.view().preedit, "ni'hao");
  s.insertLiteral('3');
  assert.equal(type(s, '{Enter}'), '你好3');

  // 數字後面接著打拼音：選完字一起送出
  type(s, 'nihao');
  s.insertLiteral('3');
  assert.equal(type(s, 'zhongwen '), '你好3中文');
});

test('拼音：切換成英文時，還沒轉換的字母當成英文留在組字區', async () => {
  const s = await make('pinyin');
  type(s, 'zhongwen');
  s.cand.index = s.cand.items.findIndex((i) => i.count === 1 && i.text === '中');
  type(s, ' ');
  assert.equal(s.view().preedit, '中wen');
  s.leaveChinese();
  assert.equal(s.view().preedit, '中wen');
  assert.equal(s.view().candidates, null);
  s.insertLiteral('!');
  type(s, '{Backspace}{Backspace}');
  assert.equal(s.view().preedit, '中we');
  assert.equal(type(s, '{Enter}'), '中we');
});

test('倉頡：數字先送出反白的字，切換成英文時刪除沒打完的字碼', async () => {
  const s = await make('cangjie');
  type(s, 'hqi');
  assert.deepEqual(s.insertLiteral('3'), { commit: '我3' });
  assert.equal(s.isComposing(), false);
  type(s, 'hq');
  s.leaveChinese();
  assert.equal(s.isComposing(), false);
});

test('符號放進組字區：數字後的 . , 保持半形；組字區空的時候直接輸出', async () => {
  const zy = await make('zhuyin');
  type(zy, '5j/ ');
  zy.insertLiteral('3');
  type(zy, '>'); // 注音模式的 Shift+. 一律是 。（. 是 ㄡ）
  assert.equal(zy.view().preedit, '中3。');
  assert.equal(type(zy, '{Enter}'), '中3。');
  assert.equal(type(zy, '?'), '？', '組字區空的時候直接輸出');

  const py = await make('pinyin');
  type(py, 'nihao');
  py.insertLiteral('3');
  type(py, '.14,');
  assert.equal(py.view().preedit, '你好3.14,', '數字後的 . , 保持半形');
  type(py, '{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}');
  assert.equal(py.view().preedit, '你好', 'Backspace 一次刪一個符號或數字');
  assert.equal(type(py, '!{Enter}'), '你好！');
});
