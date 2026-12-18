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

  let activeEditor = createEditor(opts.initialText || '');
  const selectionListeners = [];
  const editorListeners = [];
  let quickPickHandler = opts.quickPickHandler || null;
  let lastQuickPick = null;
  let focusStatusBarHook = opts.focusStatusBarHook || null;

  function createEditor(initial) {
    let lines = initial.split('\n');
    const doc = {
      uri: { toString: () => 'untitled:test' },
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
      },
    };
    const ed = {
      document: doc,
      selections: [new Selection(new Position(0, (lines[0] || '').length), new Position(0, (lines[0] || '').length))],
      selection: null,
      decorations: [],
      setDecorations(_type, decs) {
        this.decorations = decs;
      },
    };
    ed.selection = ed.selections[0];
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
    workspace: {
      getConfiguration: () => ({
        get: (k, d) => (k in configValues ? configValues[k] : d),
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      applyEdit: async (we) => {
        for (const edit of we.edits) {
          if (edit.uri === activeEditor.document.uri) {
            activeEditor.document._applyReplace(edit.range, edit.text);
            fireSelection(activeEditor, undefined);
          }
        }
        return true;
      },
    },
    window: {
      get activeTextEditor() {
        return activeEditor;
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
  assert.equal(h.editor.document.getText(), '一一，');
  assert.equal(h.controller.special.active, false);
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
