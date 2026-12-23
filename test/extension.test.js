'use strict';
// 執行：node --test test/extension.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('path');

const origLoad = Module._load;
let activeVscode = null;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return activeVscode;
  return origLoad.apply(this, arguments);
};

test.after(() => {
  Module._load = origLoad;
});

function createHarness(opts = {}) {
  const commands = new Map();
  const commandLog = [];
  const errorMessages = [];
  const statusMessages = [];
  const state = new Map(Object.entries(opts.globalState || {}));
  const configValues = Object.assign(
    {
      defaultScheme: 'zhuyin',
      enableOnStartup: false,
      fullWidthPunctuation: true,
      candidatesPerPage: 9,
      candidateDisplay: 'both',
      learning: true,
      associatedPhrases: false,
      'zhuyin.maxComposingLength': 20,
      cycleOrder: ['zhuyin', 'pinyin', 'cangjie'],
    },
    opts.config || {}
  );

  class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
    isEqual(other) {
      return !!other && this.line === other.line && this.character === other.character;
    }
  }
  class Range {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  }
  class Selection extends Range {
    constructor(anchor, active) {
      const forward =
        anchor.line < active.line || (anchor.line === active.line && anchor.character <= active.character);
      super(forward ? anchor : active, forward ? active : anchor);
      this.anchor = anchor;
      this.active = active;
    }
    isEqual(other) {
      return !!other && this.anchor.isEqual(other.anchor) && this.active.isEqual(other.active);
    }
  }
  class WorkspaceEdit {
    constructor() {
      this.edits = [];
    }
    replace(uri, range, text) {
      this.edits.push({ uri, range, text });
    }
  }
  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  const selectionListeners = [];
  const editorListeners = [];
  const docListeners = [];
  const saveListeners = [];
  const allEditors = [];
  const openTabs = new Set(); // 開著分頁的文件 uri
  // 模擬 VSCode 的復原步驟：連續的 default:type 併成一步，undoStopAfter 才分段
  const undoGroups = [[]];
  let activeEditor = createEditor(opts.initialText || '');
  let quickPickHandler = opts.quickPickHandler || null;
  let lastQuickPick = null;
  let focusStatusBarHook = opts.focusStatusBarHook || null;

  function createEditor(initial, name = 'test') {
    let lines = initial.split('\n');
    const doc = {
      uri: { scheme: 'untitled', path: name, toString: () => 'untitled:' + name },
      isUntitled: true,
      isClosed: false,
      lineAt: (n) => ({ text: lines[n] || '' }),
      getText: () => lines.join('\n'),
      _applyReplace(range, text) {
        const line = lines[range.start.line] || '';
        const before = line.slice(0, range.start.character);
        const after = (lines[range.end.line] || '').slice(range.end.character);
        const merged = (before + text + after).split('\n');
        lines.splice(range.start.line, range.end.line - range.start.line + 1, ...merged);
        const lastLine = range.start.line + merged.length - 1;
        const lastCol = merged.length === 1 ? before.length + text.length : merged[merged.length - 1].length - after.length;
        const pos = new Position(lastLine, lastCol);
        ed.selections = [new Selection(pos, pos)];
        ed.selection = ed.selections[0];
        for (const cb of docListeners) cb({ document: doc, contentChanges: [{ range, text }] });
      },
    };
    const ed = {
      document: doc,
      selections: [new Selection(new Position(0, (lines[0] || '').length), new Position(0, (lines[0] || '').length))],
      // 與 VSCode 相同：selection 就是 selections[0]
      get selection() {
        return this.selections[0];
      },
      set selection(sel) {
        this.selections = [sel];
      },
      decorations: [],
      setDecorations(_type, decs) {
        this.decorations = decs;
      },
      async edit(cb, options) {
        const edits = [];
        cb({
          insert: (pos, text) => edits.push({ range: new Range(pos, pos), text }),
          replace: (range, text) => edits.push({ range, text }),
        });
        for (const e of edits) {
          if (e.text || !e.range.start.isEqual(e.range.end)) doc._applyReplace(e.range, e.text);
        }
        if (options && options.undoStopAfter && undoGroups[undoGroups.length - 1].length) undoGroups.push([]);
        return true;
      },
    };
    ed.selection = ed.selections[0];
    allEditors.push(ed);
    openTabs.add(doc.uri.toString());
    return ed;
  }

  function fireSelection(editor, kind) {
    for (const cb of selectionListeners) {
      cb({ textEditor: editor, selections: editor.selections, kind });
    }
  }

  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    TextEditorSelectionChangeKind: { Keyboard: 1, Command: 2, Mouse: 3 },
    Position,
    Range,
    Selection,
    WorkspaceEdit,
    ThemeColor,
    TextDocumentSaveReason: { Manual: 1, AfterDelay: 2, FocusOut: 3 },
    TextEdit: { replace: (range, newText) => ({ range, newText }) },
    workspace: {
      onDidChangeTextDocument: (cb) => {
        docListeners.push(cb);
        return { dispose() {} };
      },
      onWillSaveTextDocument: (cb) => {
        saveListeners.push(cb);
        return { dispose() {} };
      },
      getConfiguration: () => ({
        get: (k, d) => (k in configValues ? configValues[k] : d),
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      applyEdit: async (we) => {
        for (const edit of we.edits) {
          const ed = allEditors.find((e) => e.document.uri === edit.uri);
          if (!ed) continue;
          ed.document._applyReplace(edit.range, edit.text);
          if (ed === activeEditor) fireSelection(activeEditor, undefined);
        }
        return true;
      },
    },
    window: {
      get activeTextEditor() {
        return activeEditor;
      },
      get visibleTextEditors() {
        return activeEditor ? [activeEditor] : [];
      },
      tabGroups: {
        get all() {
          const tabs = allEditors
            .filter((e) => openTabs.has(e.document.uri.toString()))
            .map((e) => ({ input: { uri: e.document.uri } }));
          return [{ tabs }];
        },
      },
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      createStatusBarItem: () => ({
        name: '',
        command: '',
        text: '',
        tooltip: '',
        show() {},
        hide() {},
        dispose() {},
      }),
      createTextEditorDecorationType: () => ({ dispose() {} }),
      onDidChangeActiveTextEditor: (cb) => {
        editorListeners.push(cb);
        return { dispose() {} };
      },
      onDidChangeTextEditorSelection: (cb) => {
        selectionListeners.push(cb);
        return { dispose() {} };
      },
      setStatusBarMessage: (msg) => {
        statusMessages.push(msg);
        return { dispose() {} };
      },
      showErrorMessage: (msg) => {
        errorMessages.push(msg);
        return Promise.resolve(undefined);
      },
      showWarningMessage: () => Promise.resolve(undefined),
      showQuickPick: async (items) => (quickPickHandler ? quickPickHandler(items) : undefined),
      createQuickPick: () => {
        const acceptListeners = [];
        const hideListeners = [];
        const qp = {
          items: [],
          placeholder: '',
          activeItems: [],
          selectedItems: [],
          onDidAccept: (cb) => acceptListeners.push(cb),
          onDidHide: (cb) => hideListeners.push(cb),
          show() {},
          hide() {
            for (const cb of hideListeners) cb();
          },
          dispose() {},
          _accept() {
            for (const cb of acceptListeners) cb();
          },
        };
        lastQuickPick = qp;
        return qp;
      },
    },
    commands: {
      registerCommand: (id, fn) => {
        if (commands.has(id)) throw new Error(`Command already registered: ${id}`);
        commands.set(id, fn);
        return { dispose: () => commands.delete(id) };
      },
      executeCommand: async (id, arg) => {
        commandLog.push(id);
        if (id === 'default:type' && activeEditor && arg && typeof arg.text === 'string') {
          undoGroups[undoGroups.length - 1].push(arg.text);
          activeEditor.document._applyReplace(activeEditor.selection, arg.text);
          fireSelection(activeEditor, undefined);
          return undefined;
        }
        if (id === 'workbench.action.focusStatusBar' && focusStatusBarHook) {
          return focusStatusBarHook();
        }
        if (commands.has(id)) return commands.get(id)(arg);
        return undefined;
      },
      getCommands: async () => ['workbench.action.focusStatusBar', 'workbench.action.focusActiveEditorGroup'],
    },
  };

  activeVscode = vscode;
  const extPath = require.resolve('../src/extension');
  delete require.cache[extPath];
  const { activate, deactivate } = require('../src/extension');
  const context = {
    subscriptions: [],
    asAbsolutePath: (rel) => path.join(__dirname, '..', rel),
    globalState: {
      get: (k, d) => (state.has(k) ? state.get(k) : d),
      update: (k, v) => {
        state.set(k, v);
        return Promise.resolve();
      },
    },
  };
  const controller = activate(context);

  return {
    controller,
    commands,
    commandLog,
    errorMessages,
    statusMessages,
    editor: activeEditor,
    vscode,
    getLastQuickPick: () => lastQuickPick,
    setQuickPickHandler: (fn) => {
      quickPickHandler = fn;
    },
    setFocusStatusBarHook: (fn) => {
      focusStatusBarHook = fn;
    },
    async typeText(str) {
      for (const ch of str) await commands.get('type')({ text: ch });
    },
    async key(name) {
      await commands.get('chineseIme.key')(name);
    },
    async raw(text) {
      await commands.get('chineseIme.typeRaw')(text);
    },
    /** 建立一個還沒顯示的編輯器（例如另存新檔的目標） */
    createBackgroundEditor: (text, name) => createEditor(text, name),
    /** 切換到指定的編輯器；closePrev 時先關閉原本的分頁 */
    async show(editor, closePrev = false) {
      if (closePrev) openTabs.delete(activeEditor.document.uri.toString());
      activeEditor = editor;
      for (const cb of editorListeners) cb(editor);
      await controller.enqueue(() => {});
    },
    /** 每個復原步驟包含的文字（模擬 VSCode 合併連續打字） */
    undoSteps: () => undoGroups.filter((g) => g.length).map((g) => g.join('')),
    /** 外部修改文件（例如 Ctrl+Z 復原）：修改後游標移到 cursor */
    externalEdit(range, text, cursor) {
      activeEditor.document._applyReplace(range, text);
      activeEditor.selections = [new Selection(cursor, cursor)];
      activeEditor.selection = activeEditor.selections[0];
      fireSelection(activeEditor, vscode.TextEditorSelectionChangeKind.Command);
    },
    /** 存檔：觸發 onWillSaveTextDocument，套用回傳的修改（document 預設為目前的文件） */
    async save(reason = 1, document = activeEditor.document) {
      const pending = [];
      for (const cb of saveListeners) cb({ document, reason, waitUntil: (p) => pending.push(p) });
      for (const result of await Promise.all(pending)) {
        for (const e of Array.isArray(result) ? result : []) document._applyReplace(e.range, e.newText);
      }
      return document.getText();
    },
    /** 開一個新的編輯器並切換過去；closePrev 時先關閉原本的分頁 */
    async openEditor(initial, name, closePrev = false) {
      const prev = activeEditor;
      if (closePrev) openTabs.delete(prev.document.uri.toString());
      activeEditor = createEditor(initial, name);
      for (const cb of editorListeners) cb(activeEditor);
      await controller.enqueue(() => {});
      return { prev, next: activeEditor };
    },
    /** 關閉目前的分頁（沒有其他編輯器） */
    async closeEditor() {
      const prev = activeEditor;
      openTabs.delete(prev.document.uri.toString());
      activeEditor = undefined;
      for (const cb of editorListeners) cb(undefined);
      await controller.enqueue(() => {});
      return prev;
    },
    moveSelection(line, col, kind = vscode.TextEditorSelectionChangeKind.Mouse) {
      const pos = new Position(line, col);
      activeEditor.selections = [new Selection(pos, pos)];
      activeEditor.selection = activeEditor.selections[0];
      fireSelection(activeEditor, kind);
    },
    dispose() {
      controller.dispose();
      deactivate();
    },
  };
}

test('extension：拼音、倉頡、開窗注音組字中按 ` 皆可觸發特殊輸入', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.usePinyin')();
  await h.typeText('nihao`,');
  assert.equal(h.controller.scheme.view().preedit, '你好，', '特殊輸入的結果比照符號放進組字區');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你好，');
  assert.equal(h.controller._composing(), false);

  await h.commands.get('chineseIme.useCangjie')();
  await h.typeText('hqi`,');
  assert.equal(h.editor.document.getText(), '你好，我，');
  assert.equal(h.controller._composing(), false);

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ ');
  await h.key('Down');
  assert.ok(h.controller.scheme.hasWindow());
  await h.typeText('`,');
  assert.equal(h.controller.scheme.view().preedit, '中，');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你好，我，中，');
  assert.equal(h.controller._composing(), false);
});

test('extension：數字鍵盤在 `B / `U 特殊輸入期間不中斷輸入，非 ASCII 才取消', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('`B');
  await h.raw('A');
  await h.raw('4');
  await h.raw('4');
  await h.raw('0');
  assert.equal(h.editor.document.getText(), '一');
  assert.equal(h.controller.special.active, false);

  await h.typeText('`U');
  await h.raw('4');
  await h.raw('e');
  await h.raw('0');
  await h.raw('0');
  await h.typeText(' ');
  assert.equal(h.editor.document.getText(), '一一');
  assert.equal(h.controller.special.active, false);

  await h.typeText('`U4');
  await h.raw('，');
  assert.equal(h.controller.special.active, false);
  assert.equal(h.controller.scheme.view().preedit, '，', 'Ctrl 符號放進組字區');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '一一，');
});

test('extension：展開直式清單時點擊編輯器別處（兩種事件順序皆在原位置送出）', async (t) => {
  // 順序 1：onDidHide 先於 onDidChangeTextEditorSelection
  {
    const h = createHarness({ initialText: 'abc' });
    t.after(() => h.dispose());
    await h.commands.get('chineseIme.useZhuyin')();
    await h.typeText('5j/ jp6');
    await h.key('Down');
    await h.key('Tab');
    const qp = h.getLastQuickPick();
    assert.ok(qp);

    const pos = new h.vscode.Position(0, 0);
    h.editor.selections = [new h.vscode.Selection(pos, pos)];
    h.editor.selection = h.editor.selections[0];
    qp.hide();
    await h.controller.enqueue(() => {});
    h.moveSelection(0, 0);
    await h.controller.enqueue(() => {});
    assert.equal(h.editor.document.getText(), 'abc中文');
  }

  // 順序 2：onDidChangeTextEditorSelection 先於 onDidHide
  {
    const h = createHarness({ initialText: 'abc' });
    t.after(() => h.dispose());
    await h.commands.get('chineseIme.useZhuyin')();
    await h.typeText('5j/ jp6');
    await h.key('Down');
    await h.key('Tab');
    const qp = h.getLastQuickPick();
    assert.ok(qp);

    h.moveSelection(0, 0);
    await h.controller.enqueue(() => {});
    qp.hide();
    await h.controller.enqueue(() => {});
    assert.equal(h.editor.document.getText(), 'abc中文');
  }
});

test('extension：狀態列選單切換方案時先歸還編輯器焦點再送出文字', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.usePinyin')();
  await h.typeText('nihao');
  h.commandLog.length = 0;
  h.setQuickPickHandler((items) => items.find((i) => i.id === 'zhuyin'));

  await h.commands.get('chineseIme.selectScheme')();
  const focusIdx = h.commandLog.indexOf('workbench.action.focusActiveEditorGroup');
  const typeIdx = h.commandLog.indexOf('default:type');
  assert.ok(focusIdx >= 0 && typeIdx > focusIdx);
  assert.equal(h.editor.document.getText(), '你好');
});

test('extension：剛送出後 150ms 內滑鼠移動仍應在原位置送出新組字，dispose 清除計時器', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ ');
  await h.key('Enter');
  assert.ok(h.controller._selfEditing > 0);

  await h.typeText('jp6');
  h.moveSelection(0, 0, h.vscode.TextEditorSelectionChangeKind.Mouse);
  await h.controller.enqueue(() => {});
  assert.equal(h.editor.document.getText(), '中文');
  assert.equal(h.controller._composing(), false);
  assert.ok(h.controller._selfEditTimers.size > 0);

  h.dispose();
  assert.equal(h.controller._selfEditTimers.size, 0);
});

test('extension：無效 defaultScheme 退回注音，詞庫載入失敗不卡在轉圈狀態', async (t) => {
  const h = createHarness({ config: { defaultScheme: 'nonexistent' } });
  t.after(() => h.dispose());

  assert.equal(h.controller.schemeId, 'zhuyin');
  h.controller.engine.ensure = async () => {
    throw new Error('模擬失敗');
  };
  await h.commands.get('chineseIme.enable')();
  assert.equal(h.errorMessages.length, 1);
  assert.equal(h.controller.enabled, false);
  assert.equal(h.controller.status.text, '$(keyboard) 英');
});

test('extension：並發 compositionStart 具備防重入保護', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.controller.enqueue(() => {});

  let release;
  const barrier = new Promise((r) => {
    release = r;
  });
  let blurCount = 0;
  h.setFocusStatusBarHook(() => {
    blurCount++;
    return barrier;
  });

  const p1 = h.commands.get('compositionStart')();
  const p2 = h.commands.get('compositionStart')();
  await Promise.resolve();
  assert.equal(blurCount, 1);
  assert.equal(h.controller._blurring, true);

  release();
  await Promise.all([p1, p2]);
  assert.equal(blurCount, 1);
  assert.equal(h.controller._blurring, false);
});

test('extension：切換成英文後，組好的字留在組字區，英文接在後面，Enter 才送出', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  const toggle = h.commands.get('chineseIme.toggle');

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ jp6su'); // 中文 + 沒打完的 ㄋㄧ
  await toggle();
  assert.equal(h.controller.enabled, false);
  assert.equal(h.controller._composing(), true, '英文模式下組字區仍有內容');
  assert.equal(h.controller.scheme.view().preedit, '中文', '沒打完的注音被刪除');
  await h.typeText('abc 12');
  assert.equal(h.editor.document.getText(), '', 'Enter 之前不寫入文件');
  assert.equal(h.controller.scheme.view().preedit, '中文abc 12');
  await h.key('Backspace');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中文abc 1');
  assert.equal(h.controller._composing(), false);

  // 組字區空了之後，英文照常直接輸入
  await h.typeText('xy');
  assert.equal(h.editor.document.getText(), '中文abc 1xy');
});

test('extension：英文模式的組字區再切回中文可以繼續組字；↓ 先送出再移動游標', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  const toggle = h.commands.get('chineseIme.toggle');

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ ');
  await toggle();
  await h.typeText('ab');
  await toggle();
  assert.equal(h.controller.enabled, true);
  await h.typeText('jp6');
  assert.equal(h.controller.scheme.view().preedit, '中ab文');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中ab文');

  await h.typeText('5j/ ');
  await toggle();
  await h.typeText('x');
  h.commandLog.length = 0;
  await h.key('Down');
  assert.equal(h.editor.document.getText(), '中ab文中x');
  assert.ok(h.commandLog.indexOf('cursorDown') > h.commandLog.indexOf('default:type'));
});

test('extension：中文模式數字鍵盤、符號放進組字區，沒打完的注音刪除', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ jp6');
  await h.raw('3');
  assert.equal(h.editor.document.getText(), '', '數字不會把組字內容送出');
  await h.typeText('su3');
  assert.equal(h.controller.scheme.view().preedit, '中文3你');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中文3你');

  // 沒打完的注音 + 數字鍵盤：注音刪除
  await h.typeText('5j/ 1');
  await h.raw('5');
  assert.equal(h.controller.scheme.view().preedit, '中5');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中文3你中5');

  // 沒打完的注音 + Ctrl 符號、Shift 符號：注音刪除，符號放進組字區
  await h.typeText('5j/ 1');
  await h.raw('，');
  await h.typeText('jp61<');
  assert.equal(h.editor.document.getText(), '中文3你中5', '符號不會把組字內容送出');
  assert.equal(h.controller.scheme.view().preedit, '中，文，');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中文3你中5中，文，');

  // 組字區空的時候：數字鍵盤、Shift 符號直接輸出；Ctrl 符號放進組字區（之後的符號也接在組字區）
  await h.raw('7');
  await h.typeText('<');
  assert.equal(h.editor.document.getText(), '中文3你中5中，文，7，');
  assert.equal(h.controller._composing(), false);
  await h.raw('，');
  await h.typeText('<');
  assert.equal(h.editor.document.getText(), '中文3你中5中，文，7，', 'Ctrl 符號沒有直接送出');
  assert.equal(h.controller.scheme.view().preedit, '，，');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中文3你中5中，文，7，，，');
  assert.equal(h.controller._composing(), false);
});

test('extension：中文模式下 Ctrl 符號即使組字區是空的也放進組字區（注音、拼音）；倉頡、數字鍵盤照常直接輸出', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  // 注音：放進組字區、Esc 清除
  await h.commands.get('chineseIme.useZhuyin')();
  h.commandLog.length = 0;
  await h.raw('，');
  assert.equal(h.editor.document.getText(), '');
  assert.equal(h.controller._composing(), true);
  assert.equal(h.controller.scheme.view().preedit, '，');
  assert.ok(h.commandLog.includes('workbench.action.keepEditor'), '開始組字時固定分頁');
  await h.key('Escape');
  assert.equal(h.controller._composing(), false);
  assert.equal(h.editor.document.getText(), '');

  // 接著打中文、Enter 一起送出；Backspace 可以刪掉符號
  await h.raw('「');
  await h.typeText('su3');
  await h.raw('」');
  assert.equal(h.controller.scheme.view().preedit, '「你」');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '「你」');
  await h.raw('。');
  await h.key('Backspace');
  assert.equal(h.controller._composing(), false);
  assert.equal(h.editor.document.getText(), '「你」');

  // 數字鍵盤（組字區空的時候）照常直接輸出
  await h.raw('1');
  assert.equal(h.editor.document.getText(), '「你」1');
  assert.equal(h.controller._composing(), false);

  // 拼音：放進組字區，接著打拼音（拼音按空白選字時整個組字區一起送出）
  await h.commands.get('chineseIme.usePinyin')();
  await h.raw('，');
  assert.equal(h.controller._composing(), true);
  assert.equal(h.editor.document.getText(), '「你」1');
  await h.typeText('nihao ');
  assert.equal(h.editor.document.getText(), '「你」1，你好');
  await h.raw('。');
  assert.equal(h.controller._composing(), true);
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '「你」1，你好。');

  // 倉頡：沒有放符號的組字區，直接輸出
  await h.commands.get('chineseIme.useCangjie')();
  await h.raw('，');
  assert.equal(h.editor.document.getText(), '「你」1，你好。，');
  assert.equal(h.controller._composing(), false);
});

test('extension：全形模式下放進組字區的數字顯示與送出皆為全形', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.commands.get('chineseIme.toggleWidth')();
  await h.typeText('5j/ ');
  await h.raw('3');
  assert.equal(h.controller.scheme.view().preedit, '中３');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中３');
});

test('extension：拼音切換成英文時，還沒轉換的字母留在組字區', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.usePinyin')();
  await h.typeText('nihao');
  await h.commands.get('chineseIme.toggle')();
  assert.equal(h.editor.document.getText(), '');
  assert.equal(h.controller.scheme.view().preedit, 'nihao');
  await h.typeText(' ok');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), 'nihao ok');
});

test('extension：` 特殊輸入的碼顯示在組字區游標處，結果放在那裡；英文模式的符號也放進組字區', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ jp6');
  await h.key('Left');
  await h.typeText('`U4e0');
  assert.equal(h.controller._view().preedit, '中`U4e0文');
  await h.raw('0');
  await h.typeText(' ');
  assert.equal(h.controller.scheme.view().preedit, '中一文');
  assert.equal(h.editor.document.getText(), '');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中一文');

  // 英文模式：組字區有內容時，符號照樣依序放進組字區
  await h.typeText('5j/ ');
  await h.commands.get('chineseIme.toggle')();
  await h.typeText('(a),');
  assert.equal(h.controller.scheme.view().preedit, '中(a),');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '中一文中(a),');
});

test('package.json：受限模式可用；Shift+Space 只在中文模式；程式碼片段 Tab 的快速鍵排在一般 Tab 之後', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, true);
  const kb = pkg.contributes.keybindings;
  const width = kb.find((k) => k.command === 'chineseIme.toggleWidth');
  assert.match(width.when, /chineseIme\.active/);
  const tab = kb.findIndex((k) => k.key === 'tab' && k.args === 'Tab');
  const snippet = kb.findIndex((k) => k.key === 'tab' && k.args === 'SnippetNext');
  assert.ok(tab >= 0 && snippet > tab, '後面的快速鍵優先');
  assert.match(kb[snippet].when, /inSnippetMode && hasNextTabstop/);
});

test('package.json：按兩下 Ctrl 與 Ctrl+Shift+Space 都能切換輸入法（Ctrl+Shift+Space 可能被 Windows 攔截）', () => {
  const pkg = require('../package.json');
  const keys = pkg.contributes.keybindings.filter((k) => k.command === 'chineseIme.nextScheme');
  assert.deepEqual(keys.map((k) => k.key).sort(), ['ctrl ctrl', 'ctrl+shift+space']);
  for (const k of keys) assert.equal(k.when, 'editorTextFocus');
  // 與按兩下 Shift（切換中／英）不衝突
  const toggle = pkg.contributes.keybindings.find((k) => k.command === 'chineseIme.toggle');
  assert.equal(toggle.key, 'shift shift');
  // 按兩下修飾鍵帶 doubleTap 參數（用來排除打字時的誤判），Ctrl+Shift+Space 不帶
  assert.equal(toggle.args, 'doubleTap');
  assert.equal(keys.find((k) => k.key === 'ctrl ctrl').args, 'doubleTap');
  assert.equal(keys.find((k) => k.key === 'ctrl+shift+space').args, undefined);
});

test('extension：1.1 版的 cycleOrder 舊設定 ["zhuyin","off"]：按兩下 Ctrl 照常切換注音／拼音／倉頡', async (t) => {
  // 使用者回報：英文模式按兩下 Ctrl 會切到注音，中文模式按兩下 Ctrl 沒反應（1.1 版說明建議的設定只剩注音）
  const h = createHarness({ config: { cycleOrder: ['zhuyin', 'off'] } });
  t.after(() => h.dispose());
  const next = h.commands.get('chineseIme.nextScheme');

  await next();
  assert.deepEqual([h.controller.enabled, h.controller.schemeId], [true, 'pinyin']);
  await next();
  assert.equal(h.controller.schemeId, 'cangjie');
  await next();
  assert.equal(h.controller.schemeId, 'zhuyin');

  // 舊版的四段循環指令照舊設定：注音 ↔ 英
  const cycle = h.commands.get('chineseIme.cycle');
  await cycle();
  assert.equal(h.controller.enabled, false);
  await cycle();
  assert.deepEqual([h.controller.enabled, h.controller.schemeId], [true, 'zhuyin']);
});

test('extension：明確設定只用注音 ["zhuyin"]：中文模式按兩下 Ctrl 不切換，但狀態列說明原因', async (t) => {
  const h = createHarness({ config: { cycleOrder: ['zhuyin'] } });
  t.after(() => h.dispose());
  const next = h.commands.get('chineseIme.nextScheme');

  await next(); // 英文模式：開啟中文（注音）
  assert.deepEqual([h.controller.enabled, h.controller.schemeId], [true, 'zhuyin']);
  h.statusMessages.length = 0;
  await next();
  assert.deepEqual([h.controller.enabled, h.controller.schemeId], [true, 'zhuyin']);
  assert.ok(h.statusMessages.some((m) => /切換順序只有注音/.test(m)), h.statusMessages.join(' | '));
});

test('extension：打字中被誤判成按兩下 Shift／Ctrl（經 VNC 時伺服器自動補上的 Shift）不切換', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  const toggle = h.commands.get('chineseIme.toggle');
  const nextScheme = h.commands.get('chineseIme.nextScheme');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await h.commands.get('chineseIme.useZhuyin')();
  // 使用者回報：打「你好啊」（su3cl3 87）時，打完 cl 就被切成英文，結果變成「你387」
  await h.typeText('su3cl');
  await toggle('doubleTap');
  assert.equal(h.controller.enabled, true, '剛打完字就觸發的按兩下 Shift 被忽略');
  await h.typeText('3');
  await nextScheme('doubleTap');
  assert.equal(h.controller.schemeId, 'zhuyin', '剛打完字就觸發的按兩下 Ctrl 被忽略');
  await h.typeText('87');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你好啊');

  // 組字按鍵（Backspace 等）也算打字
  await h.typeText('5j/ ');
  await h.key('Backspace');
  await toggle('doubleTap');
  assert.equal(h.controller.enabled, true);
  await h.key('Escape');

  // 停一下再按兩下：照常切換
  await wait(250);
  await toggle('doubleTap');
  assert.equal(h.controller.enabled, false);
  await wait(250);
  await toggle('doubleTap');
  await nextScheme('doubleTap');
  assert.equal(h.controller.enabled, true);
  assert.equal(h.controller.schemeId, 'pinyin');

  // 從指令面板、狀態列執行（沒有 doubleTap 參數）不受影響
  await h.typeText('ni');
  await toggle();
  assert.equal(h.controller.enabled, false);
  await toggle();
  await nextScheme();
  assert.equal(h.controller.schemeId, 'cangjie');
});

test('package.json：全形標點預設關閉；Ctrl+Shift+9／0 輸出「」；Ctrl+Shift+2～8、Ctrl+Shift+\' 的全形符號可在設定關閉', () => {
  const pkg = require('../package.json');
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['chineseIme.fullWidthPunctuation'].default, false);
  const find = (key) => pkg.contributes.keybindings.find((k) => k.command === 'chineseIme.typeRaw' && k.key === key);
  assert.equal(find('ctrl+shift+9').args, '「');
  assert.equal(find('ctrl+shift+0').args, '」');
  assert.equal(find('ctrl+shift+9').when, 'editorTextFocus && chineseIme.active');

  assert.equal(props['chineseIme.extraCtrlSymbols'].type, 'boolean');
  assert.equal(props['chineseIme.extraCtrlSymbols'].default, true);
  const extra = { 2: '＠', 3: '＃', 4: '＄', 5: '％', 6: '＾', 7: '＆', 8: '＊', "'": '＂' };
  for (const [k, sym] of Object.entries(extra)) {
    const b = find('ctrl+shift+' + k);
    assert.equal(b.args, sym, 'ctrl+shift+' + k);
    assert.equal(b.when, 'editorTextFocus && chineseIme.active && config.chineseIme.extraCtrlSymbols');
  }
});

test('extension：全形標點關閉時，Shift 符號照原樣輸入半形；Ctrl 符號照樣是全形', async (t) => {
  const h = createHarness({ config: { fullWidthPunctuation: false } });
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('!@#<>?:"{}()_+');
  assert.equal(h.editor.document.getText(), '!@#<>?:"{}()_+');
  assert.equal(h.controller._composing(), false);
  // 組字中：半形符號放進組字區
  await h.typeText('su3!');
  assert.equal(h.controller.scheme.view().preedit, '你!');
  // Ctrl 符號（keybinding 送來的全形符號）：照樣放進組字區
  await h.raw('「');
  await h.typeText('cl3');
  await h.raw('」');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '!@#<>?:"{}()_+你!「好」');

  // 拼音、倉頡也是半形
  await h.commands.get('chineseIme.usePinyin')();
  await h.typeText('nihao, ');
  await h.commands.get('chineseIme.useCangjie')();
  await h.typeText('onf.');
  assert.equal(h.editor.document.getText(), '!@#<>?:"{}()_+你!「好」你好, 你.');
});

/**
 * 模擬按著 Shift 打字：先執行 ^chineseIme.shiftLetter（按下按鍵時），再送來系統打出的字（type）。
 * caps 為 true 時模擬 Caps Lock 開著（系統打出小寫）
 */
async function shiftType(h, str, caps = false) {
  for (const ch of str) {
    await h.commands.get('chineseIme.shiftLetter')(ch.toLowerCase());
    await h.commands.get('type')({ text: caps ? ch.toLowerCase() : ch.toUpperCase() });
  }
}

test('package.json：Shift+字母輸入英文預設開啟；快捷鍵加 ^ 前綴（不攔截按鍵），設定關閉時不作用', () => {
  const pkg = require('../package.json');
  const setting = pkg.contributes.configuration.properties['chineseIme.shiftLetterEnglish'];
  assert.equal(setting.type, 'boolean');
  assert.equal(setting.default, true);
  const W = 'editorTextFocus && config.chineseIme.shiftLetterEnglish';
  const kb = pkg.contributes.keybindings.filter((k) => /chineseIme\.shiftLetter$/.test(k.command));
  assert.deepEqual(kb.map((k) => k.key), [...'abcdefghijklmnopqrstuvwxyz'].map((c) => 'shift+' + c));
  for (const k of kb) {
    assert.equal(k.command, '^chineseIme.shiftLetter', '^：執行指令但照常打出字母');
    assert.equal(k.args, k.key.slice(-1));
    assert.equal(k.when, W);
  }
  const caps = pkg.contributes.keybindings.find((k) => k.key === 'capslock');
  assert.deepEqual([caps.command, caps.when], ['^chineseIme.capsLock', 'config.chineseIme.shiftLetterEnglish'], '在終端機等處按 Caps Lock 也記下');
  // 組字中 Shift+Backspace 刪組字區（VSCode 預設是 deleteLeft，會刪掉文件裡的字）
  const sbs = pkg.contributes.keybindings.find((k) => k.key === 'shift+backspace');
  assert.deepEqual([sbs.command, sbs.args, sbs.when], ['chineseIme.key', 'Backspace', 'editorTextFocus && chineseIme.composing']);
});

test('extension：Shift+字母輸入英文預設開啟；關閉時 Shift+字母照常打注音', async (t) => {
  // 沒有設定時（預設）：Shift+字母是英文
  const d = createHarness();
  await d.commands.get('chineseIme.useZhuyin')();
  await shiftType(d, 'OK');
  assert.equal(d.editor.document.getText(), 'OK');
  d.dispose();

  const h = createHarness({ config: { shiftLetterEnglish: false } });
  t.after(() => h.dispose());
  await h.commands.get('chineseIme.useZhuyin')();
  await shiftType(h, 'su');
  await h.typeText('3');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你');
});

test('extension：Shift+字母輸入英文（注音）：平常大寫、Caps Lock 開著時小寫；組字區有內容時放進組字區', async (t) => {
  const h = createHarness({ config: { shiftLetterEnglish: true } });
  t.after(() => h.dispose());
  await h.commands.get('chineseIme.useZhuyin')();

  // 組字區空的時候：直接輸入
  await shiftType(h, 'VS');
  assert.equal(h.editor.document.getText(), 'VS');
  assert.equal(h.controller._composing(), false);
  // Caps Lock 開著（沒按 Shift 打的字母是大寫）：照常打注音；Shift+字母是小寫英文
  await h.typeText('SU3');
  await h.key('Enter');
  await shiftType(h, 'co', true);
  assert.equal(h.editor.document.getText(), 'VS你co');
  // 按 Caps Lock 關掉後，馬上按 Shift+字母就是大寫
  await h.commands.get('chineseIme.capsLock')();
  await shiftType(h, 'DE');
  assert.equal(h.editor.document.getText(), 'VS你coDE');
  await h.typeText('su3');
  assert.equal(h.controller.scheme.view().preedit, '你');

  // 組字區有內容：英文放進組字區，接著打中文，Enter 一起送出
  await shiftType(h, 'OK');
  await h.typeText('cl3');
  assert.equal(h.controller.scheme.view().preedit, '你OK好');
  assert.equal(h.editor.document.getText(), 'VS你coDE');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), 'VS你coDE你OK好');

  // 沒打完的注音：與 Shift 符號相同，刪掉沒打完的注音
  await h.typeText('su3c');
  await shiftType(h, 'A');
  assert.equal(h.controller.scheme.view().preedit, '你A');
  await h.key('Escape');

  // VSCode 忙碌時合併送來的按鍵：逐字對上記號
  const mark = h.commands.get('chineseIme.shiftLetter');
  await mark('h');
  await mark('i');
  await h.commands.get('type')({ text: 'HI' });
  assert.equal(h.editor.document.getText(), 'VS你coDE你OK好HI');

  // 沒有送來 type 的按鍵留下的記號（例如唯讀的編輯器）：之後對上別的字母時一起丟掉，不影響注音
  await mark('j');
  await shiftType(h, 'X');
  await h.typeText('j');
  assert.equal(h.controller.scheme.view().preedit, 'ㄨ');
  await h.key('Escape');
  // 過期的記號也丟掉
  await mark('j');
  const realNow = Date.now;
  Date.now = () => realNow() + 5000;
  try {
    await h.typeText('j');
  } finally {
    Date.now = realNow;
  }
  assert.equal(h.controller.scheme.view().preedit, 'ㄨ');
  await h.key('Escape');
  assert.equal(h.editor.document.getText(), 'VS你coDE你OK好HIX');

  // 全形模式：英文轉成全形
  await h.commands.get('chineseIme.toggleWidth')();
  await shiftType(h, 'A');
  assert.equal(h.editor.document.getText(), 'VS你coDE你OK好HIXＡ');
  await h.commands.get('chineseIme.toggleWidth')();

  // ` 特殊輸入中：照常當成特殊輸入的碼（`U4e00 → 一）
  await h.typeText('`');
  await shiftType(h, 'U');
  await h.typeText('4e00 ');
  assert.equal(h.editor.document.getText(), 'VS你coDE你OK好HIXＡ一');

  // 英文模式：照常輸入（剛切換時 VSCode 還沒更新快捷鍵條件送來的記號也一起用掉）
  await h.commands.get('chineseIme.toggle')();
  await shiftType(h, 'Ab');
  assert.equal(h.editor.document.getText(), 'VS你coDE你OK好HIXＡ一AB');
  assert.deepEqual(h.controller._shiftMarks, []);
});

test('extension：經 VNC 連線補上的 Shift（打出的大小寫與 Caps Lock 相同）當成沒按 Shift，照常打注音', async (t) => {
  const h = createHarness({ config: { shiftLetterEnglish: true } });
  t.after(() => h.dispose());
  await h.commands.get('chineseIme.useZhuyin')();

  // 還不知道 Caps Lock 狀態時當成關著：Shift+字母卻打出小寫，表示 Shift 沒有作用（伺服器自動放開了 Shift）
  await shiftType(h, 'su', true);
  await h.typeText('3');
  // Caps Lock 關著（沒按 Shift 的字母是小寫）
  await shiftType(h, 'cl', true);
  await h.typeText('3');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你好');
  // Caps Lock 開著：Shift+字母卻打出大寫
  await h.typeText('SU3');
  await shiftType(h, 'CL');
  await h.typeText('3');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你好你好');
  // 真的按 Shift（Caps Lock 開著時打出小寫）照樣是英文
  await shiftType(h, 'ok', true);
  assert.equal(h.editor.document.getText(), '你好你好ok');
});

test('extension：Shift+字母輸入英文（拼音、倉頡）', async (t) => {
  const h = createHarness({ config: { shiftLetterEnglish: true } });
  t.after(() => h.dispose());

  // 拼音：還沒轉換的拼音先轉成中文，英文接在後面
  await h.commands.get('chineseIme.usePinyin')();
  await h.typeText('ni');
  await shiftType(h, 'PC');
  assert.equal(h.controller.scheme.view().preedit, '你PC');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), '你PC');

  // 倉頡：先送出反白的字，英文直接輸入
  await h.commands.get('chineseIme.useCangjie')();
  await h.typeText('onf');
  await shiftType(h, 'A');
  assert.equal(h.editor.document.getText(), '你PC你A');
  assert.equal(h.controller._composing(), false);
});

test('extension：組字區空的時候直接輸入的 Shift+字母也算打字，之後馬上觸發的按兩下 Shift 視為誤判', async (t) => {
  const h = createHarness({ config: { shiftLetterEnglish: true } });
  t.after(() => h.dispose());
  await h.commands.get('chineseIme.useZhuyin')();
  await shiftType(h, 'AB');
  await h.commands.get('chineseIme.toggle')('doubleTap');
  assert.equal(h.controller.enabled, true);
});

test('extension：組字中關閉分頁，組字內容捨棄、不寫進已關閉的文件；切換分頁照樣送回原位置', async (t) => {
  const h = createHarness({ initialText: 'abc' });
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ ');
  const closed = await h.closeEditor();
  assert.equal(closed.document.getText(), 'abc', '已關閉的文件沒有被修改');
  assert.equal(h.controller._composing(), false);

  // 切換到別的分頁（原本的分頁還在）：送回原位置
  const one = (await h.openEditor('first', 'one')).next;
  await h.typeText('jp6');
  const two = (await h.openEditor('second', 'two')).next;
  assert.equal(one.document.getText(), 'first文');
  assert.equal(two.document.getText(), 'second');
  assert.equal(h.controller._composing(), false);

  // 關閉分頁的同時切到另一個編輯器
  await h.typeText('5j/ ');
  const r = await h.openEditor('third', 'three', true);
  assert.equal(r.prev.document.getText(), 'second');
  assert.equal(r.next.document.getText(), 'third');
  assert.equal(h.controller._composing(), false);
});

test('extension：組字中 Ctrl+Z 復原了前面的字，組字位置跟著平移', async (t) => {
  const h = createHarness({ initialText: 'abcdef' });
  t.after(() => h.dispose());
  const P = (l, c) => new h.vscode.Position(l, c);

  await h.commands.get('chineseIme.useZhuyin')();
  h.moveSelection(0, 3, h.vscode.TextEditorSelectionChangeKind.Keyboard);
  await h.typeText('5j/ ');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), 'abc中def');
  await h.typeText('jp6');
  // 復原「中」：游標回到 abc 後面
  h.externalEdit(new h.vscode.Range(P(0, 3), P(0, 4)), '', P(0, 3));
  await h.controller.enqueue(() => {});
  assert.equal(h.controller._composing(), true, '游標沒有移開，繼續組字');
  await h.key('Enter');
  assert.equal(h.editor.document.getText(), 'abc文def');

  // 其他修改讓游標移開：在平移後的原位置送出（等剛才送出的 150ms 過去，才會當成游標移開）
  await h.typeText('su3');
  await new Promise((r) => setTimeout(r, 200));
  h.externalEdit(new h.vscode.Range(P(0, 0), P(0, 0)), 'XY\n', P(0, 0));
  await h.controller.enqueue(() => {});
  assert.equal(h.editor.document.getText(), 'XY\nabc文你def');
  assert.equal(h.controller._composing(), false);
});

test('extension：程式碼片段的欄位中按 Tab，送出組字內容後跳到下一個欄位', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ ');
  h.commandLog.length = 0;
  await h.key('SnippetNext');
  assert.equal(h.editor.document.getText(), '中');
  assert.equal(h.controller._composing(), false);
  assert.ok(h.commandLog.indexOf('jumpToNextSnippetPlaceholder') > h.commandLog.indexOf('default:type'));
  assert.ok(!h.commandLog.includes('tab'), '不插入縮排');

  // 候選字視窗開著時，Tab 照樣展開成表格
  await h.typeText('jp6');
  await h.key('Down');
  h.commandLog.length = 0;
  await h.key('SnippetNext');
  assert.ok(h.getLastQuickPick(), '開啟表格檢視');
  assert.ok(!h.commandLog.includes('jumpToNextSnippetPlaceholder'));
  assert.equal(h.controller._composing(), true);
});

test('extension：手動存檔前先送出組字內容；自動存檔不送出；未命名檔另存新檔也包含組字內容', async (t) => {
  const h = createHarness({ initialText: 'abc' });
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ jp6');
  assert.equal(await h.save(2), 'abc', '自動存檔：還在打字，不送出');
  assert.equal(h.controller._composing(), true);
  assert.equal(await h.save(1), 'abc中文');
  assert.equal(h.controller._composing(), false);

  // 未命名檔另存新檔：存的是內容相同的新文件
  await h.typeText('su3');
  const target = h.createBackgroundEditor('abc中文', 'saved');
  assert.equal(await h.save(1, target.document), 'abc中文你');
  assert.equal(h.controller._composing(), false);
  // 新檔案的分頁沿用未命名檔的游標（存檔時的修改不會移動游標）：換過去後游標移到送出的文字後面
  const P = (l, c) => new h.vscode.Position(l, c);
  target.selections = [new h.vscode.Selection(P(0, 0), P(0, 0))];
  target.selection = target.selections[0];
  await h.show(target, true);
  assert.ok(target.selection.active.isEqual(P(0, 6)));
});

test('extension：每次送出是獨立的復原步驟；組字區空的時候直接輸入的數字照常合併', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());

  await h.commands.get('chineseIme.useZhuyin')();
  await h.typeText('5j/ jp6');
  await h.key('Enter');
  await h.typeText('su3cl3');
  await h.key('Enter');
  await h.raw('1');
  await h.raw('2');
  assert.equal(h.editor.document.getText(), '中文你好12');
  assert.deepEqual(h.undoSteps(), ['中文', '你好', '12']);
});
