// played-notes.js の確認。Verovio で楽譜を読み、タイムマップと MEI から collectPlayedNotes が返す音符が、
// Verovio が作った MIDI のノートオン (時刻と音程) と一致することを、いくつかの楽譜で確かめる。
//   - タイの 2 つ目以降 (MIDI にない) と、装飾音符 (採点しない) は、一覧に入れない
//   - リピートは展開されて、同じ音符が 2 回出る
//   - 表示しないパートと、移調が効く
//
// 実行:  deno test -A tests/played-notes_test.js

import {
  collectPlayedNotes,
  readNoteInfo,
  readNotePitches,
} from "../src/played-notes.js";

const root = new URL("../", import.meta.url).pathname;
const { JSDOM } = await import("npm:jsdom@26");
const { default: createVerovioModule } = await import("npm:verovio@6.4.1/wasm");
const { VerovioToolkit } = await import("npm:verovio@6.4.1/esm");
const verovioModule = await createVerovioModule();
const dom = new JSDOM("");

function parseXml(text) {
  return new dom.window.DOMParser().parseFromString(text, "application/xml");
}

// SMF のノートオン (打楽器の channel 10 は除く) を、ミリ秒で返す (テンポ変化に対応)
function readMidiNoteOns(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const ticksPerQuarter = (bytes[12] << 8) | bytes[13];
  const noteOns = [];
  const tempos = [];
  let position = 8 +
    ((bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7]);
  while (position + 8 <= bytes.length) {
    const trackEnd = position + 8 +
      ((bytes[position + 4] << 24) | (bytes[position + 5] << 16) |
        (bytes[position + 6] << 8) | bytes[position + 7]);
    let index = position + 8;
    let tick = 0;
    let running = 0;
    while (index < trackEnd) {
      let delta = 0;
      while (bytes[index] & 0x80) delta = delta * 128 + (bytes[index++] & 0x7f);
      delta = delta * 128 + bytes[index++];
      tick += delta;
      const status = bytes[index];
      if (status === 0xff || status === 0xf0 || status === 0xf7) {
        const type = bytes[index + 1];
        let next = index + (status === 0xff ? 2 : 1);
        let length = 0;
        while (bytes[next] & 0x80) {
          length = length * 128 + (bytes[next++] & 0x7f);
        }
        length = length * 128 + bytes[next++];
        if (status === 0xff && type === 0x51) {
          tempos.push({
            tick,
            microsPerQuarter: (bytes[next] << 16) | (bytes[next + 1] << 8) |
              bytes[next + 2],
          });
        }
        index = next + length;
        continue;
      }
      if (status & 0x80) {
        running = status;
        index++;
      }
      const type = running & 0xf0;
      if (type === 0x90 && bytes[index + 1] > 0 && (running & 0x0f) !== 9) {
        noteOns.push({ tick, key: bytes[index] });
      }
      index += type === 0xc0 || type === 0xd0 ? 1 : 2;
    }
    position = trackEnd;
  }
  tempos.sort((a, b) => a.tick - b.tick);
  if (tempos.length === 0 || tempos[0].tick > 0) {
    tempos.unshift({ tick: 0, microsPerQuarter: 500000 });
  }
  const toMs = (target) => {
    let ms = 0;
    for (let i = 0; i < tempos.length; i++) {
      const start = tempos[i].tick;
      if (start >= target) break;
      const end = i + 1 < tempos.length
        ? Math.min(tempos[i + 1].tick, target)
        : target;
      ms += (end - start) / ticksPerQuarter * tempos[i].microsPerQuarter / 1000;
    }
    return ms;
  };
  return noteOns.map((n) => ({ ms: Math.round(toMs(n.tick)), key: n.key }));
}

// excluded: MIDI にはあるが、一覧に入れない音の数 (装飾音符)
// hide: 表示しない五線の番号 (staff n)、transpose: 半音単位
function check(name, xml, expectations = {}) {
  Deno.test(name, () => {
    const toolkit = new VerovioToolkit(verovioModule);
    if (!toolkit.loadData(xml)) {
      throw new Error(`Verovio could not parse: ${name}`);
    }
    const timemap = toolkit.renderToTimemap({
      includeMeasures: true,
      includeRests: true,
    });
    const mei = parseXml(toolkit.getMEI());
    const transpose = expectations.transpose ?? 0;
    const visibleStaves = new Set();
    for (const staff of mei.querySelectorAll("scoreDef staffDef")) {
      const n = staff.getAttribute("n");
      if (n !== expectations.hide) visibleStaves.add(n);
    }
    const played = collectPlayedNotes({
      timemap,
      pitches: readNotePitches(mei),
      info: readNoteInfo(mei),
      transpose,
      visibleStaves: expectations.hide === undefined ? null : visibleStaves,
    });

    const counts = new Map();
    const noteOns = readMidiNoteOns(toolkit.renderToMIDI());
    for (let i = 0; i < noteOns.length; i++) {
      const key = `${noteOns[i].ms}|${noteOns[i].key + transpose}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let notInMidi = 0;
    let sorted = true;
    for (let i = 0; i < played.length; i++) {
      const key = `${Math.round(played[i].sec * 1000)}|${played[i].pitch}`;
      const count = counts.get(key) ?? 0;
      if (count > 0) counts.set(key, count - 1);
      else notInMidi++;
      if (i > 0 && played[i - 1].sec > played[i].sec) sorted = false;
    }
    let midiNotInPlayed = 0;
    for (const count of counts.values()) midiNotInPlayed += count;
    // 表示しない五線の音は、MIDI にはある
    const expectedLeft = (expectations.excluded ?? 0) +
      (expectations.hiddenNotes ?? 0);

    const errors = [];
    if (notInMidi !== 0) errors.push(`MIDI にない音符 ${notInMidi} 個`);
    if (midiNotInPlayed !== expectedLeft) {
      errors.push(
        `一覧にない MIDI のノートオン ${midiNotInPlayed} 個 (除く音は ${expectedLeft} 個のはず)`,
      );
    }
    if (!sorted) errors.push("sec の昇順になっていない");
    const lastPass = played.reduce((max, n) => Math.max(max, n.pass), 0);
    if (expectations.passes !== undefined && lastPass !== expectations.passes) {
      errors.push(`最大の pass ${lastPass} (期待 ${expectations.passes})`);
    }
    if (
      expectations.notes !== undefined && played.length !== expectations.notes
    ) {
      errors.push(`音符数 ${played.length} (期待 ${expectations.notes})`);
    }
    if (errors.length > 0) throw new Error(errors.join("\n"));
  });
}

// ---- 作った楽譜 (MusicXML) ----
const pitch = (step, octave, alter) =>
  `<pitch><step>${step}</step>${
    alter ? `<alter>${alter}</alter>` : ""
  }<octave>${octave}</octave></pitch>`;
const note = (step, octave, duration, extra = "") =>
  `<note>${
    pitch(step, octave)
  }<duration>${duration}</duration><type>quarter</type>${extra}</note>`;
const rest = (duration) =>
  `<note><rest/><duration>${duration}</duration><type>quarter</type></note>`;
const grace = (step, octave) =>
  `<note><grace/>${pitch(step, octave)}<type>eighth</type></note>`;
const chordNote = (step, octave, duration) =>
  `<note><chord/>${
    pitch(step, octave)
  }<duration>${duration}</duration><type>quarter</type></note>`;
const tieStart =
  '<tie type="start"/><notations><tied type="start"/></notations>';
const tieStop = '<tie type="stop"/><notations><tied type="stop"/></notations>';

function measure(number, body, { first = false, repeat = "" } = {}) {
  const attributes = first
    ? "<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>"
    : "";
  const left = repeat === "forward"
    ? '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>'
    : "";
  const right = repeat === "backward"
    ? '<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>'
    : "";
  return `<measure number="${number}">${left}${attributes}${body}${right}</measure>`;
}

function score(parts) {
  const list = parts.map((p, i) =>
    `<score-part id="P${i + 1}"><part-name>${
      p.name ?? `Part ${i + 1}`
    }</part-name></score-part>`
  ).join("");
  const bodies = parts.map((p, i) =>
    `<part id="P${i + 1}">${p.measures.join("")}</part>`
  ).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list>${list}</part-list>${bodies}</score-partwise>`;
}

const cdef = [
  note("C", 4, 1),
  note("D", 4, 1),
  note("E", 4, 1),
  note("F", 4, 1),
].join("");

// 実際の楽譜
for (
  const file of [...Deno.readDirSync(`${root}src/musicxml`)].map((entry) =>
    entry.name
  ).sort()
) {
  if (!file.endsWith(".musicxml")) continue;
  check(file, Deno.readTextFileSync(`${root}src/musicxml/${file}`));
}

check(
  "リピート (小節 1-2 を 2 回)",
  score([{
    measures: [
      measure(1, cdef, { first: true, repeat: "forward" }),
      measure(2, note("G", 4, 4), { repeat: "backward" }),
      measure(3, note("C", 5, 4)),
    ],
  }]),
  { notes: 11, passes: 2 },
);
check(
  "タイ (タイの先は数えない)",
  score([{
    measures: [
      measure(1, note("C", 4, 2, tieStart) + note("C", 4, 2, tieStop), {
        first: true,
      }),
      measure(2, note("D", 4, 4)),
    ],
  }]),
  { notes: 2, tiedEnds: 1 },
);
check(
  "和音・休符",
  score([{
    measures: [
      measure(
        1,
        note("C", 4, 1) + chordNote("E", 4, 1) + chordNote("G", 4, 1) +
          rest(1) + note("D", 4, 2),
        { first: true },
      ),
    ],
  }]),
  { notes: 4 },
);
check(
  "装飾音符 (一覧に入れない)",
  score([{
    measures: [
      measure(
        1,
        grace("D", 4) + note("C", 4, 1) + note("E", 4, 1) + note("F", 4, 2),
        { first: true },
      ),
    ],
  }]),
  { notes: 3, excluded: 1 },
);
check(
  "臨時記号 (F♯ と B♭)",
  score([{
    measures: [
      measure(
        1,
        `<note>${
          pitch("F", 4, 1)
        }<duration>1</duration><type>quarter</type><accidental>sharp</accidental></note>` +
          `<note>${
            pitch("B", 3, -1)
          }<duration>1</duration><type>quarter</type></note>` + note("C", 4, 2),
        { first: true },
      ),
    ],
  }]),
  { notes: 3 },
);
const twoParts = [
  { name: "A", measures: [measure(1, cdef, { first: true })] },
  { name: "B", measures: [measure(1, note("G", 3, 4), { first: true })] },
];
check("2 つのパート (すべて表示)", score(twoParts), { notes: 5 });
check("2 つのパート (2 つめを表示しない)", score(twoParts), {
  notes: 4,
  hide: "2",
  hiddenNotes: 1,
});
check("移調 (+2 半音)", score(twoParts), { notes: 5, transpose: 2 });
