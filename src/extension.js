'use strict';
/**
 * VSCode 整合：
 *  - 開啟中文模式時接管 `type` 指令攔截按鍵；關閉時歸還（不影響其他功能）
 *  - 組字內容與候選字以裝飾（decoration）顯示在游標處，不會改動文件
 *  - 組字中才啟用的按鍵（Backspace、Enter、Esc、方向鍵…）透過 keybinding + context key 處理
 */

const vscode = require('vscode');
const { Engine, SCHEMES } = require('./engine');
const { UserModel } = require('./dictionary');

const DEFAULT_CYCLE = ['zhuyin', 'pinyin', 'cangjie', 'off'];
const NBSP = ' ';
const CARET = '▏';

/** 沒有組字時，特殊鍵要執行的原本動作 */
const DEFAULT_ACTIONS = {
  Backspace: ['deleteLeft'],
  Delete: ['deleteRight'],
  Enter: ['default:type', { text: '\n' }],
  Left: ['cursorLeft'],
  Right: ['cursorRight'],
  Up: ['cursorUp'],
  Down: ['cursorDown'],
  Home: ['cursorHome'],
  End: ['cursorEnd'],
  PageUp: ['cursorPageUp'],
  PageDown: ['cursorPageDown'],
  Escape: null,
};

function cfg() {
  return vscode.workspace.getConfiguration('chineseIme');
}

function readOptions(target) {
  const c = cfg();
  const o = target || {};
  o.pageSize = Math.min(9, Math.max(3, c.get('candidatesPerPage', 9) | 0));
  o.fullWidth = c.get('fullWidthPunctuation', true);
  o.maxSyllables = Math.min(60, Math.max(4, c.get('zhuyin.maxComposingLength', 20) | 0));
  const display = c.get('candidateDisplay', 'both');
  o.inline = display !== 'statusBar';
  o.statusBar = display !== 'inline';
  return o;
}

const spaces = (s) => s.replace(/ /g, NBSP);

function formatCandidates(c) {
  const parts = c.items.map((t, i) => (i === c.highlight ? '▶' : '') + (i + 1) + '.' + t);
  let s = NBSP + parts.join(NBSP + NBSP) + NBSP;
  if (c.pageCount > 1) s += NBSP + (c.page + 1) + '/' + c.pageCount + NBSP;
  return spaces(s);
}

class ImeController {
  /** @param {vscode.ExtensionContext} context */
  constructor(context) {
    this.context = context;
    this.disposables = [];
    this.enabled = false;
    this.engine = new Engine(context.asAbsolutePath('data'));
    this.options = readOptions();
    this.schemes = new Map();
    const saved = context.globalState.get('chineseIme.scheme');
    this.schemeId = SCHEMES[saved] ? saved : cfg().get('defaultScheme', 'zhuyin');
    this.user = new UserModel(context.globalState.get('chineseIme.userModel'), (data) => this._saveUser(data));
    this.user.enabled = cfg().get('learning', true);
    this.typeOverride = null;
    this.queue = Promise.resolve();
    this.ctx = {};
    this.renderedEditor = null;
    this.renderedSelections = [];
    this.output = vscode.window.createOutputChannel('中文輸入法');

    this.status = vscode.window.createStatusBarItem('chineseIme.status', vscode.StatusBarAlignment.Right, 100);
    this.status.name = '中文輸入法';
    this.status.command = 'chineseIme.selectScheme';

    // 候選字同步顯示在狀態列：游標在長行尾端時，行內候選字可能超出畫面
    this.candStatus = vscode.window.createStatusBarItem('chineseIme.candidates', vscode.StatusBarAlignment.Left, 1000);
    this.candStatus.name = '中文輸入法候選字';

    this.decoration = vscode.window.createTextEditorDecorationType({});

    const reg = (id, fn) => this.disposables.push(vscode.commands.registerCommand(id, fn));
    reg('chineseIme.toggle', () => this.enqueue(() => (this.enabled ? this._disable() : this._enable())));
    reg('chineseIme.enable', () => this.enqueue(() => this._enable()));
    reg('chineseIme.disable', () => this.enqueue(() => this._disable()));
    reg('chineseIme.selectScheme', () => this._pickScheme());
    reg('chineseIme.useZhuyin', () => this.enqueue(() => this._switchScheme('zhuyin')));
    reg('chineseIme.usePinyin', () => this.enqueue(() => this._switchScheme('pinyin')));
    reg('chineseIme.useCangjie', () => this.enqueue(() => this._switchScheme('cangjie')));
    reg('chineseIme.cycle', () => this.enqueue(() => this._cycle()));
    reg('chineseIme.clearLearning', () => this._clearLearning());
    reg('chineseIme.key', (name) => this.enqueue(() => this._onKey(name)));
    reg('chineseIme.typeRaw', (text) => this.enqueue(() => this._onRaw(String(text))));

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => this.enqueue(() => this._onEditorChanged(e))),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (this._composing() && e.textEditor === this.renderedEditor) this._render();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('chineseIme')) return;
        readOptions(this.options);
        this.user.enabled = cfg().get('learning', true);
        this._updateStatus();
        this._render();
      })
    );

    this._updateStatus();
    this.status.show();
    this._syncContext();
    if (cfg().get('enableOnStartup', false)) this.enqueue(() => this._enable());
  }

  /** 依序處理所有按鍵與指令，避免非同步交錯造成順序錯亂 */
  enqueue(fn) {
    const p = this.queue.then(fn).catch((err) => this._log(err));
    this.queue = p;
    return p;
  }

  get scheme() {
    return this.schemes.get(this.schemeId) || null;
  }

  _composing() {
    const s = this.scheme;
    return !!(this.enabled && s && s.isComposing());
  }

  // ---------------------------------------------------------------------------
  // 開關與切換
  // ---------------------------------------------------------------------------
  async _ensureScheme(id) {
    if (!this.engine.isLoaded(id)) {
      this.status.text = '$(sync~spin) 載入詞庫…';
      try {
        await this.engine.ensure(id);
      } catch (err) {
        this._log(err);
        vscode.window.showErrorMessage('中文輸入法：詞庫載入失敗，' + err.message);
        this._updateStatus();
        return false;
      }
    }
    if (!this.schemes.has(id)) this.schemes.set(id, this.engine.create(id, this.user, this.options));
    return true;
  }

  _installTypeOverride() {
    if (this.typeOverride) return true;
    try {
      this.typeOverride = vscode.commands.registerCommand('type', (args) => this.enqueue(() => this._onType(args)));
      return true;
    } catch (err) {
      this._log(err);
      vscode.window.showErrorMessage(
        '中文輸入法無法啟用：另一個擴充功能（例如 Vim 模擬器）已經接管了鍵盤輸入。請先停用該擴充功能。'
      );
      return false;
    }
  }

  async _enable() {
    if (this.enabled) return;
    if (!(await this._ensureScheme(this.schemeId))) return;
    if (!this._installTypeOverride()) return;
    this.enabled = true;
    this._updateStatus();
    this._afterChange();
  }

  async _disable() {
    if (!this.enabled) return;
    await this._commitPending(true);
    this.enabled = false;
    if (this.typeOverride) {
      this.typeOverride.dispose();
      this.typeOverride = null;
    }
    this._updateStatus();
    this._afterChange();
  }

  async _switchScheme(id) {
    if (!SCHEMES[id]) return;
    if (id !== this.schemeId) {
      await this._commitPending(false);
      if (!(await this._ensureScheme(id))) return;
      this.schemeId = id;
      this.context.globalState.update('chineseIme.scheme', id);
    }
    if (!this.enabled) await this._enable();
    this._updateStatus();
    this._afterChange();
  }

  /** Shift+Space 的切換順序（設定 chineseIme.cycleOrder），'off' 代表英文 */
  _cycleOrder() {
    const raw = cfg().get('cycleOrder');
    const order = [];
    for (const id of Array.isArray(raw) ? raw : []) {
      if ((id === 'off' || SCHEMES[id]) && !order.includes(id)) order.push(id);
    }
    return order.length ? order : DEFAULT_CYCLE;
  }

  /** 依序切換：中(注音) → 中(拼音) → 中(倉頡) → 英 → … */
  async _cycle() {
    const order = this._cycleOrder();
    const current = this.enabled ? this.schemeId : 'off';
    const next = order[(order.indexOf(current) + 1) % order.length];
    if (next === 'off') await this._disable();
    else await this._switchScheme(next);
  }

  _cycleHint() {
    return this._cycleOrder()
      .map((id) => (id === 'off' ? '英' : '中(' + SCHEMES[id].label + ')'))
      .join(' → ');
  }

  async _pickScheme() {
    const items = Object.entries(SCHEMES).map(([id, s]) => ({
      label: (this.enabled && id === this.schemeId ? '$(check) ' : '') + s.label,
      description: s.detail,
      id,
    }));
    items.push({ label: (this.enabled ? '' : '$(check) ') + '英文', description: '關閉中文輸入法', id: 'off' });
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: '選擇輸入法（Shift+Space 依序切換：' + this._cycleHint() + '）',
    });
    if (!pick) return;
    await this.enqueue(() => (pick.id === 'off' ? this._disable() : this._switchScheme(pick.id)));
  }

  async _clearLearning() {
    const ok = await vscode.window.showWarningMessage('確定要清除所有選字學習記錄嗎？', { modal: true }, '清除');
    if (ok !== '清除') return;
    this.user.clear();
    vscode.window.setStatusBarMessage('$(check) 已清除選字學習記錄', 3000);
  }

  // ---------------------------------------------------------------------------
  // 按鍵處理
  // ---------------------------------------------------------------------------
  async _onType(args) {
    const text = args && typeof args.text === 'string' ? args.text : '';
    const s = this.scheme;
    const editor = vscode.window.activeTextEditor;
    if (!this.enabled || !s || !editor) return vscode.commands.executeCommand('default:type', args);

    if (text === '\n' || text === '\r\n') {
      if (s.isComposing()) return this._onKey('Enter');
      return vscode.commands.executeCommand('default:type', args);
    }
    if ([...text].length !== 1) {
      // 多個字元（例如其他擴充功能呼叫 type）：先送出組字內容，再原樣輸入
      if (s.isComposing()) await this._insert(s.flush());
      await vscode.commands.executeCommand('default:type', args);
      this._afterChange();
      return;
    }
    const wasComposing = s.isComposing();
    const res = s.handle({ kind: 'char', ch: text, lastChar: this._lastChar(editor) });
    await this._apply(res, null);
    if (!wasComposing && s.isComposing()) {
      // 組字不會修改文件，VSCode 會把該分頁視為未編輯（預覽分頁或空白的未命名檔）而在開啟其他檔案時直接關閉；
      // 比照一般打字，開始組字時固定分頁
      try {
        await vscode.commands.executeCommand('workbench.action.keepEditor');
      } catch (err) {
        this._log(err);
      }
    }
  }

  async _onKey(name) {
    const s = this.scheme;
    if (!this._composing()) return this._runDefault(name);
    await this._apply(s.handle({ kind: 'key', name }), name);
  }

  async _onRaw(text) {
    const s = this.scheme;
    const pre = s && s.isComposing() ? s.flush() : '';
    await this._insert(pre + text);
    this._afterChange();
  }

  async _apply(res, keyName) {
    if (res.bell) vscode.window.setStatusBarMessage('$(info) ' + res.bell, 2500);
    if (res.passthrough && keyName) await this._runDefault(keyName);
    if (res.commit) await this._insert(res.commit);
    this._afterChange();
  }

  _runDefault(name) {
    const action = DEFAULT_ACTIONS[name];
    if (action) return vscode.commands.executeCommand(action[0], action[1]);
    return undefined;
  }

  async _insert(text) {
    if (!text) return;
    await vscode.commands.executeCommand('default:type', { text });
  }

  async _commitPending(raw) {
    const s = this.scheme;
    if (!s || !s.isComposing()) return;
    const text = raw && typeof s.flushRaw === 'function' ? s.flushRaw() : s.flush();
    await this._insert(text);
  }

  /** 切換到別的編輯器時，把未送出的組字內容送回原本的位置 */
  async _onEditorChanged(editor) {
    const s = this.scheme;
    const prev = this.renderedEditor;
    if (prev && prev !== editor) {
      const selections = this.renderedSelections;
      this._clearRender();
      if (s && s.isComposing()) {
        const text = s.flush();
        if (text && !prev.document.isClosed) {
          const we = new vscode.WorkspaceEdit();
          for (const sel of selections) we.replace(prev.document.uri, sel, text);
          await vscode.workspace.applyEdit(we);
        }
      }
    }
    this._afterChange();
  }

  _lastChar(editor) {
    const pos = editor.selection.active;
    if (pos.character === 0) return '';
    return editor.document.lineAt(pos.line).text.charAt(pos.character - 1);
  }

  // ---------------------------------------------------------------------------
  // 畫面
  // ---------------------------------------------------------------------------
  _afterChange() {
    this._render();
    this._syncContext();
  }

  _clearRender() {
    if (this.renderedEditor) this.renderedEditor.setDecorations(this.decoration, []);
    this.renderedEditor = null;
    this.candStatus.hide();
  }

  _render() {
    const active = vscode.window.activeTextEditor;
    if (!this._composing()) {
      this._clearRender();
      if (active) active.setDecorations(this.decoration, []);
      return;
    }
    // 組字期間固定在開始組字的編輯器；切換編輯器時由 _onEditorChanged 把內容送回原處，
    // 這裡不跟著搬移（各版本 VSCode 的事件先後順序不同）
    if (this.renderedEditor && this.renderedEditor !== active) return;
    const editor = active;
    if (!editor) return;
    const v = this.scheme.view();
    let pre = v.preedit;
    if (v.caret !== null && v.caret !== undefined) pre = pre.slice(0, v.caret) + CARET + pre.slice(v.caret);

    // 狀態列寬度有限，只放候選字（組字文字已顯示在游標旁）
    if (this.options.statusBar && v.candidates) {
      const c = v.candidates;
      let text = c.items.map((t, i) => (i === c.highlight ? '▶' : '') + (i + 1) + '.' + t).join(' ');
      if (c.pageCount > 1) text += `  ${c.page + 1}/${c.pageCount}`;
      this.candStatus.text = '$(list-ordered) ' + text.replace(/\$\(/g, '$​(');
      this.candStatus.tooltip = '組字：' + pre;
      this.candStatus.show();
    } else this.candStatus.hide();

    if (!this.options.inline) {
      // 只在狀態列顯示候選字時，行內仍顯示組字文字
      v.candidates = null;
    }
    const preeditStyle = {
      contentText: spaces(pre) || NBSP,
      textDecoration: 'underline',
      color: new vscode.ThemeColor('editor.foreground'),
      backgroundColor: new vscode.ThemeColor('editor.wordHighlightStrongBackground'),
    };
    const decorations = editor.selections.map((sel, idx) => {
      const renderOptions = { before: preeditStyle };
      if (idx === 0 && v.candidates) {
        renderOptions.after = {
          contentText: formatCandidates(v.candidates),
          color: new vscode.ThemeColor('editorSuggestWidget.foreground'),
          backgroundColor: new vscode.ThemeColor('editorSuggestWidget.background'),
          border: '1px solid',
          borderColor: new vscode.ThemeColor('editorSuggestWidget.border'),
          margin: '0 0 0 4px',
        };
      }
      return { range: new vscode.Range(sel.active, sel.active), renderOptions };
    });
    editor.setDecorations(this.decoration, decorations);
    this.renderedEditor = editor;
    this.renderedSelections = editor.selections.map((s) => new vscode.Selection(s.anchor, s.active));
  }

  _updateStatus() {
    const label = SCHEMES[this.schemeId] ? SCHEMES[this.schemeId].label : '';
    this.status.text = this.enabled ? `$(keyboard) 中·${label}` : '$(keyboard) 英';
    this.status.tooltip =
      (this.enabled ? `中文輸入法：${label}` : '中文輸入法：關閉（英文）') +
      `\nShift+Space 依序切換：${this._cycleHint()}\n點此選擇輸入法`;
  }

  _syncContext() {
    this._setContext('chineseIme.active', this.enabled);
    this._setContext('chineseIme.composing', this._composing());
    this._setContext('chineseIme.scheme', this.schemeId);
  }

  _setContext(key, value) {
    if (this.ctx[key] === value) return;
    this.ctx[key] = value;
    vscode.commands.executeCommand('setContext', key, value);
  }

  // ---------------------------------------------------------------------------
  _saveUser(data) {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.context.globalState.update('chineseIme.userModel', data), 1000);
  }

  _log(err) {
    this.output.appendLine(`[${new Date().toISOString()}] ${err && err.stack ? err.stack : err}`);
  }

  dispose() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this.context.globalState.update('chineseIme.userModel', this.user.data);
    }
    if (this.typeOverride) this.typeOverride.dispose();
    this.decoration.dispose();
    this.status.dispose();
    this.candStatus.dispose();
    this.output.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

let controller = null;

function activate(context) {
  controller = new ImeController(context);
  context.subscriptions.push(controller);
  return controller;
}

function deactivate() {
  controller = null;
}

module.exports = { activate, deactivate };
