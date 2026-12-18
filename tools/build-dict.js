#!/usr/bin/env node
/*
 * 詞庫建置腳本（開發用，不會打包進 VSIX）
 *
 * 用法：
 *   node tools/build-dict.js --mcbopomofo <McBopomofo/Source/Data 目錄> --unihan <Unihan 解壓目錄> [--out data]
 *
 * 產出：
 *   data/bopomofo.txt  注音 → 詞（含頻率分數），格式：reading \t 詞1 \t 分數1 \t 詞2 \t 分數2 ...
 *   data/pinyin.json   無聲調拼音 → 無聲調注音
 *   data/cangjie.txt   字 \t 倉頡碼（整份依常用度由高到低排序）
 *   test/fixtures/asserts.txt  小麥注音後製設定中的整句轉換斷言（供測試用）
 *
 * 注音詞庫的計算方式移植自小麥注音（McBopomofo, MIT License）的
 * curation/builders/frequency_builder.py、curation/compilers/main_compiler.py、
 * curation/compilers/postprocess.py。
 */
'use strict';

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { out: path.join(__dirname, '..', 'data') };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mcbopomofo') args.mcbopomofo = argv[++i];
    else if (a === '--unihan') args.unihan = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else throw new Error('未知參數：' + a);
  }
  if (!args.mcbopomofo || !args.unihan) {
    throw new Error('用法：node tools/build-dict.js --mcbopomofo <dir> --unihan <dir> [--out data]');
  }
  return args;
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/);
}

/** Python 3 的 len()：以 code point 計算長度 */
const cpLen = (s) => [...s].length;

const TONE_RE = /[ˊˇˋ˙]/g;

// ---------------------------------------------------------------------------
// 1. PhraseFreq（frequency_builder.py）
// ---------------------------------------------------------------------------
function buildPhraseFreq(dir) {
  const fscale = 2.7;
  const phrases = new Map();
  for (const line of readLines(path.join(dir, 'phrase.occ'))) {
    if (!line || line[0] === '#') continue;
    const el = line.trim().split(/\s+/);
    if (el.length < 2) continue;
    phrases.set(el[0], parseInt(el[1], 10));
  }

  const exclusion = new Map();
  for (const line of readLines(path.join(dir, 'exclusion.txt'))) {
    if (!line || line[0] === '#') continue;
    const el = line.trim().split(/\s+/);
    if (el.length < 2) continue;
    const [k, v] = el;
    if (!v.includes(k)) continue;
    if (!exclusion.has(k)) exclusion.set(k, []);
    exclusion.get(k).push(v);
  }
  for (const [k, vs] of exclusion) {
    for (const v of vs) {
      if (phrases.has(k) && phrases.has(v)) phrases.set(k, phrases.get(k) - phrases.get(v));
    }
  }

  let norm = 0;
  for (const [k, c] of phrases) norm += Math.pow(fscale, cpLen(k) - 1) * c;

  const freq = new Map();
  for (const [k, c] of phrases) {
    const count = c < 1 ? 0.5 : c;
    freq.set(k, Math.log10((Math.pow(fscale, cpLen(k) - 1) * count) / norm));
  }
  return freq;
}

// ---------------------------------------------------------------------------
// 2. 主要編譯（main_compiler.py）
// ---------------------------------------------------------------------------
function loadHeterophony(file) {
  const m = new Map();
  for (const line of readLines(file)) {
    if (!line || line[0] === '#') continue;
    const el = line.trim().split(/\s+/);
    if (el.length < 2) continue;
    m.set(el[0], el[1]);
  }
  return m;
}

function cook(dir, phraseFreq) {
  const UNK_LOG_FREQ = -99.0;
  const H_DEFLT_FREQ = -6.8;
  const LN_HALF = 0.69314718055994;

  const phon1 = loadHeterophony(path.join(dir, 'heterophony1.list'));
  const phon2 = loadHeterophony(path.join(dir, 'heterophony2.list'));
  const phon3 = loadHeterophony(path.join(dir, 'heterophony3.list'));

  const bpmfChars = new Map();
  const bpmfPhrases = new Map();
  const push = (m, k, v) => {
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(v);
  };

  for (const line of readLines(path.join(dir, 'BPMFBase.txt'))) {
    if (!line || line[0] === '#') continue;
    const el = line.trim().split(/\s+/);
    if (el.length < 5) continue;
    push(bpmfChars, el[0], el[1]);
    push(bpmfPhrases, el[0], el[1]);
  }
  for (const line of readLines(path.join(dir, 'BPMFMappings.txt'))) {
    if (!line || line[0] === '#') continue;
    const el = line.trim().split(/\s+/);
    if (el.length < 2) continue;
    const key = el.shift();
    push(bpmfPhrases, key, el.join('-'));
  }

  const phrases = new Map();
  for (const k of bpmfChars.keys()) phrases.set(k, UNK_LOG_FREQ);
  let skipped = 0;
  for (const [k, v] of phraseFreq) {
    if (!bpmfPhrases.has(k)) {
      skipped++;
      continue;
    }
    // Python 版寫出 PhraseFreq.txt 時使用 '%.8f'
    phrases.set(k, Number(v.toFixed(8)));
  }
  if (skipped) console.warn(`  [警告] phrase.occ 中有 ${skipped} 個詞找不到注音，已略過`);

  const rows = []; // [value, reading, score]
  for (const [key, value] of phrases) {
    const readings = bpmfPhrases.get(key);
    if (!readings) continue;
    if (cpLen(key) > 3) {
      for (const r of readings) rows.push([key, r, value]);
      continue;
    }
    for (const r of readings) {
      if (!phon1.has(key)) rows.push([key, r, value]);
      else if (phon1.get(key) === r) rows.push([key, r, value]);
      else if (!phon2.has(key)) rows.push([key, r, H_DEFLT_FREQ]);
      else if (phon2.get(key) === r) {
        rows.push([key, r, value - LN_HALF > H_DEFLT_FREQ ? value - LN_HALF : H_DEFLT_FREQ]);
      } else if (!phon3.has(key)) rows.push([key, r, H_DEFLT_FREQ]);
      else if (phon3.get(key) === r) {
        rows.push([key, r, value - LN_HALF * 2 > H_DEFLT_FREQ ? value - LN_HALF * 2 : H_DEFLT_FREQ]);
      } else rows.push([key, r, H_DEFLT_FREQ]);
    }
  }

  // convert_vks_rows_to_sorted_kvs_rows：依 reading 分組，分數由高到低（穩定排序）
  const lm = new Map();
  for (const [value, reading, score] of rows) {
    if (!lm.has(reading)) lm.set(reading, []);
    lm.get(reading).push([value, score]);
  }
  for (const [reading, list] of lm) {
    list.sort((a, b) => b[1] - a[1]);
    const seen = new Set();
    lm.set(
      reading,
      list.filter(([v]) => (seen.has(v) ? false : (seen.add(v), true)))
    );
  }
  return { lm, bpmfChars };
}

// ---------------------------------------------------------------------------
// 3. 後製（postprocess.py）
// ---------------------------------------------------------------------------
function postprocess(lm, directiveFile) {
  let epsilon = 0.001;
  let minEpsilon = epsilon;
  const asserts = [];
  const resort = (reading) => lm.get(reading).sort((a, b) => b[1] - a[1]);
  const scoreOf = (reading, value) => {
    const list = lm.get(reading);
    if (!list) return null;
    const e = list.find(([v]) => v === value);
    return e ? e : null;
  };
  let applied = 0;
  let lineno = 0;
  for (const raw of readLines(directiveFile)) {
    lineno++;
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const el = line.split(/\s+/);
    const cmd = el[0];
    if (cmd === 'epsilon') {
      epsilon = parseFloat(el[1]);
      if (epsilon > 0) minEpsilon = Math.min(minEpsilon, epsilon);
    } else if (cmd === 'promote-over-single-syllables') {
      const [, value, reading] = el;
      const ours = scoreOf(reading, value);
      const syllables = reading.split('-');
      if (!ours || cpLen(value) !== syllables.length) {
        console.warn(`  [警告] Postprocess 第 ${lineno} 行無法套用：${line}`);
        continue;
      }
      const tops = syllables.map((r) => (lm.get(r) || [])[0]);
      if (!tops.every(Boolean)) continue;
      const theirs = tops.reduce((s, t) => s + t[1], 0);
      if (theirs <= ours[1]) continue;
      ours[1] = theirs + epsilon;
      resort(reading);
      applied++;
    } else if (cmd === 'promote-over-peers') {
      const [, value, reading] = el;
      const ours = scoreOf(reading, value);
      if (!ours) {
        console.warn(`  [警告] Postprocess 第 ${lineno} 行無法套用：${line}`);
        continue;
      }
      const top = lm.get(reading)[0];
      if (top[0] === value) continue;
      ours[1] = top[1] + epsilon;
      resort(reading);
      applied++;
    } else if (cmd === 'assert') {
      asserts.push(`${el[1]}\t${el[2]}`);
    } else if (cmd === 'before') {
      // 後製前的狀態檢查，略過
    } else {
      console.warn(`  [警告] 未知的後製指令（第 ${lineno} 行）：${cmd}`);
    }
  }
  console.log(`  後製：套用 ${applied} 條調整，收集 ${asserts.length} 條整句斷言`);
  return { asserts, minEpsilon };
}

// ---------------------------------------------------------------------------
// 4. 拼音對照表（由 BPMFBase.txt 第三欄的漢語拼音歸納）
// ---------------------------------------------------------------------------
function buildPinyinTable(dir) {
  const counts = new Map(); // pinyin -> Map(bopomofo -> count)
  for (const line of readLines(path.join(dir, 'BPMFBase.txt'))) {
    if (!line || line[0] === '#') continue;
    const el = line.trim().split(/\s+/);
    if (el.length < 5) continue;
    // 注音符號本身（ㄅ → b 之類）不是真正的拼音音節，略過
    if (/^[㄀-ㄯㆠ-ㆿ]$/.test(el[0])) continue;
    const py = el[2].replace(/[0-9]/g, '').toLowerCase();
    const bp = el[1].replace(TONE_RE, '');
    if (!/^[a-z]+$/.test(py) || !bp) continue;
    if (!counts.has(py)) counts.set(py, new Map());
    const m = counts.get(py);
    m.set(bp, (m.get(bp) || 0) + 1);
  }
  const table = {};
  for (const [py, m] of [...counts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    const max = Math.max(...m.values());
    // 過濾資料中零星的錯誤對應（例如 xi → ㄒ），保留出現次數夠多的對應
    const kept = [...m]
      .filter(([, c]) => c === max || (c >= 3 && c / total >= 0.02))
      .sort((a, b) => b[1] - a[1])
      .map(([bp]) => bp);
    table[py] = kept;
    const dropped = [...m].filter(([bp]) => !kept.includes(bp));
    if (dropped.length) {
      console.log(`  拼音 ${py}: 保留 ${kept.join(',')}；略過 ${dropped.map(([b, c]) => `${b}(${c})`).join(',')}`);
    }
  }
  return table;
}

// ---------------------------------------------------------------------------
// 5. 倉頡（Unihan kCangjie）
// ---------------------------------------------------------------------------
function buildCangjie(unihanDir, phraseFreq, bpmfChars) {
  const parseField = (file, field) => {
    const m = new Map();
    for (const line of readLines(path.join(unihanDir, file))) {
      if (!line || line[0] === '#') continue;
      const el = line.split('\t');
      if (el[1] !== field) continue;
      m.set(String.fromCodePoint(parseInt(el[0].slice(2), 16)), el[2]);
    }
    return m;
  };
  const cj = parseField('Unihan_DictionaryLikeData.txt', 'kCangjie');
  const big5 = parseField('Unihan_OtherMappings.txt', 'kBigFive');

  // 依常用度排序整份字表（行號即為字頻排名），執行時同碼字自然依常用度排列，
  // 萬用字元／前綴查詢時也能用行號比較常用度。
  const rows = [];
  const codes = new Set();
  for (const [ch, code] of cj) {
    const c = code.trim().toLowerCase();
    if (!/^[a-z]{1,5}$/.test(c)) continue;
    codes.add(c);
    rows.push({
      ch,
      code: c,
      f: phraseFreq.has(ch) ? phraseFreq.get(ch) : -99,
      tier: big5.has(ch) ? 0 : bpmfChars.has(ch) ? 1 : 2,
      cp: ch.codePointAt(0),
    });
  }
  rows.sort((a, b) => b.f - a.f || a.tier - b.tier || a.cp - b.cp);
  console.log(`  倉頡：${rows.length} 字，${codes.size} 組字碼`);
  return rows.map((r) => r.ch + '\t' + r.code);
}

// ---------------------------------------------------------------------------
function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(args.out, { recursive: true });

  console.log('計算詞頻…');
  const phraseFreq = buildPhraseFreq(args.mcbopomofo);
  console.log(`  ${phraseFreq.size} 筆詞頻`);

  console.log('編譯注音詞庫…');
  const { lm, bpmfChars } = cook(args.mcbopomofo, phraseFreq);
  const { asserts, minEpsilon } = postprocess(lm, path.join(args.mcbopomofo, 'Postprocess.txt'));
  const decimals = Math.min(8, Math.max(4, Math.ceil(-Math.log10(minEpsilon)) + 1));

  const keys = [...lm.keys()].sort();
  let entries = 0;
  const out = [];
  for (const k of keys) {
    const list = lm.get(k);
    entries += list.length;
    out.push(k + '\t' + list.map(([v, s]) => v + '\t' + Number(s.toFixed(decimals))).join('\t'));
  }
  fs.writeFileSync(path.join(args.out, 'bopomofo.txt'), out.join('\n') + '\n');
  console.log(`  注音詞庫：${keys.length} 組讀音，${entries} 筆詞條`);

  const fixtures = path.join(__dirname, '..', 'test', 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  fs.writeFileSync(path.join(fixtures, 'asserts.txt'), asserts.join('\n') + '\n');

  console.log('歸納拼音對照表…');
  const pinyin = buildPinyinTable(args.mcbopomofo);
  fs.writeFileSync(path.join(args.out, 'pinyin.json'), JSON.stringify(pinyin));
  console.log(`  拼音：${Object.keys(pinyin).length} 個音節`);

  console.log('建立倉頡字表…');
  const cangjie = buildCangjie(args.unihan, phraseFreq, bpmfChars);
  fs.writeFileSync(path.join(args.out, 'cangjie.txt'), cangjie.join('\n') + '\n');

  console.log('完成。');
}

main();
