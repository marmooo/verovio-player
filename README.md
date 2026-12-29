# Verovio Player

Play scores (MusicXML, MEI, ABC, Humdrum and more) with
[Verovio](https://github.com/rism-digital/verovio) rendering and
[Midy](https://github.com/marmooo/midy) playback. Supports metronome, transpose,
cursor, lyrics, note names, zoom, instrument selection and print.

## Build

```
bash build.sh
```

## Using from another app

`src/index.js` can be imported by another page (for example
[verovio-trainer](https://github.com/marmooo/verovio-trainer)). Importing it
builds the player UI as usual, so the page needs the same DOM (ids) as this
app's `index.html`.

```js
import {
  isHollowNote,
  listPlayedNotes,
  locateNoteHeads,
  player,
  playerEvents,
} from "/verovio-player/index.js";

playerEvents.addEventListener("midiloaded", () => {
  // notes in playback order (repeats expanded): { id, pass, sec, pitch }
  const notes = listPlayedNotes();
});
playerEvents.addEventListener("rendered", () => {
  // positions of the rendered note heads: { id, head, stem, isChord }
  const heads = locateNoteHeads();
});
```

- `player`: current state (`midy`, `midiPlayer`, `audioContext`, `container`,
  ...), read through getters.
- `playerEvents`: `midyready`, `midiloaded`, `tracks`, `rendered`.
- `listPlayedNotes()` (see `src/played-notes.js`): only the parts that are
  shown. `sec` is in seconds at tempo 1.0, the same unit as Midy
  `currentTime()`. The transposition is included in `pitch`. `id` is the id of
  the note in the score (the `g.note` of the SVG); in the repeats, the same `id`
  comes again with a bigger `pass`.
- `locateNoteHeads()`: positions are relative to the top left of
  `player.container`.
- Test: `deno test -A tests/played-notes_test.js` checks the notes against the
  MIDI rendered by Verovio (repeats, ties, grace notes, accidentals, parts,
  transposition).

## Attribution

Score rendering uses [Verovio](https://github.com/rism-digital/verovio)
(LGPL-2.1). See [licenses/verovio.txt](licenses/verovio.txt).

This project is not affiliated with or endorsed by the Verovio project.
