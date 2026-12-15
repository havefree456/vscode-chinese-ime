# VSCode 中文輸入法（注音／拼音／倉頡）

不需要在作業系統安裝中文輸入法（fcitx、ibus），直接在 VSCode 編輯器裡輸入繁體中文。
適合 RHEL 等沒有中文輸入法、又無法連網安裝套件的封閉環境。

- **注音**：標準（大千）鍵盤排列，整句智慧選字（詞庫與選字演算法來自小麥注音）
- **拼音**：漢語拼音，不需打聲調，支援整句轉換與簡拼（例如 `zgr` → 中國人）
- **倉頡**：倉頡碼（來自 Unicode Unihan），`*` 為萬用字元
- 詞庫全部內建，**完全離線**，沒有任何外部相依套件
- 輸入過程不會改動文件內容，組字與候選字以浮動文字顯示在游標處

## 安裝（離線）

把 `chinese-ime-1.2.0.vsix` 複製到 RHEL 機器上，然後擇一：

```bash
code --install-extension chinese-ime-1.2.0.vsix
```

或在 VSCode 中：擴充功能面板 → 右上角「⋯」→「從 VSIX 安裝…」。
已安裝舊版時直接安裝新版即可覆蓋升級（選字學習記錄會保留）。

安裝後右下角狀態列會出現 `⌨ 英`。

## 基本操作

| 按鍵 | 功能 |
| --- | --- |
| `Shift+Space` | 依序切換：中(注音) → 中(拼音) → 中(倉頡) → 英 → 中(注音) … |
| 點狀態列 `⌨ 中·注音` | 直接選擇輸入法 |
| 數字鍵盤 | 中文模式下直接輸入數字與 `+ - * / .` |

指令面板（`Ctrl+Shift+P`）輸入「中文輸入法」可看到所有指令。

### 中文標點（注音、拼音、倉頡通用）

| 按鍵 | 輸出 |
| --- | --- |
| `Ctrl+'` | 、 |
| `Ctrl+,` | ， |
| `Ctrl+.` | 。 |
| `Ctrl+;` | ； |
| `Shift+/` | ？ |
| `Shift+;` | ： |
| `Shift+1` | ！ |

組字中按下會先送出組字內容，再輸入標點。
`Ctrl+,`（VSCode 的「開啟設定」）與 `Ctrl+.`（「快速修正」）只在中文模式下改為輸出標點，切回「英」即恢復原本功能。

### 注音

鍵盤排列（標準／大千）：

```
 1ㄅ 2ㄉ 3ˇ 4ˋ 5ㄓ 6ˊ 7˙ 8ㄚ 9ㄞ 0ㄢ -ㄦ
  qㄆ wㄊ eㄍ rㄐ tㄔ yㄗ uㄧ iㄛ oㄟ pㄣ
   aㄇ sㄋ dㄎ fㄑ gㄕ hㄘ jㄨ kㄜ lㄠ ;ㄤ
    zㄈ xㄌ cㄏ vㄒ bㄖ nㄙ mㄩ ,ㄝ .ㄡ /ㄥ
```

| 按鍵 | 功能 |
| --- | --- |
| 空白鍵 | 一聲；沒有注音時開啟候選字 |
| `3` `4` `6` `7` | 三聲、四聲、二聲、輕聲 |
| `Enter` | 送出 |
| `↓` 或 空白鍵 | 開啟游標前那個字（詞）的候選字 |
| `←` `→` `Home` `End` | 在組字區內移動，修改中間的字 |
| 候選窗中：`1`–`9` | 選字 |
| 候選窗中：`←` `→` / `↑` `↓` / 空白鍵 | 移動反白／換頁／下一頁 |
| `Backspace` / `Delete` | 刪除注音符號或字 |
| `Esc` | 清除注音；再按一次清除整個組字區 |
| `Shift` + `,` `.` `/` `;` `'` `[` `]` | ， 。 ？ ： ； 「 」 等全形標點（`'` 為 、） |
| 大寫英文字母 | 直接輸入英文 |

範例：`5j/ jp6` → 中文、`su3cl3` → 你好。

### 拼音

| 按鍵 | 功能 |
| --- | --- |
| `a`–`z` | 拼音（ü 用 `v`，例如 `lv`、`nve`） |
| `'` | 音節分隔，例如 `xi'an` |
| 空白鍵 | 選擇反白的候選（第一個通常是整句） |
| `1`–`9` | 選字；只選前面一段時，剩下的拼音會繼續轉換 |
| `-` `=` / `↑` `↓` | 上一頁／下一頁 |
| `←` `→` | 移動反白 |
| `Enter` | 直接送出英文字母（中英夾雜時很方便） |
| `Esc` | 取消 |
| `, . ? ! : ; [ ]` 等 | 全形標點（數字後面的 `.` `,` 保持半形，例如 3.14） |

範例：`woxiangyaoyigezhongwenshurufa` + 空白 → 我想要一個中文輸入法。

### 倉頡

```
 a日 b月 c金 d木 e水 f火 g土 h竹 i戈 j十 k大 l中 m一
 n弓 o人 p心 q手 r口 s尸 t廿 u山 v女 w田 x難 y卜
```

| 按鍵 | 功能 |
| --- | --- |
| `a`–`y` | 倉頡碼（最多五碼） |
| `*` | 萬用字元，例如 `a*r` |
| 空白鍵 / `Enter` | 選擇反白的字 |
| `1`–`9` | 選字 |
| `-` `=` / `↑` `↓` | 換頁 |

沒有完全符合的字碼時，會列出以目前字碼開頭的字，方便查碼。

## 設定

在設定（`Ctrl+,`）搜尋「中文輸入法」：

| 設定 | 預設 | 說明 |
| --- | --- | --- |
| `chineseIme.cycleOrder` | `["zhuyin","pinyin","cangjie","off"]` | `Shift+Space` 的切換順序，`off` 為英文。例如只用注音可設為 `["zhuyin","off"]` |
| `chineseIme.defaultScheme` | `zhuyin` | 「切換中／英文輸入」指令與啟動時自動開啟所用的輸入法 |
| `chineseIme.enableOnStartup` | `false` | 啟動時自動開啟中文輸入 |
| `chineseIme.fullWidthPunctuation` | `true` | 使用全形標點 |
| `chineseIme.candidatesPerPage` | `9` | 每頁候選字數 |
| `chineseIme.candidateDisplay` | `both` | 候選字顯示位置：`both` 游標旁＋狀態列、`inline`、`statusBar` |
| `chineseIme.learning` | `true` | 記住選過的字詞 |
| `chineseIme.zhuyin.maxComposingLength` | `20` | 注音組字區最長字數 |

快速鍵可在「鍵盤快速鍵」（`Ctrl+K Ctrl+S`）搜尋 `chineseIme` 修改。

## 限制

- 只能在**編輯器**中使用。終端機、搜尋框、設定介面等輸入框無法使用（VSCode 擴充功能 API 的限制）。
  需要在這些地方輸入中文時，可以先在編輯器打好再複製貼上。
- 與 **Vim 模擬器**（VSCodeVim 等）同時使用時無法開啟中文模式，因為兩者都需要接管鍵盤輸入。
- 中文模式下，鍵盤上排的數字鍵在注音模式中是注音符號；請用數字鍵盤或切回英文輸入數字。
- 組字文字與候選字是浮在游標位置的提示文字，不會寫進文件，送出後才真正輸入。
- 游標在很長的一行尾端時，游標旁的候選字可能超出畫面；候選字同時會顯示在左下角狀態列，可以看那裡選字。

## 開發

需要 Node.js 18 以上。程式為純 JavaScript，沒有任何 npm 相依套件。

```bash
npm test          # 單元測試（引擎、整句轉換、拼音切分、倉頡查詢）
npm run package   # 打包成 VSIX（會透過 npx 下載 @vscode/vsce）
```

`data/` 內的詞庫已預先產生並放在 repo 中。若要從上游資料重新產生：

1. 下載 [McBopomofo](https://github.com/openvanilla/McBopomofo) 的 `Source/Data/` 目錄
2. 下載並解壓 [Unihan.zip](https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip)
3. 執行：

```bash
node tools/build-dict.js --mcbopomofo <McBopomofo/Source/Data> --unihan <Unihan 解壓目錄>
```

### 專案結構

```
src/extension.js        VSCode 整合（接管 type 指令、裝飾顯示、狀態列、按鍵綁定）
src/engine.js           載入詞庫、建立輸入法方案
src/dictionary.js       詞庫查詢、整句轉換（最佳路徑）、選字學習
src/schemes/            注音、拼音、倉頡的組字狀態機（不依賴 vscode，可單獨測試）
src/punctuation.js      全形標點對照
tools/build-dict.js     由上游資料產生 data/ 詞庫
test/                   單元測試
```

## 詞庫來源與授權

- 程式碼：MIT License
- 注音／拼音詞庫：[小麥注音輸入法](https://github.com/openvanilla/McBopomofo)（MIT License）
- 倉頡碼：[Unicode Unihan Database](https://www.unicode.org/charts/unihan.html)（Unicode License v3）

詳見 `THIRD_PARTY_NOTICES.md`。
