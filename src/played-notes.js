// MEI とタイムマップから、再生順 (リピート展開後) の音符の一覧を作る。DOM の読み取りだけで、Verovio の API には依存しない。
// 採点など、楽譜の音符を「いつ・どの高さで鳴るか」で扱いたいアプリ (verovio-trainer) が使う。
//
// 材料は 3 つ。
//   - タイムマップ (Verovio の renderToTimemap): 音符が鳴り始める時刻 (tstamp, ms) と音符の id。
//     リピートは展開済みで、リピートの 2 回目以降は、元の id に "-rend2" のような接尾辞を付けた id で現れる
//     (楽譜に書かれた音符は 1 つなので、この一覧では、元の id に戻して、何回目かを pass に入れる)。
//   - 音高 (readNotePitches): MEI の pname・oct・臨時記号から。
//   - 音符の情報 (readNoteInfo): どの五線か、装飾音符か、タイの途中・終わりか、符頭が白抜きか。
// タイムマップには、タイの 2 つ目以降の音も入っているが、MIDI には入らない (先頭の音が 1 音として鳴る)。
// 装飾音符は、MIDI と同じ時刻に入っているが、採点はしない。
// 打楽器は、音名 (pname) がないので音高にならず、一覧に入らない。

// MEIの音高: pname (c d e f g a b)・oct・臨時記号。MusicXMLの <alter> は、楽譜に書かれた臨時記号なら <accid> (子要素または属性)、
// 調号や小節内の臨時記号による変化なら accid.ges に入る
const MEI_ACCIDENTAL_ALTER = { s: 1, f: -1, n: 0, ss: 2, x: 2, ff: -2 };
const STEP_SEMITONES = [0, 2, 4, 5, 7, 9, 11]; // c d e f g a b

function meiAccidentalAlter(note) {
  const child = note.querySelector(":scope > accid");
  const value =
    (child
      ? child.getAttribute("accid") ?? child.getAttribute("accid.ges")
      : null) ?? note.getAttribute("accid") ?? note.getAttribute("accid.ges");
  return MEI_ACCIDENTAL_ALTER[value] ?? 0;
}

/**
 * @param {Document} doc MEI をパースしたもの
 * @returns {Map<string, { step: number, alter: number, octave: number }>} 音符の id -> 音高 (step は c=0 ... b=6)
 */
export function readNotePitches(doc) {
  const pitches = new Map();
  const notes = doc.querySelectorAll("note");
  for (let i = 0; i < notes.length; i++) {
    const id = notes[i].getAttribute("xml:id");
    const step = "cdefgab".indexOf(notes[i].getAttribute("pname"));
    if (!id || step < 0) continue; // 打楽器など、音名のない音符
    pitches.set(id, {
      step,
      alter: meiAccidentalAlter(notes[i]),
      octave: parseInt(notes[i].getAttribute("oct"), 10),
    });
  }
  return pitches;
}

/**
 * @typedef {object} NoteInfo
 * @property {string} staff 五線の番号 (staff の n)。パートの staves と同じ形
 * @property {boolean} grace 装飾音符
 * @property {boolean} tiedEnd タイの途中・終わり (新しく鳴らさない音)
 * @property {boolean} hollow 白抜きの符頭 (二分音符・全音符など)
 */

const HOLLOW_DURATIONS = new Set(["1", "2", "breve", "long", "maxima"]);

/**
 * @param {Document} doc MEI をパースしたもの
 * @returns {Map<string, NoteInfo>} 音符の id -> 情報
 */
export function readNoteInfo(doc) {
  // タイは <tie startid endid>。endid の音が、新しく鳴らさない音
  const tiedEnds = new Set();
  const ties = doc.querySelectorAll("tie");
  for (let i = 0; i < ties.length; i++) {
    const endId = ties[i].getAttribute("endid");
    if (endId) tiedEnds.add(endId.replace(/^#/, ""));
  }
  const info = new Map();
  const notes = doc.querySelectorAll("note");
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const id = note.getAttribute("xml:id");
    if (!id) continue;
    const tie = note.getAttribute("tie") ?? ""; // 音符の属性で書かれたタイ (i: 始まり, m: 途中, t: 終わり)
    const chord = note.closest("chord");
    const duration = note.getAttribute("dur") ??
      (chord ? chord.getAttribute("dur") : null);
    const staff = note.closest("staff");
    info.set(id, {
      staff: staff ? staff.getAttribute("n") ?? "" : "",
      grace: note.hasAttribute("grace"),
      tiedEnd: tiedEnds.has(id) || tie.includes("t") || tie.includes("m"),
      hollow: duration !== null && HOLLOW_DURATIONS.has(duration),
    });
  }
  return info;
}

/** MIDI ノート番号 (移調は含まない) */
export function midiNoteOf(pitch) {
  return 12 * (pitch.octave + 1) + STEP_SEMITONES[pitch.step] + pitch.alter;
}

/**
 * @typedef {object} PlayedNote
 * @property {string} id 音符の id (SVG の g.note の id と同じ。リピートでは同じ id が複数回出る)
 * @property {number} pass 何回目の演奏か (1 から。リピートなしは常に 1)
 * @property {number} sec 鳴り始める時刻 (秒。テンポ 1.0 のとき)
 * @property {number} pitch MIDI ノート番号 (移調を含む)
 */

/**
 * @param {object} options
 * @param {object[]} options.timemap Verovio の renderToTimemap の結果
 * @param {Map<string, object>} options.pitches readNotePitches の結果 (移調前)
 * @param {Map<string, NoteInfo>} options.info readNoteInfo の結果
 * @param {number} [options.transpose] 半音単位の移調。既定 0
 * @param {Set<string> | null} [options.visibleStaves] 対象の五線。null なら全部
 * @returns {PlayedNote[]} sec の昇順
 */
export function collectPlayedNotes(options) {
  const REPEAT_ID = /-rend(\d+)$/;
  const { timemap, pitches, info, visibleStaves } = options;
  const transpose = options.transpose ?? 0;
  const result = [];
  for (let i = 0; i < timemap.length; i++) {
    const on = timemap[i].on;
    if (!on) continue;
    for (let j = 0; j < on.length; j++) {
      const repeated = REPEAT_ID.exec(on[j]);
      const id = repeated ? on[j].slice(0, repeated.index) : on[j];
      const pitch = pitches.get(id);
      const noteInfo = info.get(id);
      if (!pitch || !noteInfo) continue;
      if (noteInfo.grace || noteInfo.tiedEnd) continue;
      if (visibleStaves && !visibleStaves.has(noteInfo.staff)) continue;
      result.push({
        id,
        pass: repeated ? parseInt(repeated[1], 10) : 1,
        sec: timemap[i].tstamp / 1000,
        pitch: Math.max(0, Math.min(127, midiNoteOf(pitch) + transpose)),
      });
    }
  }
  result.sort((a, b) => a.sec - b.sec);
  return result;
}
