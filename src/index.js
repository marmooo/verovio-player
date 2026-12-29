import { Midy } from "https://cdn.jsdelivr.net/gh/marmooo/midy@0.7.7/dist/midy.wasm.js";
import {
  strFromU8,
  unzipSync,
} from "https://cdn.jsdelivr.net/npm/fflate@0.8.4/+esm";
import createVerovioModule from "https://cdn.jsdelivr.net/npm/verovio@6.4.1/dist/verovio-module.mjs";
import { VerovioToolkit } from "https://cdn.jsdelivr.net/npm/verovio@6.4.1/dist/verovio.mjs";
import {
  Alert,
  Modal,
  Offcanvas,
} from "https://cdn.jsdelivr.net/npm/bootstrap@5.3.8/+esm";
import { MIDIPlayer } from "https://cdn.jsdelivr.net/npm/@marmooo/midi-player@0.1.0/+esm";
import {
  collectPlayedNotes,
  readNoteInfo,
  readNotePitches,
} from "./played-notes.js";

// ---- 外部のアプリ (verovio-trainer など) から使うための公開 ----
// このファイルは、ページの本体として読むほか、別のアプリから import して使える。
// import するだけで画面の組み立て (初期化) まで行うので、使う側のページには、このアプリと同じ DOM (id) を置く。
// 使い方は、末尾の `player` (今の状態)、`listPlayedNotes` (再生順の音符)、`locateNoteHeads` (音符の符頭の位置)、
// playerEvents (状態の変化) を参照。

/**
 * 状態の変化を知らせる。type と、いつ起きるか:
 * - "midyready": Midy と MIDIPlayer (player.midy / player.midiPlayer) ができた
 * - "midiloaded": 再生用の MIDI を (読み込み・移調で) 作り直した。音符の一覧を作り直すとき
 * - "tracks": 表示する楽器 (パート) の選択が変わった
 * - "rendered": 楽譜の描画が終わった (符頭の位置が確定した)
 */
export const playerEvents = new EventTarget();
function emit(type) {
  playerEvents.dispatchEvent(new Event(type));
}

function toggleDarkMode() {
  const html = document.documentElement;
  const newTheme = html.getAttribute("data-bs-theme") === "dark"
    ? "light"
    : "dark";
  html.setAttribute("data-bs-theme", newTheme);
  localStorage.setItem("darkMode", newTheme);
}

document.getElementById("toggleDarkMode").onclick = toggleDarkMode;

// ?q=<楽譜のURL> が付いていれば、音源・描画ライブラリの初期化と並行して、先に取りに行く
const scoreUrl = new URLSearchParams(location.search).get("mxl");
let scoreRequest = null; // { url, promise }
if (scoreUrl) {
  let promise;
  try {
    promise = fetch(scoreUrl);
  } catch (err) {
    promise = Promise.reject(err);
  }
  promise.catch(() => {}); // 失敗は、開くときにまとめて知らせる
  scoreRequest = { url: scoreUrl, promise };
}

// 最初に開く曲は、ページごとに <body data-sample="..." data-sample-title="..."> で決める
// (日本語ページは蛍の光、英語ページは Auld Lang Syne)。パスは index.js と同じ場所が基準
// (ページの URL の末尾に / があってもなくても、同じ場所を指す)
const SAMPLE_URL = new URL(document.body.dataset.sample, import.meta.url);
const SAMPLE_TITLE = document.body.dataset.sampleTitle;

// 画面に出す文言は、多言語化のため HTML の <template id="messages"> に言語ごとに書いてある。
// {name} の部分は、msg() の引数で置き換える
function readMessages() {
  const template = document.querySelector("#messages");
  const elements = template.content.querySelectorAll("[data-key]");
  const messages = new Map();
  for (let i = 0; i < elements.length; i++) {
    messages.set(elements[i].dataset.key, elements[i].textContent);
  }
  return messages;
}
const MESSAGES = readMessages();

function msg(key, params = {}) {
  const text = MESSAGES.get(key);
  if (text === undefined) {
    console.error(`Missing message: ${key}`);
    return key;
  }
  return text.replace(
    /\{(\w+)\}/g,
    (match, name) => name in params ? String(params[name]) : match,
  );
}

// GM の音色名は、多言語化のため HTML の <template id="midi-instrument"> に書いてある (番号順に 128 個)
function readGmProgramNames() {
  const template = document.querySelector("#midi-instrument");
  const options = template.content.querySelectorAll("option");
  const names = [];
  for (let i = 0; i < options.length; i++) {
    names.push(options[i].textContent);
  }
  return names;
}
const GM_PROGRAM_NAMES = readGmProgramNames();

// DOM要素参照
const $ = (id) => document.getElementById(id);
const playerRoot = $("player");
const langSelect = $("lang");
const soundFontModalElement = $("soundFontModal");
const soundFontList = $("soundFontList");
const soundFontModal = new Modal(soundFontModalElement);
const dropTarget = $("viewportContainer"); // ドラッグ中の枠を付ける所
const loadingOverlay = $("loadingOverlay");
const loadingTitle = $("loadingTitle");
const loadingDetail = $("loadingDetail");
const loadingProgress = $("loadingProgress");
const els = {
  viewport: $("viewport"),
  score: $("score"),
  wrap: $("scoreWrap"),
  measureBox: $("measureBox"),
  cursor: $("cursor"),
  noteNames: $("noteNames"),
  zoomOut: $("btnZoomOut"),
  zoomLevel: $("zoomLevel"),
  zoomIn: $("btnZoomIn"),
  print: $("btnPrint"),
  transpose: $("transposeSelect"),
  file: $("fileInput"),
  showLyrics: $("chkLyrics"),
  lyricsLabel: $("lyricsLabel"),
  showNoteNames: $("chkNoteNames"),
  noteNameSystem: $("noteNameSystem"),
  cursorMode: $("cursorStyle"),
  showCursor: $("chkCursor"),
  showMeasure: $("chkMeasure"),
  showNotes: $("chkNotes"),
  partLabel: $("tracksLabel"),
  partList: $("trackList"),
  showAllParts: $("btnShowAllTracks"),
};

// 設定パネルは、navbar と再生バーの下から始める (ボタンやシークバーを隠さない)
const settingsPanel = document.querySelector("#settings");
const appHeader = document.querySelector("header");
const btnSettings = document.querySelector("#btnSettings");
const btnSettingsClose = document.querySelector("#btnSettingsClose");
// 後ろは暗くせず (backdrop)、開いたままでも楽譜をスクロールできる (scroll)
const settingsOffcanvas = new Offcanvas(settingsPanel, {
  backdrop: false,
  scroll: true,
});
function placeSettingsPanel() {
  settingsPanel.style.top = appHeader.getBoundingClientRect().bottom + "px";
}
settingsPanel.addEventListener("show.bs.offcanvas", placeSettingsPanel);
globalThis.addEventListener("resize", placeSettingsPanel);
btnSettings.addEventListener("click", () => {
  settingsOffcanvas.toggle();
  btnSettings.blur();
});
btnSettingsClose.addEventListener("click", () => settingsOffcanvas.hide());

let audioContext = null;
let midy = null;
let midiPlayer = null; // @marmooo/midi-player (Midy の再生・一時停止・音量・ループ・速度・シークバーを持つ)

// 楽譜の見た目 (他プレイヤーと揃える用)。
// baseScale は Verovio の scale (%)。zoom はユーザー操作の倍率。実効 scale = baseScale * zoom
// 余白は HTML の #score の padding (p-3 ≈ 1rem)
const SCORE_VIEW = {
  // Verovio の scale (%)。40 だと他プレイヤーより小さく見えるので 55 を初期値に
  baseScale: 55,
  scale: 1.0, // 初期ズーム
  // pageMargin* は Verovio 単位 (MEI の 1/10 mm 相当)。既定より詰めて OSMD/alphaTab に近づける
  pageMarginTop: 50,
  pageMarginBottom: 50,
  pageMarginLeft: 50,
  pageMarginRight: 50,
};
const BASE_SCALE = SCORE_VIEW.baseScale; // Verovio "scale" (%) at which pages fit the viewport width
const STAFF_PADDING = 10; // px added above and below the staff for the measure box and cursor

// ---- タイトル・作曲者・作詞者・歌詞のフォント設定 ----
// Verovio はタイトル／作曲者／作詞者の個別フォントサイズ・ファミリーを
// 公開オプションとしてはほぼ持たない。
// できること・できないこと:
//   - font: 音楽用 SMuFL フォント (Leipzig / Bravura 等)。テキスト見出し用ではない
//   - fontTextLiberation: テキスト用に Liberation を使うオプションがある (バージョン依存)
//   - lyric-height-factor: 歌詞の縦間隔を変える係数はあるが、フォントサイズそのものではない
//   - タイトル／composer／lyricist のフォントサイズ・種類を個別に指定する公式オプションは無い
// 現状の表示を維持するため、ここでは設定変数を用意しつつ、適用はコメントのみ。
const HEADER_FONT = {
  // 音楽フォント (SMuFL)。タイトル文字には効かない
  // font: null, // 例: "Bravura" / "Leipzig" … applyLayoutOptions に渡せるが現状は未使用

  // テキスト用 Liberation フォントを有効にするか (Verovio オプション fontTextLiberation)
  // 利用可能なバージョンであれば true にできる。既定はライブラリ任せ。
  fontTextLiberation: null, // true / false / null(既定)
  // 歌詞の高さ係数 (lyric-height-factor)。フォントサイズではなく行間に近い
  // lyricHeightFactor: null, // 例: 1.0

  // 以下は Verovio の公開オプションに無いため設定不可:
  //   titleFont / titleFontSize
  //   composerFont / composerFontSize
  //   lyricistFont / lyricistFontSize
  //   lyricsFont / lyricsFontSize (lyric-height-factor 以外)
};

// サンプルはOSMD版・alphaTab版と同じMusicXMLを使う (ファイルを読めない場合のために同じ内容を埋め込んでおく)

const state = {
  toolkit: null, // full score: timemap, MIDI, element times (never filtered)
  display: null, // what is drawn: `toolkit` itself, or `secondary` once the score is changed for display (transposed, instruments hidden, ...)
  secondary: null, // 2nd Verovio. Created only when needed; it loads displayMei
  layoutKeys: new Map(), // Verovio -> settings (zoom, width, ...) of its current layout. redoLayout() is skipped when unchanged
  module: null,
  toolkitMei: "", // MEI as `toolkit` has it
  mei: "", // full score as MEI + instrument names. The very same string as toolkitMei unless names had to be added
  meiDoc: null, // `mei` parsed once (shared instead of parsing it again and again)
  fullNotePitches: new Map(), // note pitches of `toolkit` (not transposed)
  noteInfo: new Map(), // note id -> { staff, grace, tiedEnd, hollow } of `toolkit` (see played-notes.js)
  displayMei: "", // MEI for `display`
  displayDirty: true, // `secondary` needs to load displayMei again
  parts: [], // [{ name, staves: ["1", ...] }]
  hiddenParts: new Set(),
  transpose: 0, // 移調 (半音)。楽譜を切り替えても保つ
  zoom: SCORE_VIEW.scale, // 拡大率 (0.5〜2.0、10%刻み)。楽譜を切り替えても保つ
  layoutMode: "page", // "page" | "horizontal" (breaks none = 1段横スクロール)

  printWidth: 0, // 印刷のために楽譜を組み直すときの幅 (px)。0なら画面の幅
  midiBytes: null, // 移調前のMIDI (Verovioが作ったそのまま)
  notePitchesStale: false, // 表示中の楽譜 (移調後) から音高を読み直す必要がある
  suppressStopReset: false, // MIDIを差し替えるために止めるとき、位置のリセットを抑える
  notePitches: new Map(), // note element id -> { step, alter, octave } (from the full score's MEI)
  hasLyrics: false, // the score has lyrics (the 歌詞 checkbox is only usable then)
  totalMs: 0, // score length (ms at the original tempo)
  positionMs: 0, // last displayed position (ms at the original tempo)
  pendingStartMs: 0, // seek requested while stopped; applied on "started"
  seekPending: false, // true from seekTo() while playing until the "seeked" event
  starting: false, // start()/resume() called but playback has not begun yet
  measureId: "",
  highlighted: [],
  visible: false, // whether highlight/cursor are currently shown
  timemap: [], // Verovio timemap of the loaded score
  frames: [], // cursor stops: { ms, x, systemId, measureId } sorted by ms
  measureRects: new Map(), // measure id -> { x, y, w, h } relative to #scoreWrap
  frameId: 0,
};

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---- Score rendering (Verovio) ----

// Verovio の描画設定。戻り値は設定のキー (同じ設定で組んだ後は組み直さなくてよい)
function applyLayoutOptions(toolkit, transpose) {
  const scale = Math.round(BASE_SCALE * state.zoom); // Verovio の scale は整数 (%)
  const width = state.printWidth > 0
    ? state.printWidth
    : Math.max(300, els.score.clientWidth);
  const horizontal = state.layoutMode === "horizontal";
  // 横スクロール: breaks none で1システム。scale はページ表示と同じまま、幅だけ内容に伸ばす
  // CSS の max-width:100% を外して縮小表示を防ぐ (layout-horizontal-score)
  const options = {
    scale,
    pageWidth: horizontal ? 100000 : Math.floor(width * 100 / scale),
    pageHeight: 60000,
    adjustPageHeight: true,
    adjustPageWidth: false,
    breaks: horizontal ? "none" : "auto",
    footer: "none",
    pageMarginTop: SCORE_VIEW.pageMarginTop,
    pageMarginBottom: SCORE_VIEW.pageMarginBottom,
    pageMarginLeft: SCORE_VIEW.pageMarginLeft,
    pageMarginRight: SCORE_VIEW.pageMarginRight,
    transpose: String(transpose), // 半音数。読み込み時に反映される
  };
  const vp = els.viewport;
  if (vp) {
    vp.classList.toggle("layout-horizontal", horizontal);
    vp.style.overflowX = horizontal ? "auto" : "";
  }
  if (els.score) {
    els.score.classList.toggle("layout-horizontal-score", horizontal);
  }
  // HEADER_FONT で指定できる範囲だけ反映（タイトル等の個別フォントは Verovio に無い）
  if (HEADER_FONT.fontTextLiberation != null) {
    options.fontTextLiberation = !!HEADER_FONT.fontTextLiberation;
  }
  // if (HEADER_FONT.lyricHeightFactor != null) {
  //   options.lyricHeightFactor = HEADER_FONT.lyricHeightFactor;
  // }
  toolkit.setOptions(options);
  return `${scale}x${width}x${transpose}x${state.layoutMode}`;
}

function renderScore() {
  // 移調も楽器・歌詞の絞り込みも無く、楽器名の補完でMEIを書き換えてもいないときは、
  // 全体用の toolkit でそのまま描ける (同じ楽譜をもう一度 loadData しなくて済む)
  const useFull = state.transpose === 0 &&
    state.displayMei === state.toolkitMei;
  if (!useFull && !state.secondary) {
    state.secondary = new VerovioToolkit(state.module);
  }
  const display = useFull ? state.toolkit : state.secondary;
  const layoutKey = applyLayoutOptions(display, useFull ? 0 : state.transpose);
  if (useFull) {
    state.displayDirty = false;
    if (state.layoutKeys.get(display) !== layoutKey) display.redoLayout();
  } else if (state.displayDirty) {
    if (!display.loadData(state.displayMei)) {
      throw new Error("Verovio could not load the display score");
    }
    state.displayDirty = false;
    state.notePitchesStale = true;
  } else if (state.layoutKeys.get(display) !== layoutKey) {
    display.redoLayout();
  }
  state.layoutKeys.set(display, layoutKey);
  if (display !== state.display) state.notePitchesStale = true;
  state.display = display;
  let html = "";
  const pageCount = display.getPageCount();
  for (let page = 1; page <= pageCount; page++) {
    html += display.renderToSVG(page);
  }
  els.score.innerHTML = html;
  state.highlighted = [];
  state.measureId = "";
  state.measureRects.clear();
  buildFrames();
  drawNoteNames();
  emit("rendered");
}

// ---- 楽器名 ----
// MusicXMLで楽器名が非表示 (print-object="no") だったり空だったりしても、名前を補って表示する。
// 優先順位: part-name > part-name-display > instrument-name > MIDIプログラム名 > "Part N"
function firstText(parent, selectors) {
  for (let i = 0; i < selectors.length; i++) {
    const element = parent.querySelector(selectors[i]);
    const text = element ? element.textContent.replace(/\s+/g, " ").trim() : "";
    if (text) return text;
  }
  return "";
}

function parseXml(text) {
  return new DOMParser().parseFromString(text, "application/xml");
}

// MusicXML (テキスト) の score-part ごとの { name, abbreviation }。読めなければ空配列
function readPartNames(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trimStart().startsWith("<")) {
    return [];
  }
  // 必要なのは <part-list> だけ。数MBの楽譜全体をパースするのは遅いので、先に切り出す
  const start = xmlText.indexOf("<part-list");
  const end = xmlText.indexOf("</part-list>");
  let doc = null;
  if (start >= 0 && end > start) {
    doc = parseXml(xmlText.slice(start, end + "</part-list>".length));
  }
  if (!doc || doc.querySelector("parsererror")) doc = parseXml(xmlText);
  if (doc.querySelector("parsererror")) return [];
  const scoreParts = doc.querySelectorAll("part-list > score-part");
  const names = [];
  for (let i = 0; i < scoreParts.length; i++) {
    const part = scoreParts[i];
    let name = firstText(part, [
      "part-name",
      "part-name-display display-text",
      "score-instrument > instrument-name",
    ]);
    if (!name) {
      const program = parseInt(
        firstText(part, ["midi-instrument > midi-program"]),
        10,
      );
      if (program >= 1 && program <= 128) name = GM_PROGRAM_NAMES[program - 1];
    }
    const abbreviation = firstText(part, [
      "part-abbreviation",
      "part-abbreviation-display display-text",
    ]);
    names.push({ name, abbreviation });
  }
  return names;
}

// Verovio draws no instrument name when part-name is hidden (print-object="no") or empty, and then the MEI has no label.
// Write the names resolved above into the MEI so they are drawn (and listed in the instrument selector).
function setMeiLabel(doc, part, tagName, text) {
  let label = childElements(part, tagName)[0];
  let changed = false;
  if (!label) {
    changed = true;
    label = doc.createElementNS(doc.documentElement.namespaceURI, tagName);
    // MEI order: grpSym, label, labelAbbr, instrDef, ...
    const anchor = tagName === "label"
      ? childElements(part, "grpSym")[0]
      : childElements(part, "label")[0] ?? childElements(part, "grpSym")[0];
    if (anchor) anchor.after(label);
    else part.prepend(label);
  }
  if (label.textContent !== text || label.children.length > 0) {
    label.textContent = text;
    changed = true;
  }
  return changed;
}

// Writes the names into `doc` in place. Returns true if the MEI was changed
function injectPartNames(doc, names) {
  let changed = false;
  const parts = readParts(doc);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].element;
    const given = names[i] ?? { name: "", abbreviation: "" };
    let name = given.name;
    if (!name && childElements(part, "label").length === 0) {
      const instrument = part.querySelector("instrDef");
      const program = instrument
        ? parseInt(instrument.getAttribute("midi.instrnum"), 10)
        : NaN;
      name = GM_PROGRAM_NAMES[program] ?? `Part ${i + 1}`;
    }
    if (name && setMeiLabel(doc, part, "label", name)) changed = true;
    if (
      given.abbreviation &&
      setMeiLabel(doc, part, "labelAbbr", given.abbreviation)
    ) changed = true;
  }
  return changed;
}

// ---- .mxl (圧縮 MusicXML = ZIP) ----
const CONTAINER_PATH = "META-INF/container.xml";

// ZIP の中のファイル名の一覧 (展開はしない)
function listZipNames(bytes) {
  const names = [];
  unzipSync(bytes, {
    filter: (file) => {
      names.push(file.name);
      return false;
    },
  });
  return names;
}

// MusicXML の文字列を取り出す。container.xml の rootfile を優先し、無ければ META-INF 以外の最初の .xml
function extractMusicXml(bytes) {
  const names = listZipNames(bytes);

  let rootFilePath = null;
  if (names.includes(CONTAINER_PATH)) {
    const container = unzipSync(bytes, {
      filter: (file) => file.name === CONTAINER_PATH,
    });
    const doc = new DOMParser().parseFromString(
      strFromU8(container[CONTAINER_PATH]),
      "application/xml",
    );
    const rootfile = doc.querySelector("rootfile");
    if (rootfile) rootFilePath = rootfile.getAttribute("full-path");
  }

  if (!rootFilePath || !names.includes(rootFilePath)) {
    rootFilePath = null;
    for (let i = 0; i < names.length; i++) {
      if (names[i].endsWith(".xml") && !names[i].startsWith("META-INF")) {
        rootFilePath = names[i];
        break;
      }
    }
  }
  if (!rootFilePath) {
    throw new Error(msg("mxlNoXml"));
  }

  const files = unzipSync(bytes, {
    filter: (file) => file.name === rootFilePath,
  });
  return strFromU8(files[rootFilePath]);
}

// MusicXML のテキスト。.mxl (ZIP) なら展開して取り出す。楽器名を読むのに使うだけなので、失敗しても楽譜は開く
function readMusicXmlText(source) {
  if (source.text !== undefined) return source.text;
  if (!source.buffer) return "";
  try {
    return extractMusicXml(new Uint8Array(source.buffer));
  } catch (err) {
    console.warn("Could not read part names from the .mxl:", err);
    return "";
  }
}

// ---- 音名表示 ----
// 音名の体系は NOTE_NAME_SYSTEMS に登録する。表示は format() の結果だけで決まるので、日本語などを足すときは
// ここに1つ足して、<select id="noteNameSystem"> に <option> を足すだけでよい (選択肢が1つの間はセレクトは隠れる)。
//   pitch = { step: 0..6 (C D E F G A B), alter: -2..2 (♭♭ ♭ 変化なし ♯ ♯♯), octave: 科学的音名の番号 (C4 = 中央のド) }
//   例 (日本語・固定ド): japanese: { label: '日本語 (ド レ ミ)', format: (pitch) => ['ド', 'レ', 'ミ', 'ファ', 'ソ', 'ラ', 'シ'][pitch.step] + ACCIDENTAL_SYMBOLS[pitch.alter + 2] }
//   例 (日本語・ハニホ): '嬰'・'変' を前に付けるなど、format() の中で自由に組み立てられる
const ACCIDENTAL_SYMBOLS = ["♭♭", "♭", "", "♯", "♯♯"];
const NOTE_NAME_SYSTEMS = {
  english: {
    label: "English (C D E)",
    format: (pitch) =>
      "CDEFGAB"[pitch.step] + ACCIDENTAL_SYMBOLS[pitch.alter + 2],
  },
};

function setupNoteNameSystems(select) {
  for (const key of Object.keys(NOTE_NAME_SYSTEMS)) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = NOTE_NAME_SYSTEMS[key].label;
    select.appendChild(option);
  }
  select.classList.toggle("d-none", select.options.length < 2);
}

// 音名のラベルの配置。常に符頭のすぐ近くに置く。
// 基本は符幹と反対側 (符幹が上向きの音は符頭の下、下向きの音は上、符幹のない音は上)。
// そこが歌詞などの文字と重なるとき (大譜表では、上段の歌詞が下段の音符の上に来る) だけ、符幹側へ逃がす。
// 符幹と重ならないよう、符幹側では符頭の中心から符幹と反対方向へずらす。和音は縦に積み重なるので、音符の左に置く。
//   spec = { text, head: { left, top, width, height }, stem: 'up' | 'down' | 'none', isChord }
//   座標は全てオーバーレイ内。obstacles は避ける文字の矩形
function collectTextObstacles(root, origin) {
  // <text> 要素の外接矩形は、入れ子の tspan などで実際の文字より大きくなる (Verovio のテンポ表記など) ので、
  // 文字列ごとの矩形 (Range) を使う。alphaTab は音符や休符などの記号も <text> (音楽記号フォントの私用領域の文字) で描くので、除く
  const obstacles = [];
  const range = document.createRange();
  const texts = root.querySelectorAll("svg text");
  for (let i = 0; i < texts.length; i++) {
    const walker = document.createTreeWalker(texts[i], NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (/^[\s\uE000-\uF8FF]*$/.test(node.nodeValue)) continue;
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      for (let j = 0; j < rects.length; j++) {
        if (rects[j].width === 0 || rects[j].height === 0) continue;
        obstacles.push({
          left: rects[j].left - origin.left - 1,
          top: rects[j].top - origin.top - 1,
          right: rects[j].right - origin.left + 1,
          bottom: rects[j].bottom - origin.top + 1,
        });
      }
    }
  }
  return obstacles;
}

function hitsObstacle(box, obstacles) {
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    if (
      box.left < o.right && box.right > o.left && box.top < o.bottom &&
      box.bottom > o.top
    ) return true;
  }
  return false;
}

function createNoteNameLabels(specs, obstacles) {
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < specs.length; i++) {
    const { text, head, stem, isChord } = specs[i];
    const fontSize = Math.max(8, Math.round(head.height * 1.15));
    const width = text.length * fontSize * 0.62;
    const centerX = head.left + head.width / 2;
    const label = document.createElement("span");
    label.className = "note-name";
    label.textContent = text;
    label.style.fontSize = fontSize + "px";
    if (isChord) {
      label.style.left = (head.left - 2) + "px";
      label.style.top = (head.top + head.height / 2) + "px";
      label.style.transform = "translate(-100%, -50%)";
      fragment.appendChild(label);
      continue;
    }
    // 置き場所の候補: above / below (符頭の真上・真下)。align: 符頭の中心を基準に、中央・右へ伸ばす・左へ伸ばす
    const place = (side, align) => {
      const x = align === "center"
        ? centerX - width / 2
        : align === "right"
        ? centerX
        : centerX - width;
      const y = side === "above"
        ? head.top - 1 - fontSize
        : head.top + head.height + 1;
      return {
        side,
        align,
        box: { left: x, right: x + width, top: y, bottom: y + fontSize },
      };
    };
    const preferred = place(stem === "up" ? "below" : "above", "center");
    let chosen = preferred;
    if (hitsObstacle(preferred.box, obstacles)) {
      // 符幹は、上向きなら符頭の右端、下向きなら左端にあるので、その反対方向へずらす
      const fallback = place(
        stem === "up" ? "above" : "below",
        stem === "up" ? "left" : stem === "down" ? "right" : "center",
      );
      if (!hitsObstacle(fallback.box, obstacles)) chosen = fallback;
    }
    label.style.left = centerX + "px";
    label.style.top =
      (chosen.side === "above" ? head.top - 1 : head.top + head.height + 1) +
      "px";
    const shiftX = chosen.align === "center"
      ? "-50%"
      : chosen.align === "right"
      ? "0"
      : "-100%";
    label.style.transform = `translate(${shiftX}, ${
      chosen.side === "above" ? "-100%" : "0"
    })`;
    fragment.appendChild(label);
  }
  return fragment;
}

/**
 * 描画済みの符頭の位置。位置は #scoreWrap の左上が基準 (音名や、取れた音符の印を重ねる用)。
 * 音符の id は、played-notes.js の音符の id と同じ。
 * @param {DOMRect} [origin] 基準の位置 (既定は #scoreWrap)
 * @returns {{ id: string, head: { left: number, top: number, width: number, height: number }, stem: "up" | "down" | "none", isChord: boolean }[]}
 */
export function locateNoteHeads(origin = els.wrap.getBoundingClientRect()) {
  const located = [];
  const notes = els.score.querySelectorAll("g.note");
  for (let i = 0; i < notes.length; i++) {
    const rect = (notes[i].querySelector(".notehead") ?? notes[i])
      .getBoundingClientRect();
    const head = {
      left: rect.left - origin.left,
      top: rect.top - origin.top,
      width: rect.width,
      height: rect.height,
    };
    const chord = notes[i].closest("g.chord");
    const isChord = chord !== null &&
      chord.querySelectorAll("g.note").length > 1;
    // 符幹は音符の中 (和音なら和音の中) にある
    const stem = notes[i].querySelector(".stem") ??
      (chord ? chord.querySelector(".stem") : null);
    const stemRect = stem ? stem.getBoundingClientRect() : null;
    // 符幹の中心が符頭の中心より上なら上向き
    const stemDirection = stemRect === null
      ? "none"
      : (stemRect.top + stemRect.bottom) / 2 - origin.top <
          head.top + head.height / 2
      ? "up"
      : "down";
    located.push({ id: notes[i].id, head, stem: stemDirection, isChord });
  }
  return located;
}

// 音名は Verovio が描いた SVG の上に重ねるオーバーレイ (#noteNames) に描く。位置は描画済みの符頭から測る
function drawNoteNames() {
  els.noteNames.textContent = "";
  if (!els.showNoteNames.checked) return;
  if (state.notePitchesStale) {
    // 音名は表示中の楽譜 (移調後) の音高から。音符の id は元の楽譜と同じ
    state.notePitches = state.display === state.toolkit
      ? state.fullNotePitches
      : readNotePitches(parseXml(state.display.getMEI()));
    state.notePitchesStale = false;
  }
  const system = NOTE_NAME_SYSTEMS[els.noteNameSystem.value];
  const origin = els.wrap.getBoundingClientRect();

  const specs = [];
  const located = locateNoteHeads(origin);
  for (let i = 0; i < located.length; i++) {
    const pitch = state.notePitches.get(located[i].id);
    if (!pitch) continue;
    specs.push({
      text: system.format(pitch),
      head: located[i].head,
      stem: located[i].stem,
      isChord: located[i].isChord,
    });
  }
  els.noteNames.appendChild(
    createNoteNameLabels(specs, collectTextObstacles(els.score, origin)),
  );
}

// ---- 移調 ----
// 半音単位。表示は Verovio の transpose オプション (調号と綴りも移調後の調になる) で表示用の楽譜を読み込み直し、
// 演奏は MIDI の音高を移して Midy に読み込み直す。タイミングは変わらないので、ハイライトやカーソルはそのまま使える。
const TRANSPOSE_RANGE = 12;

function setupTransposeSelect(select) {
  for (
    let semitones = -TRANSPOSE_RANGE;
    semitones <= TRANSPOSE_RANGE;
    semitones++
  ) {
    const option = document.createElement("option");
    option.value = String(semitones);
    option.textContent = semitones > 0 ? `+${semitones}` : String(semitones);
    option.selected = semitones === 0;
    select.appendChild(option);
  }
}

function readVariableLength(bytes, position) {
  let value = 0;
  let index = position;
  while (bytes[index] & 0x80) {
    value = value * 128 + (bytes[index] & 0x7f);
    index++;
  }
  value = value * 128 + bytes[index];
  return { value, next: index + 1 };
}

// 標準MIDIファイルのノートオン/オフの音高を半音数だけ移す (打楽器のチャンネル 9 は移さない)
function transposeMidiBytes(bytes, semitones) {
  const result = new Uint8Array(bytes);
  if (semitones === 0) return result;
  let position = 8 +
    ((result[4] << 24) | (result[5] << 16) | (result[6] << 8) | result[7]); // MThd の後
  while (position + 8 <= result.length) {
    const trackEnd = position + 8 +
      ((result[position + 4] << 24) | (result[position + 5] << 16) |
        (result[position + 6] << 8) | result[position + 7]);
    let index = position + 8;
    let running = 0;
    while (index < trackEnd) {
      index = readVariableLength(result, index).next; // デルタタイム
      const status = result[index];
      if (status === 0xff) { // メタイベント: ff type length data
        const length = readVariableLength(result, index + 2);
        index = length.next + length.value;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) { // システムエクスクルーシブ
        const length = readVariableLength(result, index + 1);
        index = length.next + length.value;
        continue;
      }
      if (status & 0x80) { // ランニングステータスでなければ、ステータスを読み進める
        running = status;
        index++;
      }
      const type = running & 0xf0;
      if ((type === 0x80 || type === 0x90) && (running & 0x0f) !== 9) {
        result[index] = Math.max(0, Math.min(127, result[index] + semitones));
      }
      index += type === 0xc0 || type === 0xd0 ? 1 : 2;
    }
    position = trackEnd;
  }
  return result;
}

// 演奏中・一時停止中でも位置を保って、MIDI を差し替える (再生中なら続けて再生する)

// 演奏中・一時停止中でも位置を保って、MIDI を差し替える (再生中なら続けて再生する)
async function swapMidi(midiBytes) {
  const wasPlaying = midy.isPlaying;
  const wasActive = wasPlaying || midy.isPaused;
  const ms = state.positionMs;
  state.suppressStopReset = true;
  try {
    await stopPlayback();
    await midiPlayer.loadMIDI(midiBytes);
  } finally {
    state.suppressStopReset = false;
  }
  if (!wasActive) return;
  // start() は先頭から始まるので、位置を覚えておいて "started" 後に適用する
  state.pendingStartMs = ms;
  if (wasPlaying) startPlayback();
}

async function changeTransposition(semitones) {
  state.transpose = semitones;
  if (!state.midiBytes) return;
  state.displayDirty = true;
  renderScore();
  showPosition(state.positionMs, state.visible);
  await swapMidi(transposeMidiBytes(state.midiBytes, semitones));
  emit("midiloaded");
}

// ---- メトロノーム ----
// MIDI には拍を入れず、Web Audio でクリック音を予約して鳴らす。切り替えがすぐに効いて、演奏を止めずに済む。
// 拍の位置 (楽譜上の秒) は楽譜から作る。Midy の再生位置から、クリックを鳴らす AudioContext の時刻を求めて、少し先の分まで予約する。
// シーク・一時停止・速度変更・ループでは、予約済みのクリックを全て取り消して、予約し直す。
const METRONOME_GAIN = 0.7; // Midy のマスター音量に掛ける
const METRONOME_LOOKAHEAD_SEC = 1.5; // 非表示のタブでは定期処理が1秒程度に間引かれるので、それより先まで予約しておく
const METRONOME_INTERVAL_MS = 50;
let metronomeBeats = []; // { sec: 楽譜上の秒, accent: 小節の頭か } 時刻順
let metronomeOn = false;
let metronomeNext = 0; // 次に予約する拍
let metronomeBus = null; // 予約したクリックの出力先。作り直すと、予約済みのクリックを全て取り消せる
let metronomeTimer = 0;

// 1小節の拍の位置 (小節の先頭からの全音符単位)。拍子の分母が拍の単位で、6/8・9/8・12/8 は付点4分音符 (3つ分) を1拍にする。
// 弱起などで短い小節は、最後の拍が次の小節の頭に合うように後ろから数える。小節の頭の拍にだけアクセントを付ける
function measureBeatPositions(duration, numerator, denominator) {
  const compound = numerator % 3 === 0 && numerator >= 6 && denominator >= 8;
  const beatLength = (compound ? 3 : 1) / denominator;
  const fullLength = numerator / denominator;
  const positions = [];
  if (duration >= fullLength - 1e-6) {
    for (let position = 0; position < duration - 1e-9; position += beatLength) {
      positions.push({ position, accent: position === 0 });
    }
  } else {
    const count = Math.floor(duration / beatLength + 1e-6);
    for (let i = 0; i < count; i++) {
      positions.push({
        position: duration - (count - i) * beatLength,
        accent: false,
      });
    }
  }
  return positions;
}

function cancelMetronomeClicks() {
  if (metronomeBus) metronomeBus.disconnect();
  metronomeBus = audioContext.createGain();
  metronomeBus.gain.value = METRONOME_GAIN;
  // Midy のマスター音量を通すので、プレイヤーの音量・ミュートがクリックにも効く
  metronomeBus.connect(midy.masterVolume);
}

function playMetronomeClick(when, accent) {
  const context = audioContext;
  const oscillator = context.createOscillator();
  const envelope = context.createGain();
  oscillator.type = "triangle";
  oscillator.frequency.value = accent ? 1568 : 1046; // G6 (小節の頭) / C6
  envelope.gain.setValueAtTime(accent ? 1 : 0.6, when);
  envelope.gain.exponentialRampToValueAtTime(0.001, when + 0.06);
  oscillator.connect(envelope);
  envelope.connect(metronomeBus);
  oscillator.start(when);
  oscillator.stop(when + 0.07);
}

// 現在の再生位置から、次に予約する拍を決め直す
function resyncMetronome() {
  cancelMetronomeClicks();
  // midy.currentTime() = 元テンポでの再生位置秒（startDelay 済み）
  const now = midy.currentTime();
  let low = 0;
  let high = metronomeBeats.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (metronomeBeats[middle].sec < now - 0.001) low = middle + 1;
    else high = middle;
  }
  metronomeNext = low;
}

function scheduleMetronome() {
  if (!midy.isPlaying) return;
  const audioNow = audioContext.currentTime;
  // 内部タイムラインで AudioContext と同期（currentTime は位置秒）
  const midyNow = typeof midy.internalTime === "function"
    ? midy.internalTime()
    : midy.currentTime() / (midy.tempo || 1) + (midy.startDelay || 0);
  while (metronomeNext < metronomeBeats.length) {
    const beat = metronomeBeats[metronomeNext];
    const when = audioNow + (beat.sec / midy.tempo + midy.startDelay - midyNow);
    if (when > audioNow + METRONOME_LOOKAHEAD_SEC) break;
    if (when >= audioNow) playMetronomeClick(when, beat.accent);
    metronomeNext++;
  }
}

function startMetronomeTimer() {
  if (metronomeTimer !== 0) return;
  resyncMetronome();
  metronomeTimer = setInterval(scheduleMetronome, METRONOME_INTERVAL_MS);
}

function stopMetronomeTimer() {
  clearInterval(metronomeTimer);
  metronomeTimer = 0;
  if (metronomeBus) cancelMetronomeClicks();
}

function setMetronome(on) {
  metronomeOn = on;
  const btn = document.getElementById("btnMetronome");
  if (btn) {
    btn.classList.toggle("text-primary", metronomeOn);
    btn.setAttribute("aria-pressed", metronomeOn ? "true" : "false");
  }
  if (on && midy.isPlaying) startMetronomeTimer();
  else stopMetronomeTimer();
}

function bindMetronomeEvents(midy) {
  const restart = () => {
    if (!metronomeOn) return;
    stopMetronomeTimer();
    startMetronomeTimer();
  };
  midy.addEventListener("started", restart);
  midy.addEventListener("resumed", restart);
  midy.addEventListener("seeked", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  midy.addEventListener("looped", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  // 速度が変わると、予約済みのクリックの時刻がずれる
  midy.addEventListener("tempoChanged", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  for (const type of ["paused", "stopped", "ended"]) {
    midy.addEventListener(type, stopMetronomeTimer);
  }
}

// メトロノームの拍。小節の拍子は MEI を文書順に読んで (meterSig が出たら更新し、measure にその時の拍子を割り当てる)、
// 小節の開始位置は Verovio のタイムマップ (ms と、四分音符単位の qstamp) から求める。小節の中は一定のテンポとして補間する
function buildMetronomeBeats(doc, timemap) {
  const meters = new Map();
  let count = 4;
  let unit = 4;
  const nodes = doc.querySelectorAll("meterSig, measure");
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].localName === "meterSig") {
      count = parseInt(nodes[i].getAttribute("count"), 10) || count;
      unit = parseInt(nodes[i].getAttribute("unit"), 10) || unit;
    } else {
      meters.set(nodes[i].getAttribute("xml:id"), { count, unit });
    }
  }
  const starts = [];
  for (let i = 0; i < timemap.length; i++) {
    const measureOn = Array.isArray(timemap[i].measureOn)
      ? timemap[i].measureOn[0]
      : timemap[i].measureOn;
    if (measureOn) {
      starts.push({
        id: measureOn,
        ms: timemap[i].tstamp,
        quarters: timemap[i].qstamp,
      });
    }
  }
  const last = timemap[timemap.length - 1];
  const beats = [];
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length
      ? starts[i + 1]
      : { ms: last.tstamp, quarters: last.qstamp };
    const length = end.quarters - starts[i].quarters;
    if (length <= 0) continue;
    const meter = meters.get(starts[i].id) ?? { count: 4, unit: 4 };
    const positions = measureBeatPositions(length / 4, meter.count, meter.unit);
    for (let j = 0; j < positions.length; j++) {
      const ms = starts[i].ms +
        (positions[j].position * 4 / length) * (end.ms - starts[i].ms);
      beats.push({ sec: ms / 1000, accent: positions[j].accent });
    }
  }
  return beats;
}

// ---- 印刷 ----
// 表示している楽譜 (楽器の絞り込み・移調・歌詞・音名・ズームの設定をそのまま反映) を、A4縦のページに分けて印刷する。
// 印刷幅に合わせて楽譜を組み直し (段の折り返しが変わる)、段の切れ目でページを分けて印刷用の領域に並べてから、印刷ダイアログを開く。
// 画面の表示をそのまま複製して切り分けるので、音名や歌詞もそのまま印刷される。カーソルや演奏中の色は含めない。
const PRINT_WIDTH_PX = 703; // A4縦から余白12mmずつを引いた幅 (96dpi)
const PRINT_HEIGHT_PX = 1030; // 同じく高さ
const PRINT_LABEL_PAD = 14; // 段の上にはみ出す音名などのための余白
const printRoot = document.createElement("div");
printRoot.id = "printRoot";
document.body.appendChild(printRoot);
let printing = false;

// source (表示中の楽譜の要素) を複製して、段の切れ目でページに分ける。systems は source 内での各段の { top, bottom }
// (歌詞を含む)。contentLeft は source 内での楽譜の左端、cleanCopy は複製から印刷に要らないもの (カーソルなど) を取り除く関数
function paginateForPrint(source, systems, contentLeft, cleanCopy) {
  // 段と段の境目: 前の段の下端 (歌詞まで) と次の段の上端 (音名などのはみ出し分まで) の隙間の真ん中。隙間がなければ前の段の下端
  const tops = [0];
  for (let i = 1; i < systems.length; i++) {
    const gapStart = systems[i - 1].bottom;
    const gapEnd = systems[i].top - PRINT_LABEL_PAD;
    tops.push(gapStart <= gapEnd ? (gapStart + gapEnd) / 2 : gapStart);
  }
  const starts = [0];
  let pageStart = 0;
  for (let i = 1; i < tops.length; i++) {
    const end = i + 1 < tops.length ? tops[i + 1] : source.offsetHeight;
    if (end - pageStart > PRINT_HEIGHT_PX && tops[i] > pageStart) {
      starts.push(tops[i]);
      pageStart = tops[i];
    }
  }
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : source.offsetHeight;
    const page = document.createElement("div");
    page.className = "print-page";
    page.style.cssText =
      `position:relative;overflow:hidden;background:#fff;width:${PRINT_WIDTH_PX}px;height:${
        Math.min(end - starts[i], PRINT_HEIGHT_PX)
      }px;`;
    const copy = source.cloneNode(true);
    copy.removeAttribute("id");
    copy.style.cssText +=
      `;position:absolute;margin:0;left:${-contentLeft}px;top:${-starts[
        i
      ]}px;width:${source.offsetWidth}px;height:${source.offsetHeight}px;`;
    cleanCopy(copy);
    // ページの外にある音名は、overflow で隠しても印刷にはみ出すことがあるので、複製から取り除いておく
    const labels = copy.querySelectorAll(".note-name");
    for (let j = 0; j < labels.length; j++) {
      const y = parseFloat(labels[j].style.top);
      if (y < starts[i] - 8 || y > end + 8) labels[j].remove();
    }
    page.appendChild(copy);
    fragment.appendChild(page);
  }
  return fragment;
}

function startPrint(pages, restore) {
  printRoot.textContent = "";
  printRoot.appendChild(pages);
  document.body.classList.add("printing");
  globalThis.addEventListener("afterprint", () => {
    document.body.classList.remove("printing");
    printRoot.textContent = "";
    restore();
    printing = false;
  }, { once: true });
  globalThis.print();
}

function removeAll(root, selector) {
  const elements = root.querySelectorAll(selector);
  for (let i = 0; i < elements.length; i++) elements[i].remove();
}

function printScore() {
  if (printing || !state.display) return;
  printing = true;
  state.printWidth = PRINT_WIDTH_PX;
  renderScore();
  const origin = els.wrap.getBoundingClientRect();
  const systems = els.score.querySelectorAll("g.system");
  const tops = [];
  for (let i = 0; i < systems.length; i++) {
    const rect = systems[i].getBoundingClientRect();
    tops.push({ top: rect.top - origin.top, bottom: rect.bottom - origin.top });
  }
  const left = els.score.querySelector("svg").getBoundingClientRect().left -
    origin.left;
  const pages = paginateForPrint(els.wrap, tops, left, (copy) => {
    removeAll(copy, "#cursor, #measureBox");
    const playing = copy.querySelectorAll(".playing");
    for (let i = 0; i < playing.length; i++) {
      playing[i].classList.remove("playing");
    }
  });
  startPrint(pages, () => {
    state.printWidth = 0;
    renderScore();
    showPosition(state.positionMs, state.visible);
  });
}

// ---- 拡大縮小 ----
// OSMD版・alphaTab版と同じ 50%〜200%、10%刻み。拡大すると1段に入る小節が減って、段が折り返す (組み直し)。
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.0;
const ZOOM_STEP = 0.1;

function updateZoomControls() {
  els.zoomLevel.textContent = `${Math.round(state.zoom * 100)}%`;
  els.zoomOut.disabled = state.zoom <= ZOOM_MIN;
  els.zoomIn.disabled = state.zoom >= ZOOM_MAX;
}

function setZoom(zoom) {
  const clamped = Math.min(
    ZOOM_MAX,
    Math.max(ZOOM_MIN, Math.round(zoom * 10) / 10),
  );
  if (clamped === state.zoom) return;
  state.zoom = clamped;
  updateZoomControls();
  if (!state.display || state.totalMs === 0) return;
  // 組み直しても、見ている位置 (スクロール量の割合) をおおよそ保つ
  const viewport = els.viewport;
  const ratio = viewport.scrollTop / Math.max(1, viewport.scrollHeight);
  renderScore();
  viewport.scrollTop = ratio * viewport.scrollHeight;
  showPosition(state.positionMs, state.visible);
}

// ---- Instrument selection ----
// Only what is drawn changes. Timemap, MIDI and element ids come from the full score, so every instrument
// keeps playing and the highlight / cursor / click-to-play work on whatever is visible.

function childElements(element, name) {
  const found = [];
  for (let i = 0; i < element.children.length; i++) {
    if (element.children[i].localName === name) found.push(element.children[i]);
  }
  return found;
}

function staffNumbers(element) {
  if (element.localName === "staffDef") return [element.getAttribute("n")];
  const defs = element.querySelectorAll("staffDef");
  const numbers = [];
  for (let i = 0; i < defs.length; i++) numbers.push(defs[i].getAttribute("n"));
  return numbers;
}

// A staffDef with its own label is an instrument. A group of unlabeled staffDefs (a piano) is one instrument too.
function readParts(doc) {
  const parts = [];
  const root = doc.querySelector("scoreDef > staffGrp");
  if (!root) return parts;
  const addPart = (element) => {
    const labels = childElements(element, "label");
    const name = labels.length > 0 ? labels[0].textContent.trim() : "";
    parts.push({
      name: name || `Part ${parts.length + 1}`,
      staves: staffNumbers(element),
      element,
    });
  };
  const collect = (group) => {
    for (let i = 0; i < group.children.length; i++) {
      const child = group.children[i];
      if (child.localName === "staffDef") {
        addPart(child);
      } else if (child.localName === "staffGrp") {
        const defs = childElements(child, "staffDef");
        let labeled = false;
        for (let j = 0; j < defs.length; j++) {
          if (childElements(defs[j], "label").length > 0) labeled = true;
        }
        if (defs.length > 0 && !labeled) addPart(child);
        else collect(child);
      }
    }
  };
  collect(root);
  return parts;
}

// MEI of the full score without the staves of the hidden instruments
function buildDisplayMei() {
  const hideLyrics = state.hasLyrics && !els.showLyrics.checked;
  if (state.hiddenParts.size === 0 && !hideLyrics) return state.mei;
  const hidden = new Set();
  for (let i = 0; i < state.parts.length; i++) {
    if (!state.hiddenParts.has(i)) continue;
    for (let j = 0; j < state.parts[i].staves.length; j++) {
      hidden.add(state.parts[i].staves[j]);
    }
  }
  const doc = state.meiDoc.cloneNode(true);

  // Lyrics are <verse> elements inside the notes. Without them the layout closes up the space below the staves
  if (hideLyrics) {
    const verses = doc.querySelectorAll("verse");
    for (let i = 0; i < verses.length; i++) verses[i].remove();
  }
  if (hidden.size === 0) return new XMLSerializer().serializeToString(doc);

  const defs = doc.querySelectorAll("staffDef");
  for (let i = 0; i < defs.length; i++) {
    if (hidden.has(defs[i].getAttribute("n"))) defs[i].remove();
  }
  const groups = doc.querySelectorAll("staffGrp");
  for (let i = groups.length - 1; i >= 0; i--) {
    if (!groups[i].querySelector("staffDef")) groups[i].remove();
  }
  const firstVisible = doc.querySelector("staffDef").getAttribute("n");

  const measures = doc.querySelectorAll("measure");
  for (let i = 0; i < measures.length; i++) {
    const children = measures[i].children;
    for (let j = children.length - 1; j >= 0; j--) {
      const child = children[j];
      if (child.localName === "staff") {
        if (hidden.has(child.getAttribute("n"))) child.remove();
        continue;
      }
      // Slurs, dynamics, ... of a hidden staff go away. The tempo mark moves to the first visible staff.
      const attached = child.getAttribute("staff");
      if (!attached) continue;
      const tokens = attached.split(/\s+/);
      let allHidden = true;
      for (let k = 0; k < tokens.length; k++) {
        if (!hidden.has(tokens[k])) allHidden = false;
      }
      if (!allHidden) continue;
      if (child.localName === "tempo") {
        child.setAttribute("staff", firstVisible);
      } else child.remove();
    }
  }
  return new XMLSerializer().serializeToString(doc);
}

function updatePartLabel() {
  const total = state.parts.length;
  const shown = total - state.hiddenParts.size;
  els.partLabel.textContent = shown === total
    ? `${msg("tracks")} (${total})`
    : `${msg("tracks")} (${shown}/${total})`;
  // The last visible instrument cannot be hidden
  const boxes = els.partList.querySelectorAll("input[type=checkbox]");
  for (let i = 0; i < boxes.length; i++) {
    boxes[i].disabled = shown === 1 && boxes[i].checked;
  }
}

function applyPartSelection() {
  const boxes = els.partList.querySelectorAll("input[type=checkbox]");
  const hidden = new Set();
  for (let i = 0; i < boxes.length; i++) {
    if (!boxes[i].checked) hidden.add(Number(boxes[i].dataset.index));
  }
  if (hidden.size >= state.parts.length) return;
  state.hiddenParts = hidden;
  updatePartLabel();
  rebuildDisplay();
  emit("tracks");
}

// Draw again after the instruments or the lyrics setting changed (Midy and the timemap are not touched)
function rebuildDisplay() {
  state.displayMei = buildDisplayMei();
  state.displayDirty = true;
  renderScore();
  showPosition(state.positionMs, state.visible);
}

function buildPartSelector() {
  els.partList.textContent = "";
  for (let i = 0; i < state.parts.length; i++) {
    const item = document.createElement("div");
    item.className = "form-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = `partCheck${i}`;
    box.className = "form-check-input";
    box.checked = true;
    box.dataset.index = String(i);
    box.addEventListener("change", applyPartSelection);
    const label = document.createElement("label");
    label.className = "form-check-label";
    label.htmlFor = box.id;
    label.textContent = state.parts[i].name;
    item.append(box, label);
    els.partList.appendChild(item);
  }
  updatePartLabel();
}

// Rect of a measure relative to #scoreWrap (independent of scrolling), cached until the next layout.
// The staff lines give a stable extent; the measure's own bounding box also grows with tempo marks,
// stems and slurs, which makes the box and cursor height jump from measure to measure.
function getMeasureRect(measureId) {
  let rect = state.measureRects.get(measureId);
  if (rect) return rect;
  const element = document.getElementById(measureId);
  if (!element) return null;
  const lines = element.querySelectorAll(":scope > g.staff > path");
  const bounds = {
    left: Infinity,
    top: Infinity,
    right: -Infinity,
    bottom: -Infinity,
  };
  if (lines.length > 0) {
    for (let i = 0; i < lines.length; i++) {
      const box = lines[i].getBoundingClientRect();
      bounds.left = Math.min(bounds.left, box.left);
      bounds.top = Math.min(bounds.top, box.top);
      bounds.right = Math.max(bounds.right, box.right);
      bounds.bottom = Math.max(bounds.bottom, box.bottom);
    }
  } else {
    const box = element.getBoundingClientRect();
    bounds.left = box.left;
    bounds.top = box.top;
    bounds.right = box.right;
    bounds.bottom = box.bottom;
  }
  const origin = els.wrap.getBoundingClientRect();
  rect = {
    x: bounds.left - origin.left,
    y: bounds.top - origin.top - STAFF_PADDING,
    w: bounds.right - bounds.left,
    h: bounds.bottom - bounds.top + STAFF_PADDING * 2,
  };
  state.measureRects.set(measureId, rect);
  return rect;
}

// One cursor stop per timemap event that starts a note or rest
function buildFrames() {
  const frames = [];
  const timemap = state.timemap;
  const origin = els.wrap.getBoundingClientRect();
  for (let i = 0; i < timemap.length; i++) {
    const ids = timemap[i].on;
    if (!ids || ids.length === 0) continue;
    let x = Infinity;
    let measure = null;
    let system = null;
    for (let j = 0; j < ids.length; j++) {
      const element = document.getElementById(ids[j]);
      if (!element) continue;
      const target = element.querySelector(".notehead") ?? element;
      const left = target.getBoundingClientRect().left - origin.left;
      if (left < x) x = left;
      if (!measure) {
        measure = element.closest("g.measure");
        system = element.closest("g.system");
      }
    }
    if (!measure || !system || x === Infinity) continue;
    frames.push({
      ms: timemap[i].tstamp,
      x: x - 2,
      systemId: system.id,
      measureId: measure.id,
    });
  }
  state.frames = frames;
}

// Index of the last frame whose time is <= ms
function findFrame(ms) {
  const frames = state.frames;
  let low = 0;
  let high = frames.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (frames[middle].ms <= ms) low = middle;
    else high = middle - 1;
  }
  return low;
}

// rect は #scoreWrap 相対。横スクロール時は1小節ごとに左端へ送る
function keepVisible(rect, cursorX, forceLeft = false) {
  const area = els.viewport.getBoundingClientRect();
  const wrap = els.wrap.getBoundingClientRect();
  const top = wrap.top + rect.y;
  const bottom = top + rect.h;
  const x = cursorX != null ? cursorX : rect.x;
  const left = wrap.left + x;
  const right = left + (cursorX != null ? 4 : rect.w);
  const marginY = 20;
  const marginX = 40;

  if (state.layoutMode === "horizontal") {
    // 小節が変わったときだけ、新しい小節の左端をビュー左端付近へ
    if (!forceLeft) return;
    const measureLeft = wrap.left + rect.x;
    const scrollLeft = els.viewport.scrollLeft + measureLeft - area.left -
      marginX;
    els.viewport.scrollTo({ left: Math.max(0, scrollLeft), behavior: "auto" });
    return;
  }

  const inY = top >= area.top + marginY && bottom <= area.bottom - marginY;
  const inX = left >= area.left + marginX && right <= area.right - marginX;
  if (inY && inX) return;
  const scrollTop = inY
    ? els.viewport.scrollTop
    : els.viewport.scrollTop + top - area.top - area.height * 0.3;
  const scrollLeft = inX
    ? els.viewport.scrollLeft
    : els.viewport.scrollLeft + left - area.left - area.width * 0.3;
  els.viewport.scrollTo({
    top: Math.max(0, scrollTop),
    left: Math.max(0, scrollLeft),
    behavior: "smooth",
  });
}

function updateHighlight(positionMs, visible) {
  for (let i = 0; i < state.highlighted.length; i++) {
    const old = document.getElementById(state.highlighted[i]);
    if (old) old.classList.remove("playing");
  }
  state.highlighted = [];
  if (!visible || !els.showNotes.checked) return;
  const ids = state.toolkit.getElementsAtTime(Math.floor(positionMs)).notes ??
    [];
  for (let i = 0; i < ids.length; i++) {
    const element = document.getElementById(ids[i]);
    if (element) element.classList.add("playing");
  }
  state.highlighted = ids;
}

// Measure highlight box and vertical cursor
function updateOverlay(positionMs, visible) {
  els.measureBox.style.display = "none";
  els.cursor.style.display = "none";
  const frames = state.frames;
  if (!visible || frames.length === 0) return;
  const index = findFrame(positionMs);
  const frame = frames[index];
  const rect = getMeasureRect(frame.measureId);
  if (!rect) return;

  if (els.showMeasure.checked) {
    const box = els.measureBox.style;
    box.display = "block";
    box.width = rect.w + "px";
    box.height = rect.h + "px";
    box.transform = `translate(${rect.x}px, ${rect.y}px)`;
  }

  const mode = els.cursorMode.value;
  let cursorX = frame.x;
  if (els.showCursor.checked) {
    const next = frames[index + 1];
    // Slide toward the next stop, but never across a system break
    if (
      mode === "smooth" && next && next.systemId === frame.systemId &&
      next.ms > frame.ms
    ) {
      const ratio = Math.min(
        1,
        Math.max(0, (positionMs - frame.ms) / (next.ms - frame.ms)),
      );
      cursorX += (next.x - frame.x) * ratio;
    }
    const cursor = els.cursor.style;
    cursor.display = "block";
    cursor.height = rect.h + "px";
    cursor.transform = `translate(${cursorX}px, ${rect.y}px)`;
  }

  // 小節が変わったとき: ページは従来どおり追従、横スクロールは1小節ごとに左端へ
  if (frame.measureId !== state.measureId) {
    state.measureId = frame.measureId;
    keepVisible(rect, cursorX, state.layoutMode === "horizontal");
  }
}

function showPosition(ms, highlight = true) {
  state.positionMs = ms;
  state.visible = highlight;
  updateHighlight(ms, highlight);
  updateOverlay(ms, highlight);
}

// ---- 再生 ----
// 再生・一時停止・音量・ループ・速度・時間・シークバーは、@marmooo/midi-player の <midi-player> のもの。
// プレイヤーの部品と並びは defaultLayout() のまま、見た目は marmooo/timidy と同じ (applyTheme で Bootstrap の小さなクラスだけ足す)。
// その後から、メトロノームと SoundFont のボタン、楽譜のカーソルを再生位置に合わせるイベントを足す。
// SoundFont は、ライブラリの既定 (曲で使う楽器だけを取ってくる、分割した GeneralUser GS) から始めて、ボタンで変えられる。
const SOUNDFONT_LIBRARY_URL = "https://soundfonts.pages.dev";

function getGlobalCSS() {
  const sheet = new CSSStyleSheet();
  let css = "";
  for (const styleSheet of document.styleSheets) {
    try {
      for (const rule of styleSheet.cssRules) css += rule.cssText;
    } catch {
      /* crossorigin の指定が無い別のサイトの CSS は読めないので、飛ばす */
    }
  }
  sheet.replaceSync(css);
  return sheet;
}

function setupPlayer() {
  midiPlayer = new MIDIPlayer(midy);
  midiPlayer.defaultLayout();
  addMetronomeButton();
  addSoundFontButton();
  // applyTheme() は、レイアウトを作ってから呼ぶ。midi-player-btn は、足したメトロノームと SoundFont のボタンにも付いている
  midiPlayer.applyTheme(getGlobalCSS(), {
    "midi-player-btn": "btn bg-light-subtle p-1",
    "midi-player-text": "p-1",
    "midi-player-range": "form-range",
  });
  playerRoot.appendChild(midiPlayer.root);
  bindPlayerSeekBar();
}

// メトロノーム・SoundFont は light DOM の #btnMetronome / #btnSoundFont（icons.svg を <use>）
function addMetronomeButton() {
  const btn = document.getElementById("btnMetronome");
  if (!btn) return;
  btn.onclick = () => setMetronome(!metronomeOn);
}

function addSoundFontButton() {
  // HTML の data-bs-toggle でモーダルを開く
}

// 一覧は、モーダルを最初に開いたときに取ってくる
let soundFontListLoaded = false;

async function loadSoundFontList() {
  if (soundFontListLoaded) return;
  try {
    const response = await fetch(`${SOUNDFONT_LIBRARY_URL}/list.json`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const list = await response.json();
    soundFontList.replaceChildren();
    for (let i = 0; i < list.length; i++) {
      soundFontList.append(buildSoundFontItem(list[i]));
    }
    soundFontListLoaded = true;
  } catch (err) {
    console.error("Failed to load the SoundFont list:", err);
    soundFontList.textContent = msg("soundFontListFailed");
  }
}

function buildSoundFontItem(soundFont) {
  const item = document.createElement("div");
  item.className = "form-check";
  const label = document.createElement("label");
  label.className = "form-check-label";
  const radio = document.createElement("input");
  radio.className = "form-check-input";
  radio.type = "radio";
  radio.name = "soundFont";
  radio.value = soundFont.name;
  radio.checked =
    midiPlayer.soundFontURL === `${SOUNDFONT_LIBRARY_URL}/${soundFont.name}`;
  label.append(radio, ` ${soundFont.name} (`);
  if (soundFont.license.startsWith("http")) {
    const link = document.createElement("a");
    link.href = soundFont.license;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "custom";
    label.append(link);
  } else {
    label.append(soundFont.license);
  }
  label.append(")");
  item.append(label);
  return item;
}

// SoundFont を替える。Midy は読み込み済みの音色を覚えていて、同じ楽器は読み込み直さない。
// 読み込み済みのものをいったん忘れさせてから、新しい SoundFont の音色を、いまの曲の分だけ取ってくる
async function changeSoundFont(name) {
  midiPlayer.soundFontURL = `${SOUNDFONT_LIBRARY_URL}/${name}`;
  // まだ曲を読み込んでいなければ、次に曲を読み込むときから新しい SoundFont になる
  if (!midy.instruments) return;
  // 鳴っている音は、入れ替える音色を使っているので、先に止める
  if (midy.isPlaying || midy.isPaused) await stopPlayback();
  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingTitle.textContent = msg("loadingSound");
  loadingDetail.textContent = msg("loadingSoundDetail");
  loadingProgress.style.width = "90%";
  midy.soundFonts = [];
  for (let i = 0; i < midy.soundFontTable.length; i++) {
    midy.soundFontTable[i] = [];
  }
  try {
    await midy.loadSoundFont(midiPlayer.getSoundFontPaths());
  } catch (err) {
    // 再生を始めるときに、ライブラリがもう一度取りに行く
    console.error("Failed to load the SoundFont:", err);
    showNotice("danger", msg("soundFontFailed"), [
      midiPlayer.soundFontURL,
      err.message,
    ]);
  } finally {
    loadingOverlay.classList.add("d-none");
  }
}

// シークバーはライブラリが Midy をシークする。楽譜のカーソルは、ここで合わせる
function bindPlayerSeekBar() {
  // midi-player のシークバーは position（元テンポ秒）基準（midy.totalTime と同じ単位）
  midiPlayer.seekBarNode.addEventListener("input", () => {
    const end = midy.totalTime > 0 ? midy.totalTime : state.totalMs / 1000;
    const sec = Math.min(
      Math.max(midiPlayer.seekBarNode.value * end, 0),
      state.totalMs / 1000,
    );
    const ms = sec * 1000;
    // 停止中は、シークした位置から次の再生を始める
    if (!midy.isPlaying && !midy.isPaused) state.pendingStartMs = ms;
    state.measureId = "";
    showPosition(ms);
  });
}

// プレイヤーの時間とシークバーを、楽譜上の位置 (元のテンポでの ms) に合わせる。再生中はライブラリが更新するので、止まっているときに使う
function showPlayerPosition(ms) {
  // midi-player 表示も position 時間（元テンポ秒）
  const sec = ms / 1000;
  midiPlayer.currTimeNode.textContent = midiPlayer.formatTime(sec);
  const end = midy.totalTime > 0 ? midy.totalTime : state.totalMs / 1000;
  midiPlayer.seekBarNode.value = end > 0 ? sec / end : 0;
}

function tick() {
  state.frameId = 0;
  if (!midy.isPlaying) return;
  if (!state.seekPending) {
    // midy.currentTime() = 元テンポ秒（startDelay / tempo 済み、preroll 中も安全）
    const ms = midy.currentTime() * 1000;
    showPosition(Math.min(Math.max(ms, 0), state.totalMs), ms >= 0);
  }
  state.frameId = requestAnimationFrame(tick);
}

function startTicking() {
  if (state.frameId === 0) state.frameId = requestAnimationFrame(tick);
}

function seekToMs(targetMs) {
  // Midy.getQueueIndex() returns 0 when seeking past the last event, so stay just inside the end
  const ms = Math.min(Math.max(targetMs, 0), Math.max(0, state.totalMs - 100));
  const sec = ms / 1000; // 元テンポ秒 → midy.seekTo も同じ単位
  state.measureId = "";
  if (midy.isPlaying) {
    state.seekPending = true;
    midy.seekTo(sec);
  } else if (midy.isPaused) {
    midy.seekTo(sec);
  } else {
    // start() always rewinds to 0, so remember the position and apply it on "started"
    state.pendingStartMs = ms;
  }
  showPosition(ms);
  if (!midy.isPlaying) showPlayerPosition(ms);
}

// 停止中なら先頭から (seekToMs で位置を決めてあればそこから)、一時停止中なら続きから再生する。プレイヤーのボタンの表示も切り替わる
function startPlayback() {
  if (state.starting) return;
  state.starting = true;
  // handlePlay / handleResume は曲が終わる (または一時停止する) まで戻らないので、await しない
  const promise = midy.isPaused
    ? midiPlayer.handleResume()
    : midiPlayer.handlePlay();
  promise.finally(() => {
    state.starting = false;
  });
}

async function stopPlayback() {
  if (midy.isPlaying) {
    await midiPlayer.handleStop();
  } else if (midy.isPaused) {
    await midy.stop();
    midiPlayer.playNode.style.display = "initial";
    midiPlayer.pauseNode.style.display = "none";
    midiPlayer.resumeNode.style.display = "none";
  } else {
    resetPlayback();
  }
}

function resetPlayback() {
  state.seekPending = false;
  state.pendingStartMs = 0;
  state.starting = false;
  showPosition(0, false);
  showPlayerPosition(0);
  els.viewport.scrollTo({ top: 0, behavior: "smooth" });
}

function bindMidyEvents() {
  midy.addEventListener("started", () => {
    state.starting = false;
    if (state.pendingStartMs > 0) {
      const sec = state.pendingStartMs / 1000;
      state.pendingStartMs = 0;
      state.seekPending = true;
      midy.seekTo(sec);
    }
    startTicking();
  });
  midy.addEventListener("resumed", () => {
    state.starting = false;
    startTicking();
  });
  midy.addEventListener("paused", () => {
    state.seekPending = false;
    // midy.pause() が内部時刻を正しく保存するので、再 seek は不要
  });
  midy.addEventListener("seeked", () => {
    state.seekPending = false;
  });
  midy.addEventListener("looped", () => {
    state.measureId = "";
  });
  midy.addEventListener("stopped", () => {
    if (!state.suppressStopReset) resetPlayback();
  });
  midy.addEventListener("ended", resetPlayback);
  bindMetronomeEvents(midy);
}

// 結果 { ok, reason } を返す。quiet でなければ、読めなかったときに通知で知らせる

async function loadScore(source, title, quiet = false) {
  let toolkit = null; // 今回の楽譜を読み込む Verovio。入れ替えるまでは、表示中の楽譜に触れない
  loadingOverlay.classList.remove("d-none");
  loadingTitle.textContent = msg("generating");
  loadingDetail.textContent = title
    ? msg("loadingTitleNamed", { title })
    : msg("parsing");
  loadingProgress.style.width = "30%";
  try {
    if (midy.isPlaying || midy.isPaused) await stopPlayback();
    // テキストが取れる形式ならライセンス表示を更新（zip のみのときは後で MEI から取る）
    // 読み込みに失敗した Verovio は、中身が空になってしまう。表示中の楽譜を壊さないよう、
    // 毎回新しい Verovio に読み込み、読めてから入れ替える
    const format = source.text ? detectTextFormat(source.text) : null;
    toolkit = new VerovioToolkit(
      format === "humdrum" ? await humdrumModule() : state.module,
    );
    // 画面の設定で最初から組んでおく (同じ toolkit で描くので、組み直しも二重の読み込みも要らない)
    const layoutKey = applyLayoutOptions(toolkit, 0);
    if (format === "volpiano") toolkit.setOptions({ inputFrom: "volpiano" }); // 自動判定されない形式
    const loaded = source.buffer
      ? toolkit.loadZipDataBuffer(source.buffer)
      : toolkit.loadData(source.text);
    if (!loaded) throw new Error("Verovio could not parse the score");
    const timemap = toolkit.renderToTimemap({
      includeMeasures: true,
      includeRests: true,
    });
    if (timemap.length === 0) throw new Error("No playable notes found");
    const previous = state.toolkit;
    state.toolkit = toolkit;
    toolkit = null; // 入れ替えた
    state.layoutKeys.set(state.toolkit, layoutKey);
    state.totalMs = timemap[timemap.length - 1].tstamp;
    state.timemap = timemap;
    // MEI は1回だけパースして、以降はそのDOMを使い回す
    const meiText = state.toolkit.getMEI();
    const meiDoc = parseXml(meiText);
    metronomeBeats = buildMetronomeBeats(meiDoc, timemap);
    state.fullNotePitches = readNotePitches(meiDoc);
    state.noteInfo = readNoteInfo(meiDoc);
    state.notePitches = state.fullNotePitches;
    const namesAdded = injectPartNames(
      meiDoc,
      readPartNames(readMusicXmlText(source)),
    );
    state.toolkitMei = meiText;
    state.mei = namesAdded
      ? new XMLSerializer().serializeToString(meiDoc)
      : meiText;
    state.meiDoc = meiDoc;
    state.parts = readParts(meiDoc);
    state.hiddenParts = new Set();
    state.hasLyrics = /<verse[\s>]/.test(state.mei);
    els.showLyrics.disabled = !state.hasLyrics;
    els.lyricsLabel.classList.toggle("opacity-50", !state.hasLyrics);
    els.lyricsLabel.title = state.hasLyrics
      ? msg("showLyrics")
      : msg("noLyrics");
    state.displayMei = buildDisplayMei();
    state.displayDirty = true;
    renderScore();
    state.layoutKeys.delete(previous);
    previous.destroy(); // 入れ替え前の Verovio (表示は新しい方に切り替わった)
    buildPartSelector();
    loadingProgress.style.width = "60%";
    // renderToMIDI() returns base64; a plain string passed to loadMIDI() would be treated as a URL
    state.midiBytes = base64ToBytes(state.toolkit.renderToMIDI());
    // MIDI を Midy に読み込み、この曲で使う楽器の音色 (SoundFont) を取ってくる
    await midiPlayer.loadMIDI(
      transposeMidiBytes(state.midiBytes, state.transpose),
    );
    emit("midiloaded");
    loadingTitle.textContent = msg("loadingSound");
    loadingDetail.textContent = msg("loadingSoundDetail");
    loadingProgress.style.width = "90%";
    try {
      await midy.loadSoundFont(midiPlayer.getSoundFontPaths());
    } catch (err) {
      // 再生を始めるときに、ライブラリがもう一度取りに行く
      console.error("Failed to preload SoundFont:", err);
    }
    resetPlayback();
    return { ok: true };
  } catch (err) {
    console.error("Failed to load score:", err);
    if (toolkit) toolkit.destroy(); // 入れ替えなかった Verovio
    const reason = err.message === "Verovio could not parse the score"
      ? msg("parseFailed")
      : err.message === "No playable notes found"
      ? msg("noPlayableNotes")
      : err.message;
    if (!quiet) {
      showNotice("warning", msg("loadScoreFailed"), [
        title,
        msg("supportedFormats", { formats: SUPPORTED_TEXT }),
        msg("detail", { reason }),
      ]);
    }
    return { ok: false, reason };
  } finally {
    loadingOverlay.classList.add("d-none");
  }
}

// ---- 読み込める形式 ----
// テキストの楽譜が、どの形式か。見分けがつかなければ null (ドロップ・貼り付けで、楽譜でないテキストを無視するのにも使う)
function detectTextFormat(text) {
  const head = text.trimStart().slice(0, 4000);
  if (head.startsWith("<")) {
    if (/<(?:score-partwise|score-timewise)[\s>]/.test(head)) return "musicxml";
    if (/<mei[\s>]/.test(head)) return "mei";
    return null;
  }
  if (/^(?:\*\*|!!!)/.test(head)) return "humdrum";
  if (/^(?:%[^\n]*\n\s*)*X:\s*\d+/.test(head) && /^K:/m.test(head)) {
    return "abc";
  }
  if (/^@(?:clef|keysig|timesig|data):/m.test(head)) return "pae";
  if (/^%%\s*$/m.test(head) && /\([^()\s]+\)/.test(head)) return "gabc";
  if (/^[1-9a-z]?-{3}[\w-]*\s*$/.test(head)) return "volpiano";
  return null;
}

// Humdrum を読むには、Humdrum 対応版の Verovio が要る。標準版より約5MB大きいので、
// Humdrum の楽譜を開くときだけ読み込む
const HUMDRUM_MODULE_URL =
  "https://cdn.jsdelivr.net/npm/verovio@6.4.1/dist/verovio-module-hum.mjs";
let humdrumModulePromise = null;

function humdrumModule() {
  if (!humdrumModulePromise) {
    loadingDetail.textContent = msg("loadingHumdrum");
    humdrumModulePromise = import(HUMDRUM_MODULE_URL).then((loaded) =>
      loaded.default()
    );
    humdrumModulePromise.catch(() => {
      humdrumModulePromise = null; // 次に開くときに、もう一度試せるように
    });
  }
  return humdrumModulePromise;
}

// ---- ?q=<楽譜のURL> ----
// 楽譜のURLを ?q= で渡されたら、サンプルの代わりにそれを初期状態で開く (取得はモジュールの先頭で始めている)
const SUPPORTED_TEXT =
  "MusicXML (.musicxml / .xml / .mxl), MEI (.mei), ABC (.abc), Humdrum (.krn / .hum), PAE (.pae), GABC (.gabc), Volpiano";

function showNotice(type, title, lines) {
  const box = document.createElement("div");
  box.className = `alert alert-${type} alert-dismissible fade show shadow mb-2`;
  box.setAttribute("role", "alert");
  const heading = document.createElement("div");
  heading.className = "fw-bold";
  heading.textContent = title;
  box.append(heading);
  for (let i = 0; i < lines.length; i++) {
    const line = document.createElement("div");
    line.className = "small text-break";
    line.textContent = lines[i];
    box.append(line);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "btn-close";
  close.setAttribute("aria-label", msg("close"));
  close.addEventListener("click", () => Alert.getOrCreateInstance(box).close());
  box.append(close);
  document.getElementById("alertArea").append(box);
}

// URL の最後の名前 (無ければ score)
function urlLastName(url) {
  try {
    return decodeURIComponent(
      new URL(url, location.href).pathname.split("/").pop() || "",
    ) || "score";
  } catch (_err) {
    return "score";
  }
}

// 開けなかった理由を通知で知らせる
function showUnsupported(request, response, reason) {
  const lines = [
    request.url,
    msg("supportedFormats", { formats: SUPPORTED_TEXT }),
    `Content-Type: ${response.headers.get("content-type") || msg("none")}`,
  ];
  if (reason) lines.push(msg("detail", { reason }));
  showNotice("warning", msg("unsupportedFormat"), lines);
}

// 形式 (MusicXML・MEI・ABC・Humdrum・PAE・GABC・Volpiano) は、読み込みの中で判定する。読めなければ非対応
async function openQueryScore(bytes, request, response) {
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b; // 圧縮された MusicXML や MEI
  const source = isZip
    ? { buffer: bytes.buffer }
    : { text: new TextDecoder().decode(bytes) };
  const result = await loadScore(source, urlLastName(request.url), true);
  if (!result.ok) {
    showUnsupported(request, response, result.reason);
    return false;
  }
  return true;
}

// ?q= の楽譜を取得して開く。開けたら true。開けないときは理由を通知で知らせて false
async function loadScoreFromQuery() {
  const request = scoreRequest;
  let response;
  try {
    response = await request.promise;
  } catch (err) {
    console.error("Failed to fetch the score:", err);
    showNotice("danger", msg("fetchFailed"), [
      request.url,
      msg("fetchFailedHint"),
    ]);
    return false;
  }
  if (!response.ok) {
    showNotice("danger", msg("fetchFailed"), [
      request.url,
      `HTTP ${response.status} ${response.statusText}`,
    ]);
    return false;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return await openQueryScore(bytes, request, response);
}

// 初期状態の楽譜。?q= で渡されたものがあればそれを、無い (開けない) ときはサンプルを開く
async function loadInitialScore() {
  if (scoreRequest && await loadScoreFromQuery()) return;
  await loadSample();
}

// サンプルの楽譜を、外部ファイルから読む
async function loadSample() {
  try {
    const response = await fetch(SAMPLE_URL);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    await loadScore({ text: await response.text() }, SAMPLE_TITLE);
  } catch (err) {
    console.error("Failed to load the sample score:", err);
    loadingOverlay.classList.add("d-none");
    showNotice("danger", msg("sampleFailed"), [
      decodeURI(SAMPLE_URL.pathname),
      err.message,
    ]);
  }
}

// ---- UI events ----

function changeLang() {
  const langObj = document.getElementById("lang");
  const lang = langObj.options[langObj.selectedIndex].value;
  // このアプリの置き場所 (/verovio-player/ や、import して使うアプリの場所) を保ったまま、言語だけ変える
  const base = location.pathname.replace(
    /(?:(?:en|ja)\/)?(?:index\.html)?$/,
    "",
  );
  location.href = `${base}${lang}/`;
}

function bindUi() {
  // 言語の切り替え
  langSelect.addEventListener("change", changeLang);

  // SoundFont の切り替え: 選んだらモーダルを閉じて (読み込み中の表示が見える)、音源を替える
  soundFontModalElement.addEventListener("show.bs.modal", loadSoundFontList);
  soundFontList.addEventListener("change", (event) => {
    soundFontModal.hide();
    changeSoundFont(event.target.value);
  });
  const closeButtons = soundFontModalElement.querySelectorAll(
    "button.btn-close, .modal-footer button",
  );
  for (let i = 0; i < closeButtons.length; i++) {
    closeButtons[i].addEventListener("click", () => soundFontModal.hide());
  }

  // Hollow noteheads (half and whole notes) only react to clicks on their outline,
  // so fall back to the closest notehead whose bounding box contains the click
  function findNoteAt(event) {
    const direct = event.target.closest("g.note");
    if (direct) return direct;
    const notes = els.score.querySelectorAll("g.note");
    let best = null;
    let bestDistance = Infinity;
    for (let i = 0; i < notes.length; i++) {
      const rect = (notes[i].querySelector(".notehead") ?? notes[i])
        .getBoundingClientRect();
      if (event.clientX < rect.left - 4 || event.clientX > rect.right + 4) {
        continue;
      }
      if (event.clientY < rect.top - 4 || event.clientY > rect.bottom + 4) {
        continue;
      }
      const distance = Math.hypot(
        event.clientX - (rect.left + rect.width / 2),
        event.clientY - (rect.top + rect.height / 2),
      );
      if (distance < bestDistance) {
        best = notes[i];
        bestDistance = distance;
      }
    }
    return best;
  }

  els.score.addEventListener("click", (event) => {
    const note = findNoteAt(event);
    if (!note) return;
    // Click a note to play from there (while stopped, paused or playing)
    const ms = state.toolkit.getTimeForElement(note.id);
    if (ms < 0) return;
    seekToMs(ms);
    if (!midy.isPlaying) startPlayback();
  });

  els.showLyrics.addEventListener("change", rebuildDisplay);

  setupNoteNameSystems(els.noteNameSystem);
  els.print.addEventListener("click", printScore);
  els.zoomOut.addEventListener("click", () => setZoom(state.zoom - ZOOM_STEP));
  els.zoomIn.addEventListener("click", () => setZoom(state.zoom + ZOOM_STEP));

  const btnLayoutPage = $("btnLayoutPage");
  const btnLayoutHorizontal = $("btnLayoutHorizontal");
  if (btnLayoutPage && btnLayoutHorizontal) {
    btnLayoutPage.addEventListener("click", () => {
      if (state.layoutMode === "page") return;
      state.layoutMode = "page";
      btnLayoutPage.classList.add("active");
      btnLayoutHorizontal.classList.remove("active");
      if (state.toolkit) renderScore();
    });
    btnLayoutHorizontal.addEventListener("click", () => {
      if (state.layoutMode === "horizontal") return;
      state.layoutMode = "horizontal";
      btnLayoutHorizontal.classList.add("active");
      btnLayoutPage.classList.remove("active");
      if (state.toolkit) renderScore();
    });
  }
  els.zoomLevel.addEventListener("click", () => setZoom(1));
  setupTransposeSelect(els.transpose);
  els.transpose.addEventListener(
    "change",
    () => changeTransposition(Number(els.transpose.value)),
  );
  els.showNoteNames.addEventListener("change", drawNoteNames);
  els.noteNameSystem.addEventListener("change", drawNoteNames);

  els.showAllParts.addEventListener("click", () => {
    const boxes = els.partList.querySelectorAll("input[type=checkbox]");
    for (let i = 0; i < boxes.length; i++) boxes[i].checked = true;
    applyPartSelection();
  });

  const refreshView = () => {
    els.cursorMode.disabled = !els.showCursor.checked;
    showPosition(state.positionMs, state.visible);
  };
  els.cursorMode.addEventListener("change", refreshView);
  els.showCursor.addEventListener("change", refreshView);
  els.showMeasure.addEventListener("change", refreshView);
  els.showNotes.addEventListener("change", refreshView);

  async function openFile(file) {
    if (file.name.toLowerCase().endsWith(".mxl")) {
      await loadScore({ buffer: await file.arrayBuffer() }, file.name);
    } else {
      await loadScore({ text: await file.text() }, file.name);
    }
  }

  els.file.addEventListener("change", async () => {
    const file = els.file.files[0];
    if (!file) return;
    await openFile(file);
    els.file.value = "";
  });

  // ドラッグ＆ドロップ・貼り付け (Ctrl+V): 画面のどこでも、楽譜のファイルか楽譜のテキストを開ける
  function looksLikeScore(text) {
    return !!text && detectTextFormat(text) !== null;
  }

  // ファイルがあればファイルを、なければ楽譜のテキストとして開く。開けたら true
  function openFromTransfer(transfer) {
    if (transfer.files && transfer.files.length > 0) {
      openFile(transfer.files[0]);
      return true;
    }
    const text = transfer.getData("text/plain");
    if (looksLikeScore(text)) {
      loadScore({ text }, msg("pastedScore"));
      return true;
    }
    return false;
  }

  // ファイルか文字列を運んでいるドラッグだけを扱う (それ以外はブラウザの動きに任せる)
  function carriesScore(e) {
    const types = e.dataTransfer ? e.dataTransfer.types : [];
    for (let i = 0; i < types.length; i++) {
      if (types[i] === "Files" || types[i] === "text/plain") return true;
    }
    return false;
  }

  let dragDepth = 0; // 子要素をまたぐたびに dragenter / dragleave が出るので、深さを数える
  globalThis.addEventListener("dragenter", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault();
    dragDepth++;
    dropTarget.classList.add("drag-over");
  });
  globalThis.addEventListener("dragover", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault(); // これが無いと drop が発生しない
    e.dataTransfer.dropEffect = "copy";
  });
  globalThis.addEventListener("dragleave", (e) => {
    if (!carriesScore(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropTarget.classList.remove("drag-over");
  });
  globalThis.addEventListener("drop", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault(); // ブラウザがファイルを開いてしまうのを防ぐ
    dragDepth = 0;
    dropTarget.classList.remove("drag-over");
    openFromTransfer(e.dataTransfer);
  });

  globalThis.addEventListener("paste", (e) => {
    const target = e.target;
    if (
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type === "text") ||
      target.isContentEditable
    ) return;
    if (e.clipboardData && openFromTransfer(e.clipboardData)) {
      e.preventDefault();
    }
  });

  let resizeTimer = 0;
  let lastWidth = els.score.clientWidth;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const width = els.score.clientWidth;
      if (
        !state.toolkit || state.totalMs === 0 ||
        Math.abs(width - lastWidth) <= 8
      ) return;
      lastWidth = width;
      renderScore();
      showPosition(state.positionMs, state.visible);
    }, 250);
  }).observe(els.viewport);
}

async function init() {
  audioContext = new AudioContext();
  if (audioContext.state === "running") await audioContext.suspend();
  midy = new Midy(audioContext);
  midy.cacheMode = "chunk";
  setupPlayer();
  bindMidyEvents();
  emit("midyready");
  bindUi();
  loadingProgress.style.width = "15%";

  const verovioModule = await createVerovioModule();
  state.module = verovioModule;
  state.toolkit = new VerovioToolkit(verovioModule);
  console.log("Verovio version:", state.toolkit.getVersion());

  await loadInitialScore(); // ?q= で渡された楽譜、無ければサンプル
}

/**
 * 再生順 (リピートは展開済み) の音符の一覧。採点など、音符を「いつ・どの高さで」で扱うアプリ用。
 * 表示しているパートだけが対象。時刻 sec は、楽譜どおりのテンポ (1.0) の秒で、Midy の currentTime() と同じ単位。
 * 移調の分は pitch に含まれる。詳しくは played-notes.js。
 * 楽譜を読み込む前は空を返す。
 * @returns {import("./played-notes.js").PlayedNote[]}
 */
export function listPlayedNotes() {
  const visibleStaves = new Set();
  for (let i = 0; i < state.parts.length; i++) {
    if (state.hiddenParts.has(i)) continue;
    for (let j = 0; j < state.parts[i].staves.length; j++) {
      visibleStaves.add(state.parts[i].staves[j]);
    }
  }
  return collectPlayedNotes({
    timemap: state.timemap,
    pitches: state.fullNotePitches,
    info: state.noteInfo,
    transpose: state.transpose,
    visibleStaves: visibleStaves.size > 0 ? visibleStaves : null,
  });
}

/**
 * 符頭が白抜き (二分音符・全音符など) か。緑の印を、輪だけにするために使う。
 * @param {string} id 音符の id
 */
export function isHollowNote(id) {
  const info = state.noteInfo.get(id);
  return info !== undefined && info.hollow;
}

/**
 * いまの状態 (getter なので、読むたびに最新)。まだできていないものは null。
 */
export const player = {
  get midy() {
    return midy;
  },
  get midiPlayer() {
    return midiPlayer;
  },
  get audioContext() {
    return audioContext;
  },
  /** 楽譜の入れ物 (#scoreWrap)。符頭の位置 (locateNoteHeads) は、この要素が基準 */
  get container() {
    return els.wrap;
  },
  /** 楽譜を載せたスクロール領域 (#viewport) */
  get viewport() {
    return els.viewport;
  },
  get transposeSemitones() {
    return state.transpose;
  },
  msg,
};

init();
