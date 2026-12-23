'use strict';
/**
 * VSCode 整合：
 *  - 啟動時接管 `type` 指令，英文且半形模式時直接轉交原本的輸入，避免切換後漏字
 *  - 組字內容與候選字以裝飾（decoration）顯示在游標處，不會改動文件
 *  - 組字中才啟用的按鍵（Backspace、Enter、Esc、方向鍵、Tab…）透過 keybinding + context key 處理
 *  - 切換鍵比照微軟注音：按兩下 Shift 切換中／英（VSCode 無法偵測單按 Shift）、
 *    Shift+Space 切換全形／半形（只在中文模式，英文模式照常輸入空白）、
 *    按兩下 Ctrl（或 Ctrl+Shift+Space）切換注音／拼音／倉頡
 *  - 設定 shiftLetterEnglish 開啟時，中文模式下 Shift+字母輸入英文（參考微軟注音；大小寫照系統打出的字）
 */

const vscode = require('vscode');
const { Engine, SCHEMES } = require('./engine');
const { UserModel } = require('./dictionary');
const { SpecialInput } = require('./special');
const { fullWidthText } = require('./punctuation');
const { LAYOUT, TONES } = require('./schemes/zhuyin');

/**
 * 系統輸入法（Windows 的微軟注音在中文模式）被強迫結束組字時，會把注音符號直接送出。
 * 換回原本的按鍵（標準／大千排列），交給本擴充功能的輸入法處理。
 */
const OS_IME_KEYS = {};
for (const [key, sym] of Object.entries(LAYOUT)) OS_IME_KEYS[sym] = key;
for (const [key, sym] of Object.entries(TONES)) OS_IME_KEYS[sym] = key;

/** 把系統輸入法送來的文字換回按鍵；含其他字元時回傳 null */
function toKeystrokes(text) {
  let out = '';
  for (const ch of text) {
    if (OS_IME_KEYS[ch]) out += OS_IME_KEYS[ch];
    else if (/^[\x20-\x7e]$/.test(ch)) out += ch;
    else return null;
  }
  return out;
}

const SCHEME_IDS = Object.keys(SCHEMES);

/** 用來讓編輯器暫時失去焦點、結束系統輸入法組字的指令（依序找第一個存在的） */
const BLUR_COMMANDS = [
  'workbench.action.focusStatusBar',
  'workbench.action.focusActivityBar',
  'workbench.action.focusTitleBar',
  'workbench.action.focusBanner',
];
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
  Tab: ['tab'],
  SnippetNext: ['jumpToNextSnippetPlaceholder'],
  Paste: ['editor.action.clipboardPasteAction'],
  Escape: null,
};

/** 英文模式下組字區還有內容時，按這些鍵先送出組字內容，再執行原本的動作 */
const ENGLISH_COMMIT_KEYS = new Set(['Up', 'Down', 'PageUp', 'PageDown']);

// 按兩下 Shift／Ctrl 時，距離上一個按鍵少於這個時間（毫秒）就視為打字時的誤判。
// 真正按兩下修飾鍵：放開最後一個字、按下放開再按下放開修飾鍵，一般要 250 毫秒以上
const DOUBLE_TAP_GUARD_MS = 200;

// Shift+字母的記號多久內有效（毫秒）。記號在按下按鍵時送到，那個按鍵打出的字（type）緊接著送到；
// 沒有送來 type 的按鍵（例如在唯讀的編輯器中）留下的記號，過期後丟掉
const SHIFT_MARK_TTL_MS = 1000;

function cfg() {
  return vscode.workspace.getConfiguration('chineseIme');
}

function readOptions(target) {
  const c = cfg();
  const o = target || {};
  o.pageSize = Math.min(9, Math.max(3, c.get('candidatesPerPage', 9) | 0));
  o.fullWidth = c.get('fullWidthPunctuation', false);
  o.maxSyllables = Math.min(60, Math.max(4, c.get('zhuyin.maxComposingLength', 20) | 0));
  o.associated = c.get('associatedPhrases', false);
  o.shiftEnglish = c.get('shiftLetterEnglish', false);
  const display = c.get('candidateDisplay', 'both');
  o.inline = display !== 'statusBar';
  o.statusBar = display !== 'inline';
  return o;
}

const spaces = (s) => s.replace(/ /g, NBSP);

const isBefore = (p, q) => p.line < q.line || (p.line === q.line && p.character < q.character);

/**
 * 文件被修改（復原、其他擴充功能、格式化…）後換算原本的位置。
 * 修改範圍之前的位置不動；範圍之內的移到範圍開頭；之後的依插入、刪除的文字平移。
 */
function shiftPosition(pos, change) {
  const { start, end } = change.range;
  if (isBefore(pos, start)) return pos;
  if (isBefore(pos, end)) return start;
  const lines = change.text.split(/\r\n|\r|\n/);
  const endLine = start.line + lines.length - 1;
  const endChar = (lines.length === 1 ? start.character : 0) + lines[lines.length - 1].length;
  if (pos.line === end.line) return new vscode.Position(endLine, endChar + pos.character - end.character);
  return new vscode.Position(pos.line + endLine - end.line, pos.character);
}

/** 分頁的輸入對應的文件（文字、差異、合併、筆記本…） */
function tabUris(tab) {
  const input = (tab && tab.input) || {};
  return [input.uri, input.modified, input.original, input.result].filter(Boolean);
}

function candidateText(c, sep) {
  const parts = c.items.map((t, i) => (i === c.highlight ? '▶' : '') + (i + 1) + '.' + t);
  let s = (c.kind === 'assoc' ? '關聯詞(Shift+數字)' + sep : '') + parts.join(sep);
  if (c.pageCount > 1) s += sep + (c.page + 1) + '/' + c.pageCount;
  if (c.expanded) s += sep + '（清單中選字）';
  return s;
}

class ImeController {
  /** @param {vscode.ExtensionContext} context */
  constructor(context) {
    this.context = context;
    this.disposables = [];
    this.enabled = false;
    this.fullWidth = false;
    this.engine = new Engine(context.asAbsolutePath('data'));
    this.options = readOptions();
    // 放進組字區的數字、英文：全形模式時轉成全形（畫面與送出的內容一致）
    this.options.width = (t) => (this.fullWidth ? fullWidthText(t) : t);
    this.schemes = new Map();
    const saved = context.globalState.get('chineseIme.scheme');
    const def = cfg().get('defaultScheme', 'zhuyin');
    this.schemeId = SCHEMES[saved] ? saved : SCHEMES[def] ? def : 'zhuyin';
    this.user = new UserModel(context.globalState.get('chineseIme.userModel'), (data) => this._saveUser(data));
    this.user.enabled = cfg().get('learning', true);
    this.special = new SpecialInput((code) => this.engine.big5Lookup(code));
    this.typeOverride = null;
    this.queue = Promise.resolve();
    this.ctx = {};
    this.renderedEditor = null;
    this.renderedSelections = [];
    this.picker = null;
    this._selfEditTimers = new Set();
    this._lastKeyAt = 0;
    this._shiftMarks = []; // [{key, at}]：按著 Shift 按下的字母鍵，等打出的字（type）送到時對上
    this._capsOn = null; // Caps Lock 是否開著（由沒按 Shift 打的字母大小寫得知；還不知道時為 null）
    this._blurring = false;
    this.output = vscode.window.createOutputChannel('中文輸入法');

    this.status = vscode.window.createStatusBarItem('chineseIme.status', vscode.StatusBarAlignment.Right, 100);
    this.status.name = '中文輸入法';
    this.status.command = 'chineseIme.selectScheme';

    // 候選字同步顯示在狀態列：游標在長行尾端時，行內候選字可能超出畫面
    this.candStatus = vscode.window.createStatusBarItem('chineseIme.candidates', vscode.StatusBarAlignment.Left, 1000);
    this.candStatus.name = '中文輸入法候選字';

    this.decoration = vscode.window.createTextEditorDecorationType({});

    const reg = (id, fn) => this.disposables.push(vscode.commands.registerCommand(id, fn));
    reg('chineseIme.toggle', (src) => {
      if (this._isFalseDoubleTap(src, 'Shift')) return undefined;
      return this.enqueue(() => this._toggleChinese());
    });
    reg('chineseIme.toggleWidth', () => this.enqueue(() => this._toggleWidth()));
    reg('chineseIme.nextScheme', (src) => {
      if (this._isFalseDoubleTap(src, 'Ctrl')) return undefined;
      return this.enqueue(() => this._nextScheme());
    });
    reg('chineseIme.cycle', () => this.enqueue(() => this._cycle()));
    reg('chineseIme.enable', () => this.enqueue(() => this._enable()));
    reg('chineseIme.disable', () => this.enqueue(() => this._disable()));
    reg('chineseIme.selectScheme', () => this._pickScheme());
    reg('chineseIme.useZhuyin', () => this.enqueue(() => this._switchScheme('zhuyin')));
    reg('chineseIme.usePinyin', () => this.enqueue(() => this._switchScheme('pinyin')));
    reg('chineseIme.useCangjie', () => this.enqueue(() => this._switchScheme('cangjie')));
    reg('chineseIme.clearLearning', () => this._clearLearning());
    reg('chineseIme.key', (name) => {
      this._noteKey();
      return this.enqueue(() => this._onKey(name));
    });
    reg('chineseIme.typeRaw', (text) => {
      this._noteKey();
      return this.enqueue(() => this._onRaw(String(text)));
    });
    // Shift+字母（設定開啟時）：keybinding 的指令加 ^ 前綴，VSCode 執行指令但不攔截按鍵，
    // 字母照常由系統打出（Caps Lock 開著時是小寫）、經 type 送來。這裡只記下「這個字母是按著 Shift 打的」。
    // 英文模式也記（只用來得知 Caps Lock 狀態），切換中／英的瞬間才不會漏掉
    reg('chineseIme.shiftLetter', (key) => this._markShift(key));
    // 按 Caps Lock（同樣不攔截）：切換記下的 Caps Lock 狀態，剛切換後馬上打的 Shift+字母才判斷得對
    reg('chineseIme.capsLock', () => {
      if (this._capsOn !== null) this._capsOn = !this._capsOn;
    });

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => this.enqueue(() => this._onEditorChanged(e))),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (!this._composing() || e.textEditor !== this.renderedEditor) return;
        const K = vscode.TextEditorSelectionChangeKind;
        const userMoved = !!(K && (e.kind === K.Mouse || e.kind === K.Keyboard));
        // 本擴充功能自己送出文字造成的游標移動：只更新畫面（但明確的滑鼠／鍵盤移動仍應立即送出）
        if (this._selfEditing > 0 && !userMoved) return this._render();
        // 組字中游標被移到別處（滑鼠點擊、Ctrl+Home、移至行…）：與一般輸入法相同，先在原位置送出組字內容
        this.enqueue(() => this._commitAtRendered());
      }),
      // 組字中文件被修改（例如 Ctrl+Z 復原了組字位置前面的字）：組字位置跟著平移，送出時才不會寫到舊位置
      vscode.workspace.onDidChangeTextDocument((e) => this._onDocumentChanged(e)),
      // 組字中按 Ctrl+S：比照一般輸入法先送出組字內容再存檔（自動存檔時使用者還在打字，不送出）
      vscode.workspace.onWillSaveTextDocument((e) => this._onWillSave(e)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('chineseIme')) return;
        readOptions(this.options);
        this.user.enabled = cfg().get('learning', true);
        this._updateStatus();
        this._render();
      })
    );

    // 啟動時就接管 type，之後一直保留（英文模式直接轉交原本的輸入）。
    // 若等到切換成中文才註冊，註冊需要一點時間，切換後馬上打的字會直接以英文輸出。
    this._registerTypeOverride();
    this._registerCompositionGuard();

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

  /** 組字區有內容（含切換成英文後留下的內容） */
  _composing() {
    const s = this.scheme;
    return !!((s && s.isComposing()) || (this.enabled && this.special.active));
  }

  _flash(text) {
    vscode.window.setStatusBarMessage(text, 2500);
  }

  /** 記錄最後一次收到按鍵（打字、組字按鍵、數字鍵盤）的時間 */
  _noteKey() {
    this._lastKeyAt = Date.now();
  }

  /**
   * 按兩下 Shift／Ctrl 是否為誤判（打字時被 VSCode 誤認成按兩下修飾鍵）。
   *
   * VSCode 在「放開」按鍵時才判斷按兩下修飾鍵，兩次放開 Shift 之間「按下」別的鍵不會中斷判斷，
   * 要等那個鍵放開才會。經 VNC 連線時，伺服器為了送出正確的字元會自動放開再按下 Shift
   * （例如 Shift 按著時收到不需要 Shift 的「3」），快速打字時就變成
   * 「放開 Shift → 按下 3 → 按下 Shift → 放開 Shift」，被當成按兩下 Shift 而切成英文。
   * 真正按兩下修飾鍵時，最後一個字到第二次放開修飾鍵之間一定有一段時間；
   * 剛打完字就觸發的視為誤判。從指令面板、狀態列執行（沒有 src）不受影響。
   */
  _isFalseDoubleTap(src, modifier) {
    if (src !== 'doubleTap') return false;
    const elapsed = Date.now() - this._lastKeyAt;
    if (elapsed >= DOUBLE_TAP_GUARD_MS) return false;
    this._log(`忽略按兩下 ${modifier}：距離上一個按鍵只有 ${elapsed} 毫秒，視為打字時的誤判`);
    this._flash(`$(info) 打字中偵測到按兩下 ${modifier}，已忽略（要切換請停一下再按）`);
    return true;
  }

  /** 記下按著 Shift 按下的字母鍵（keybinding 在按下按鍵時執行，比打出字母的 type 先送到） */
  _markShift(key) {
    const k = String(key || '').toLowerCase();
    if (/^[a-z]$/.test(k)) this._shiftMarks.push({ key: k, at: Date.now() });
  }

  /**
   * type 送來的文字中，哪些字母是按著 Shift 打的：回傳與文字逐字對應的 true／false，都不是時回傳 null。
   * 記號與 type 依按鍵順序送到（VSCode 忙碌時可能把幾個按鍵合併成一次 type）；
   * 對上的記號連同前面沒對上的（沒有送來 type 的按鍵留下的）一起移除。
   *
   * 真的按著 Shift 打出的字母，大小寫與 Caps Lock 相反（平常大寫、Caps Lock 開著時小寫）。
   * 有記號但大小寫與 Caps Lock 相同，表示 Shift 沒有作用在這個字母上：經 VNC 連線時，連線路徑在按鍵前後
   * 補上 Shift（使用者沒按），VSCode 看到 Shift+字母，伺服器卻自動放開 Shift 打出小寫。這種情況當成沒按 Shift。
   */
  _takeShiftMarks(text) {
    if (!this.options.shiftEnglish || typeof text !== 'string') {
      this._shiftMarks = [];
      return null;
    }
    const now = Date.now();
    let marks = this._shiftMarks.filter((m) => now - m.at < SHIFT_MARK_TTL_MS);
    const flags = [];
    for (const ch of text) {
      let shifted = false;
      if (/^[a-zA-Z]$/.test(ch)) {
        const upper = ch !== ch.toLowerCase();
        const i = marks.findIndex((m) => m.key === ch.toLowerCase());
        if (i < 0) {
          this._capsOn = upper; // 沒按 Shift 的字母：大小寫就是 Caps Lock 的狀態
        } else {
          marks = marks.slice(i + 1);
          shifted = upper !== (this._capsOn === true);
          if (!shifted && this.enabled) this._log(`Shift+${ch.toLowerCase()} 打出的大小寫與 Caps Lock 相同，視為連線路徑補上的 Shift，當成沒按 Shift`);
        }
      }
      flags.push(shifted);
    }
    this._shiftMarks = marks;
    return flags.includes(true) ? flags : null;
  }

  // ---------------------------------------------------------------------------
  // 開關與切換
  // ---------------------------------------------------------------------------
  async _ensureScheme(id) {
    if (!SCHEMES[id]) return false;
    const needLoad = !this.engine.isLoaded(id);
    if (needLoad) this.status.text = '$(sync~spin) 載入詞庫…';
    try {
      if (needLoad) await this.engine.ensure(id);
      if (!this.schemes.has(id)) this.schemes.set(id, this.engine.create(id, this.user, this.options));
    } catch (err) {
      this._log(err);
      vscode.window.showErrorMessage('中文輸入法：詞庫載入失敗，' + err.message);
      this._updateStatus();
      return false;
    }
    return true;
  }

  _registerTypeOverride() {
    try {
      this.typeOverride = vscode.commands.registerCommand('type', (args) => {
        this._noteKey();
        // 記號要在收到 type 時馬上對（排進佇列後，之後按鍵的記號可能已經送到）
        const shifted = this._takeShiftMarks(args && args.text);
        return this.enqueue(() => this._onType(args, shifted));
      });
    } catch (err) {
      // 另一個擴充功能（例如 Vim 模擬器）已經接管了 type
      this._log(err);
      this.typeOverride = null;
    }
  }

  /**
   * 系統輸入法（例如 Windows 的微軟注音）在中文模式下開始組字時，強迫它立刻結束。
   *
   * 微軟注音即使在英文模式，Ctrl+符號（例如 Ctrl+,）也會由它輸出全形符號並開始組字，
   * 之後的按鍵都被它吃掉，VSCode 改用 replacePreviousChar 寫入英文字母，還會蓋掉前面的字。
   * 把焦點移到狀態列再移回編輯器，系統輸入法就會結束組字，按鍵回到本擴充功能。
   */
  _registerCompositionGuard() {
    const reg = (id, fn) => {
      try {
        this.disposables.push(vscode.commands.registerCommand(id, fn));
      } catch (err) {
        this._log(err); // 另一個擴充功能已接管
      }
    };
    reg('compositionStart', (args) => this._onCompositionStart(args));
    reg('compositionEnd', (args) => vscode.commands.executeCommand('default:compositionEnd', args));
    // 系統輸入法組字時，VSCode 用這兩個指令「取代游標前的字」；中文模式下會蓋掉已輸入的字，所以忽略
    reg('replacePreviousChar', (args) => this._onOsReplace('replacePreviousChar', args));
    reg('compositionType', (args) => this._onOsReplace('compositionType', args));
    this._blurCommand = null;
    vscode.commands.getCommands(true).then((all) => {
      this._blurCommand = BLUR_COMMANDS.find((c) => all.includes(c)) || null;
    });
  }

  _onOsReplace(id, args) {
    if (!this.enabled) return vscode.commands.executeCommand('default:' + id, args);
    this._log('中文模式下忽略系統輸入法的 ' + id + ' ' + JSON.stringify(args || {}));
    return undefined;
  }

  async _onCompositionStart(args) {
    await vscode.commands.executeCommand('default:compositionStart', args);
    if (!this.enabled || !this._blurCommand || this._blurring) return;
    this._blurring = true;
    try {
      this._log('系統輸入法開始組字，強迫結束（' + this._blurCommand + '）');
      await vscode.commands.executeCommand(this._blurCommand);
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    } finally {
      this._blurring = false;
    }
  }

  _canIntercept() {
    if (this.typeOverride) return true;
    vscode.window.showErrorMessage(
      '中文輸入法無法啟用：另一個擴充功能（例如 Vim 模擬器）已經接管了鍵盤輸入。請先停用該擴充功能。'
    );
    return false;
  }

  async _enable() {
    if (this.enabled) return;
    if (!this._canIntercept()) return;
    if (!(await this._ensureScheme(this.schemeId))) return;
    this.enabled = true;
    this._updateStatus();
    this._afterChange();
  }

  /**
   * 切換到英文（比照微軟注音）：沒打完的注音、倉頡碼直接刪除；已組好的字留在組字區，
   * 之後打的英文依序放進組字區，按 Enter 才一起送出。拼音還沒轉換的字母當成英文留在組字區。
   */
  async _disable() {
    if (!this.enabled) return;
    this.special.cancel();
    if (this.scheme) this.scheme.leaveChinese();
    this.enabled = false;
    this._updateStatus();
    this._afterChange();
  }

  /** 按兩下 Shift：切換中／英（切回中文時使用上次的輸入法） */
  async _toggleChinese() {
    if (this.enabled) await this._disable();
    else await this._enable();
    this._flash('$(keyboard) ' + this._modeLabel());
  }

  /** Shift+Space（中文模式）、狀態列選單：切換全形／半形 */
  async _toggleWidth() {
    if (!this.fullWidth && !this._canIntercept()) return;
    await this._commitPending();
    this.fullWidth = !this.fullWidth;
    this._updateStatus();
    this._afterChange();
    this._flash('$(keyboard) ' + (this.fullWidth ? '全形' : '半形'));
  }

  async _switchScheme(id) {
    if (!SCHEMES[id]) return;
    if (id !== this.schemeId) {
      await this._commitPending();
      if (!(await this._ensureScheme(id))) return;
      this.schemeId = id;
      this.context.globalState.update('chineseIme.scheme', id);
    }
    if (!this.enabled) await this._enable();
    this._updateStatus();
    this._afterChange();
  }

  /** 設定 chineseIme.cycleOrder 中的輸入法（略過 off 與重複），沒有設定或都無效時為全部 */
  _configuredSchemes() {
    const raw = cfg().get('cycleOrder');
    const order = [];
    for (const id of Array.isArray(raw) ? raw : []) {
      if (SCHEMES[id] && !order.includes(id)) order.push(id);
    }
    return order.length ? order : SCHEME_IDS;
  }

  /**
   * 按兩下 Ctrl／Ctrl+Shift+Space 的切換順序。
   * 1.1–1.2 版的 cycleOrder 是 Shift+Space 的中英循環（含 off），當時的說明建議只用注音的人設為
   * ["zhuyin", "off"]；1.3 起改成切換輸入法的順序後只剩注音，按了在中文模式下沒有任何反應。
   * 含 off 的舊設定只剩一個輸入法時改用全部的輸入法（明確設定 ["zhuyin"] 則照設定只用注音）。
   */
  _schemeOrder() {
    const order = this._configuredSchemes();
    const raw = cfg().get('cycleOrder');
    if (order.length < 2 && Array.isArray(raw) && raw.includes('off')) return SCHEME_IDS;
    return order;
  }

  /**
   * 按兩下 Ctrl 或 Ctrl+Shift+Space：依序切換注音／拼音／倉頡。
   * 有些 Windows 環境中 Ctrl+Shift+Space 的 Space 在送到 VSCode 前就被攔截（只收到 Ctrl、Shift），
   * 所以另外提供只用修飾鍵的「按兩下 Ctrl」。
   */
  async _nextScheme() {
    const order = this._schemeOrder();
    if (this.enabled && order.length === 1 && order[0] === this.schemeId) {
      // 切換順序只有一個輸入法：說明為什麼沒有切換，而不是看起來沒反應
      this._flash(`$(info) 切換順序只有${SCHEMES[this.schemeId].label}（設定 chineseIme.cycleOrder），沒有其他輸入法可切換`);
      return;
    }
    const i = order.indexOf(this.schemeId);
    await this._switchScheme(order[(i + 1) % order.length]);
    this._flash('$(keyboard) ' + this._modeLabel());
  }

  /** 舊版的四段循環（中(注音) → 中(拼音) → 中(倉頡) → 英），保留給自訂快速鍵使用（照舊設定，含 ["zhuyin", "off"]） */
  async _cycle() {
    const order = this._configuredSchemes().concat('off');
    const current = this.enabled ? this.schemeId : 'off';
    const next = order[(order.indexOf(current) + 1) % order.length];
    if (next === 'off') await this._disable();
    else await this._switchScheme(next);
  }

  async _pickScheme() {
    const items = Object.entries(SCHEMES).map(([id, s]) => ({
      label: (this.enabled && id === this.schemeId ? '$(check) ' : '') + s.label,
      description: s.detail,
      id,
    }));
    items.push({ label: (this.enabled ? '' : '$(check) ') + '英文', description: '關閉中文輸入法', id: 'off' });
    items.push({ label: (this.fullWidth ? '$(check) ' : '') + '全形', description: 'Shift+Space', id: 'width' });
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: '選擇輸入法（按兩下 Shift 切換中／英、按兩下 Ctrl 切換輸入法）',
    });
    if (!pick) return;
    await this.enqueue(async () => {
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      if (pick.id === 'off') return this._disable();
      if (pick.id === 'width') return this._toggleWidth();
      return this._switchScheme(pick.id);
    });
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
  /** @param {boolean[]|null} [shifted] 每個字是否按著 Shift 打的字母（見 _takeShiftMarks） */
  async _onType(args, shifted = null) {
    const text = args && typeof args.text === 'string' ? args.text : '';
    const editor = vscode.window.activeTextEditor;
    if (!editor) return vscode.commands.executeCommand('default:type', args);

    const s = this.scheme;
    if (!this.enabled) {
      if (s && s.isComposing()) return this._typeIntoComposition(s, args, text);
      // 英文模式：全形時把英數字與符號轉成全形
      if (this.fullWidth && /^[\x20-\x7e]+$/.test(text)) return this._insert(fullWidthText(text), false);
      return vscode.commands.executeCommand('default:type', args);
    }
    if (!s) return vscode.commands.executeCommand('default:type', args);

    if (text === '\n' || text === '\r\n') {
      if (this._composing()) return this._onKey('Enter');
      return vscode.commands.executeCommand('default:type', args);
    }
    const keys = toKeystrokes(text);
    if (keys !== null && keys !== text) {
      // 系統輸入法（Windows 微軟注音在中文模式）送來的注音符號：換回按鍵
      if (!this._warnedOsIme) {
        this._warnedOsIme = true;
        this._flash('$(info) Windows 的輸入法目前在中文模式，建議切換成英文；本擴充功能會自動處理');
      }
      for (const ch of keys) await this._onType({ text: ch });
      return;
    }
    if ([...text].length !== 1 && keys !== null) {
      // VSCode 忙碌時可能把連續的按鍵合併成一次 type 送來，逐字交給輸入法處理
      const chars = [...text];
      for (let i = 0; i < chars.length; i++) await this._onType({ text: chars[i] }, shifted && [shifted[i]]);
      return;
    }
    if ([...text].length !== 1) {
      // 其他多個字元（例如其他擴充功能送來的中文）：先送出組字內容，再原樣輸入
      this.special.cancel();
      if (s.isComposing()) await this._commit(s.flush());
      await vscode.commands.executeCommand('default:type', args);
      this._afterChange();
      return;
    }
    if (shifted && shifted[0] && this.options.shiftEnglish) {
      // Shift+字母（設定開啟）：參考微軟注音輸入英文，大小寫照系統打出的字（平常大寫，Caps Lock 開著時小寫）。
      // 與 Shift 符號相同：組字區有內容時放進組字區，否則直接輸入
      return this._onRaw(text);
    }

    const wasComposing = this._composing();
    if (this.special.active) {
      await this._applySpecial(this.special.handle({ kind: 'char', ch: text }));
    } else if (text === '`') {
      // ` 開頭的特殊輸入（全形符號、Unicode、Big5）：刪除沒打完的注音，結果比照符號放進組字區
      if (s.discardPartial) s.discardPartial();
      this.special.start();
      this._afterChange();
    } else {
      await this._apply(s.handle({ kind: 'char', ch: text, lastChar: this._lastChar(editor) }), null);
    }
    await this._keepEditorIfStarted(wasComposing);
  }

  /**
   * 組字不會修改文件，VSCode 會把該分頁視為未編輯（預覽分頁或空白的未命名檔）而在開啟其他檔案時直接關閉；
   * 比照一般打字，開始組字時固定分頁
   */
  async _keepEditorIfStarted(wasComposing) {
    if (wasComposing || !this._composing()) return;
    try {
      await vscode.commands.executeCommand('workbench.action.keepEditor');
    } catch (err) {
      this._log(err);
    }
  }

  /**
   * 英文模式下組字區還有切換前組好的字（比照微軟注音）：
   * 打的英文、數字、符號依序放進組字區，按 Enter 才一起送出
   */
  async _typeIntoComposition(s, args, text) {
    if (text === '\n' || text === '\r\n') return this._onKey('Enter');
    const chars = [...text];
    const printable = chars.length === 1 && text >= ' ' && text !== '\x7f';
    if (printable || /^[\x20-\x7e]+$/.test(text)) {
      // VSCode 忙碌時合併送來的多個按鍵逐字處理
      for (const ch of chars) await this._apply(s.insertLiteral(ch), null);
      return;
    }
    // 其他多個字元（例如其他擴充功能送來的文字）：先送出組字內容，再原樣輸入
    await this._commitPending();
    await vscode.commands.executeCommand('default:type', args);
    this._afterChange();
  }

  async _onKey(name) {
    // 程式碼片段的欄位中按 Tab（keybinding 只在有下一個欄位時送來 SnippetNext）
    const snippetTab = name === 'SnippetNext';
    if (this.enabled && this.special.active) {
      if (name === 'Escape' || name === 'Backspace' || name === 'Enter') {
        await this._applySpecial(this.special.handle({ kind: 'key', name }));
        return;
      }
      this.special.cancel();
      this._afterChange();
    }
    const s = this.scheme;
    if (!this._composing()) return this._runDefault(name);
    if (name === 'Paste') {
      // 組字中貼上：與一般輸入法相同，先送出組字內容再貼上
      await this._commitPending();
      await vscode.commands.executeCommand('editor.action.clipboardPasteAction');
      this._afterChange();
      return;
    }
    if (!this.enabled && ENGLISH_COMMIT_KEYS.has(name)) {
      // 英文模式不選字：↑↓ 等鍵先送出組字內容，再移動游標
      await this._commitPending();
      this._afterChange();
      return this._runDefault(name);
    }
    const res = s.handle({ kind: 'key', name: snippetTab ? 'Tab' : name });
    if (snippetTab && res.passthrough) {
      // 送出組字內容後跳到下一個欄位，而不是插入縮排（候選字視窗開著時 Tab 照樣是表格檢視）
      await this._apply(res, null);
      return this._runDefault(name);
    }
    await this._apply(res, name);
    if (s.cand && s.cand.expanded && !this.picker) this._openTablePicker(s);
  }

  async _onRaw(text) {
    if (this.enabled && this.special.active && /^[\x20-\x7e]$/.test(text)) {
      await this._applySpecial(this.special.handle({ kind: 'char', ch: text }));
      return;
    }
    const s = this.scheme;
    this.special.cancel();
    if (s && s.isComposing()) {
      // 數字鍵盤、Ctrl + 符號：依序放進組字區，按 Enter 才送出（沒打完的注音刪除）
      await this._apply(s.insertLiteral(text), null);
      return;
    }
    if (s && this.enabled && !/^[\x00-\x7f]*$/.test(text)) {
      // 中文模式下 Ctrl + 符號打的中文標點：組字區沒有內容也放進組字區（有底線，按 Enter 才送出）。
      // 數字鍵盤（ASCII）照常直接輸入；倉頡沒有放符號的組字區，insertLiteral 會直接送出
      await this._apply(s.insertLiteral(text), null);
      await this._keepEditorIfStarted(false);
      return;
    }
    await this._insert(text);
    this._afterChange();
  }

  /** ` 特殊輸入的結果：比照符號，組字區有內容時依序放進組字區，否則直接輸入（直接輸入時不做全形轉換） */
  async _applySpecial(res) {
    const s = this.scheme;
    if (res.commit && s && s.isComposing()) {
      if (res.bell) this._flash('$(info) ' + res.bell);
      await this._apply(s.insertLiteral(res.commit), null);
      return;
    }
    await this._apply(res, null, false);
  }

  async _apply(res, keyName, convert = true) {
    if (res.bell) this._flash('$(info) ' + res.bell);
    if (res.commit) await this._commit(res.commit, convert);
    if (res.passthrough && keyName) await this._runDefault(keyName);
    this._afterChange();
  }

  /**
   * 送出輸入法的文字，每次送出是一個獨立的復原步驟。
   * VSCode 會把連續打字合併成一個復原步驟（英文靠空白分段），中文沒有空白，
   * 不分段的話連續送出的整段中文會被一次 Ctrl+Z 全部復原。
   */
  async _commit(text, convert = true) {
    if (!text) return;
    await this._insert(text, convert);
    await this._pushUndoStop();
  }

  /**
   * 在剛送出的文字後面加上復原分界點：送一個空的修改並要求之後分段。
   * 空的修改併入剛才打字的復原步驟、不會改動文件，也不會多出一個空的復原步驟。
   */
  async _pushUndoStop() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || typeof editor.edit !== 'function') return;
    const pos = editor.selection.active;
    try {
      await editor.edit((eb) => eb.insert(pos, ''), { undoStopBefore: false, undoStopAfter: true });
    } catch (err) {
      this._log(err);
    }
  }

  _runDefault(name) {
    const action = DEFAULT_ACTIONS[name];
    if (action) return vscode.commands.executeCommand(action[0], action[1]);
    return undefined;
  }

  /** 插入文字；全形模式下把英數字與符號轉成全形 */
  async _insert(text, convert = true) {
    if (!text) return;
    if (convert && this.fullWidth) text = fullWidthText(text);
    await this._selfEdit(() => vscode.commands.executeCommand('default:type', { text }));
  }

  /** 標記「本擴充功能自己修改文件」，期間（含稍後送達的游標事件）不當成使用者移動游標 */
  async _selfEdit(fn) {
    this._selfEditing = (this._selfEditing || 0) + 1;
    try {
      return await fn();
    } finally {
      const timer = setTimeout(() => {
        this._selfEditTimers.delete(timer);
        this._selfEditing--;
      }, 150);
      this._selfEditTimers.add(timer);
    }
  }

  async _commitPending() {
    this.special.cancel();
    const s = this.scheme;
    if (!s || !s.isComposing()) return;
    await this._commit(s.flush());
  }

  /**
   * 表格檢視（Tab／→）：VSCode 無法在游標旁顯示多列的視窗，
   * 改用清單選單顯示全部候選字（可用方向鍵或輸入文字篩選）
   */
  _openTablePicker(s) {
    const qp = vscode.window.createQuickPick();
    this.picker = qp;
    const items = s.cand.items.map((it, i) => ({
      label: it.text,
      description: it.reading ? '注音' : '',
      index: i,
    }));
    qp.items = items;
    qp.placeholder = '選擇候選字（↑↓ 移動、Enter 選取、輸入文字篩選、Esc 取消）';
    let accepted = null;
    qp.onDidAccept(() => {
      accepted = qp.activeItems[0] || qp.selectedItems[0] || null;
      qp.hide();
    });
    qp.onDidHide(() => {
      this.picker = null;
      qp.dispose();
      this.enqueue(async () => {
        // 舊版 VSCode 關閉清單後不一定會把焦點還給編輯器，之後送出的文字會打不進去
        await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
        if (s.cand) s.cand.expanded = false;
        if (accepted && s === this.scheme) await this._apply(s.selectAt(accepted.index), null);
        else if (this._selectionMoved()) await this._commitAtRendered();
        else this._afterChange();
      });
    });
    qp.show();
    // 舊版 VSCode 在顯示前設定的反白項目會被忽略，所以顯示後再設定
    qp.activeItems = [items[s.cand.index]];
  }

  _selectionMoved() {
    const ed = this.renderedEditor;
    if (!ed) return false;
    const selections = this.renderedSelections;
    const cur = ed.selections;
    return !(selections.length === cur.length && selections.every((sel, i) => sel.isEqual(cur[i])));
  }

  /** 游標被移到別處時，在原本的位置送出組字內容 */
  async _commitAtRendered() {
    const s = this.scheme;
    const ed = this.renderedEditor;
    if (!ed || !s || !this._composing()) return;
    // 游標沒動（例如 Ctrl+Z 復原了前面的字，組字位置已跟著平移）：繼續組字，重畫即可
    if (!this._selectionMoved()) return this._render();
    await this._writeAt(ed.document, this.renderedSelections);
    this._clearRender();
    this._afterChange();
  }

  /** 切換到別的編輯器時，把未送出的組字內容送回原本的位置；組字中關閉了分頁則捨棄 */
  async _onEditorChanged(editor) {
    const prev = this.renderedEditor;
    if (prev && prev !== editor) {
      const selections = this.renderedSelections;
      this._clearRender();
      if (this._isOpen(prev)) {
        await this._writeAt(prev.document, selections);
      } else {
        // 寫進已關閉的文件會留下看不到的未存檔修改（重新開啟或關閉 VSCode 時才冒出來）
        if (this._takeText()) this._log('組字中關閉了分頁，捨棄組字內容');
      }
    }
    this._restoreCursorAfterSaveAs(editor);
    this._afterChange();
  }

  /** 取出組字內容並清空組字區（全形模式時轉成全形） */
  _takeText() {
    this.special.cancel();
    const s = this.scheme;
    const text = s && s.isComposing() ? s.flush() : '';
    return this.fullWidth ? fullWidthText(text) : text;
  }

  /** 把組字內容寫到指定的位置（游標已移開或換了編輯器時使用），組字區清空 */
  async _writeAt(doc, selections) {
    const text = this._takeText();
    if (!text || doc.isClosed) return;
    const we = new vscode.WorkspaceEdit();
    for (const sel of selections) we.replace(doc.uri, sel, text);
    await this._selfEdit(() => vscode.workspace.applyEdit(we));
  }

  /**
   * 編輯器是否還開著：切換分頁、換到別的編輯器群組時為 true，關閉分頁時為 false。
   * 文件在分頁關閉後還會留在記憶體一段時間（isClosed 仍是 false），所以改看分頁。
   */
  _isOpen(editor) {
    const doc = editor.document;
    if (doc.isClosed) return false;
    if ((vscode.window.visibleTextEditors || []).includes(editor)) return true;
    const groups = vscode.window.tabGroups;
    if (!groups || !groups.all) return true; // VSCode 1.67 以前沒有分頁 API，無法判斷，照舊送回原位置
    const key = doc.uri.toString();
    const cell = doc.uri.scheme === 'vscode-notebook-cell'; // 筆記本的儲存格：比對筆記本檔案
    return groups.all.some((g) =>
      g.tabs.some((tab) => tabUris(tab).some((u) => u.toString() === key || (cell && u.path === doc.uri.path)))
    );
  }

  /** 組字中文件被修改：組字位置依修改內容平移 */
  _onDocumentChanged(e) {
    const ed = this.renderedEditor;
    if (!ed || e.document !== ed.document || !e.contentChanges.length || !this._composing()) return;
    const shift = (pos) => e.contentChanges.reduce((p, c) => shiftPosition(p, c), pos);
    this.renderedSelections = this.renderedSelections.map((sel) => new vscode.Selection(shift(sel.anchor), shift(sel.active)));
  }

  /** 手動存檔（Ctrl+S、選單）前先送出組字內容，存檔的內容才會包含畫面上看到的字 */
  _onWillSave(e) {
    const K = vscode.TextDocumentSaveReason;
    if (!K || e.reason !== K.Manual) return;
    const ed = this.renderedEditor;
    if (!ed || !this._composing()) return;
    if (e.document === ed.document) {
      e.waitUntil(this.enqueue(() => this._commitBeforeSave(ed)));
    } else if (ed.document.isUntitled && e.document.getText() === ed.document.getText()) {
      // 未命名檔另存新檔：存的是新的文件，組字內容直接加進要存的內容
      e.waitUntil(this.enqueue(() => this._commitIntoSaveAs(ed, e.document)));
    }
  }

  async _commitBeforeSave(ed) {
    if (ed !== this.renderedEditor || !this._composing()) return;
    if (ed === vscode.window.activeTextEditor && !this._selectionMoved()) await this._commitPending();
    else await this._writeAt(ed.document, this.renderedSelections);
    this._clearRender();
    this._afterChange();
  }

  _commitIntoSaveAs(ed, target) {
    if (ed !== this.renderedEditor || !this._composing()) return [];
    const selections = this.renderedSelections;
    const text = this._takeText();
    this._clearRender();
    this._afterChange();
    if (!text) return [];
    // 存檔時套用的修改不會移動游標：記下送出後的位置，新檔案的分頁出現時把游標移到送出的文字後面
    const ends = [];
    const sorted = selections.slice().sort((a, b) => (isBefore(a.start, b.start) ? 1 : -1));
    for (const sel of sorted) {
      const change = { range: sel, text };
      for (let i = 0; i < ends.length; i++) ends[i] = shiftPosition(ends[i], change);
      ends.push(shiftPosition(sel.end, change));
    }
    this._cursorAfterSaveAs = { uri: target.uri.toString(), positions: ends, until: Date.now() + 10000 };
    return selections.map((sel) => vscode.TextEdit.replace(new vscode.Range(sel.start, sel.end), text));
  }

  /** 另存新檔後換成新檔案的分頁：游標移到送出的文字後面 */
  _restoreCursorAfterSaveAs(editor) {
    const pending = this._cursorAfterSaveAs;
    if (!pending || !editor) return;
    if (Date.now() > pending.until) {
      this._cursorAfterSaveAs = null;
      return;
    }
    if (editor.document.uri.toString() !== pending.uri) return;
    this._cursorAfterSaveAs = null;
    editor.selections = pending.positions.map((p) => new vscode.Selection(p, p));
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

  /** 要顯示的組字內容；` 特殊輸入時，把輸入中的碼插在組字區的游標處（結果會放在那裡） */
  _view() {
    const s = this.scheme;
    if (!this.special.active) return s.view();
    const sv = this.special.view();
    if (!s || !s.isComposing()) return sv;
    const cv = s.view();
    const at = cv.caret === null || cv.caret === undefined ? cv.preedit.length : cv.caret;
    return {
      preedit: cv.preedit.slice(0, at) + sv.preedit + cv.preedit.slice(at),
      caret: at === cv.preedit.length ? null : at + sv.preedit.length,
      candidates: null,
    };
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
    const v = this._view();
    let pre = v.preedit;
    if (v.caret !== null && v.caret !== undefined) pre = pre.slice(0, v.caret) + CARET + pre.slice(v.caret);

    // 狀態列寬度有限，只放候選字（組字文字已顯示在游標旁）
    if (this.options.statusBar && v.candidates) {
      this.candStatus.text = '$(list-ordered) ' + candidateText(v.candidates, ' ').replace(/\$\(/g, '$​(');
      this.candStatus.tooltip = '組字：' + pre;
      this.candStatus.show();
    } else this.candStatus.hide();

    const cands = this.options.inline ? v.candidates : null;
    const preeditStyle = {
      contentText: spaces(pre) || NBSP,
      textDecoration: 'underline',
      color: new vscode.ThemeColor('editor.foreground'),
      backgroundColor: new vscode.ThemeColor('editor.wordHighlightStrongBackground'),
    };
    const decorations = editor.selections.map((sel, idx) => {
      const renderOptions = { before: preeditStyle };
      if (idx === 0 && cands) {
        renderOptions.after = {
          contentText: spaces(NBSP + candidateText(cands, NBSP + NBSP) + NBSP),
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

  _modeLabel() {
    const label = SCHEMES[this.schemeId] ? SCHEMES[this.schemeId].label : '';
    return (this.enabled ? `中·${label}` : '英') + (this.fullWidth ? '·全形' : '');
  }

  _updateStatus() {
    this.status.text = '$(keyboard) ' + this._modeLabel();
    this.status.tooltip =
      '中文輸入法：' + this._modeLabel() +
      '\n按兩下 Shift：切換中／英' +
      '\nShift+Space：切換全形／半形（中文模式）' +
      '\n按兩下 Ctrl（或 Ctrl+Shift+Space）：切換輸入法（' + this._schemeOrder().map((id) => SCHEMES[id].label).join('→') + '）' +
      (this.options.shiftEnglish ? '\nShift+字母：輸入英文（Caps Lock 開著時為小寫）' : '') +
      '\n點此選擇輸入法';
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
    for (const t of this._selfEditTimers) clearTimeout(t);
    this._selfEditTimers.clear();
    if (this.typeOverride) this.typeOverride.dispose();
    if (this.picker) this.picker.dispose();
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
