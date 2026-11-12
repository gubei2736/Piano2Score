import type { JobResultResponse } from "../types/api";

export const DEMO_MUSICXML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1">
      <part-name>Piano</part-name>
    </score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>4</divisions>
        <key><fifths>-3</fifths></key>
        <time><beats>12</beats><beat-type>8</beat-type></time>
        <staves>2</staves>
        <clef number="1"><sign>G</sign><line>2</line></clef>
        <clef number="2"><sign>F</sign><line>4</line></clef>
      </attributes>
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>G</step><octave>3</octave></pitch><duration>2</duration><voice>2</voice><type>eighth</type><staff>2</staff></note>
      <note><pitch><step>B</step><alter>-1</alter><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>G</step><octave>3</octave></pitch><duration>2</duration><voice>2</voice><type>eighth</type><staff>2</staff></note>
      <note><pitch><step>B</step><alter>-1</alter><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
    </measure>
    <measure number="2">
      <note><pitch><step>F</step><octave>5</octave></pitch><grace slash="yes"/><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>G</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>B</step><alter>-1</alter><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
    </measure>
    <measure number="3">
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>A</step><alter>-1</alter><octave>2</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
    </measure>
    <measure number="4">
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>12</duration><voice>1</voice><type>half</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>B</step><alter>-1</alter><octave>2</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>F</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>
      <note><pitch><step>A</step><alter>-1</alter><octave>3</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`;

export const DEMO_SIMPLIFIED_MUSICXML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtd/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1">
      <part-name>Piano</part-name>
    </score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>4</divisions>
        <key><fifths>-3</fifths></key>
        <time><beats>12</beats><beat-type>8</beat-type></time>
        <staves>2</staves>
        <clef number="1"><sign>G</sign><line>2</line></clef>
        <clef number="2"><sign>F</sign><line>4</line></clef>
      </attributes>
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>3</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
    </measure>
    <measure number="2">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
      <note><pitch><step>B</step><alter>-1</alter><octave>3</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
    </measure>
    <measure number="3">
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>A</step><alter>-1</alter><octave>2</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
    </measure>
    <measure number="4">
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/><staff>1</staff></note>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>12</duration><voice>1</voice><type>half</type><dot/><staff>1</staff></note>
      <backup><duration>24</duration></backup>
      <note><pitch><step>B</step><alter>-1</alter><octave>2</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
      <note><pitch><step>A</step><alter>-1</alter><octave>3</octave></pitch><duration>12</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`;

export const DEMO_JOB_RESULT: JobResultResponse = {
  job_id: "demo_chopin_op9_no2",
  title: "Nocturne in Eb Major, Op. 9 No. 2",
  audio_filename: "肖邦 - 夜曲 Op.9 No.2.wav",
  detected_key: "Eb Major",
  key_is_heuristic: false,
  detected_time_signature: "12/8",
  time_signature_is_heuristic: false,
  average_bpm: 66.0,
  base_bpm: 66.0,
  acc_confidence_estimate: 0.982,
  simplicity_mode: "standard",
  revision: 1,
  duration_sec: 16.0,
  musicxml_content: DEMO_MUSICXML,
  time_map: [
    { sec: 0.0, ql: 0.0, measure: 1, beat: 1 },
    { sec: 0.91, ql: 1.5, measure: 1, beat: 2 },
    { sec: 1.82, ql: 3.0, measure: 1, beat: 3 },
    { sec: 2.73, ql: 4.5, measure: 1, beat: 4 },
    { sec: 3.64, ql: 6.0, measure: 2, beat: 1 },
    { sec: 4.55, ql: 7.5, measure: 2, beat: 2 },
    { sec: 5.45, ql: 9.0, measure: 2, beat: 3 },
    { sec: 6.36, ql: 10.5, measure: 2, beat: 4 },
    { sec: 7.27, ql: 12.0, measure: 3, beat: 1 },
    { sec: 8.18, ql: 13.5, measure: 3, beat: 2 },
    { sec: 9.09, ql: 15.0, measure: 3, beat: 3 },
    { sec: 10.0, ql: 16.5, measure: 3, beat: 4 },
    { sec: 10.91, ql: 18.0, measure: 4, beat: 1 },
    { sec: 11.82, ql: 19.5, measure: 4, beat: 2 },
    { sec: 12.73, ql: 21.0, measure: 4, beat: 3 },
    { sec: 13.64, ql: 22.5, measure: 4, beat: 4 },
  ],
  pedal_intervals: [
    { start_sec: 0.05, end_sec: 1.75, start_ql: 0.0, end_ql: 2.75 },
    { start_sec: 1.85, end_sec: 3.55, start_ql: 3.0, end_ql: 5.75 },
    { start_sec: 3.68, end_sec: 7.15, start_ql: 6.0, end_ql: 11.75 },
    { start_sec: 7.3, end_sec: 10.8, start_ql: 12.0, end_ql: 17.75 },
    { start_sec: 10.95, end_sec: 14.5, start_ql: 18.0, end_ql: 23.75 },
  ],
  notes_metadata: [
    {
      id: "demo_n1",
      pitch: "Bb4",
      midi: 70,
      measure: 1,
      beat: 1.0,
      onset_sec: 0.0,
      duration_ql: 0.5,
      hand: "right",
      confidence: 0.99,
      needs_review: false,
    },
    {
      id: "demo_n2",
      pitch: "G5",
      midi: 79,
      measure: 1,
      beat: 1.33,
      onset_sec: 0.3,
      duration_ql: 1.5,
      hand: "right",
      confidence: 0.99,
      needs_review: false,
    },
    {
      id: "demo_grace_1",
      pitch: "F5",
      midi: 77,
      measure: 2,
      beat: 1.0,
      onset_sec: 3.61,
      duration_ql: 0.0,
      hand: "right",
      confidence: 0.72,
      needs_review: true,
      is_grace: true,
      review_reason: "grace_candidate",
      review_detail: "波形对齐差 +12ms，短时值倚音候选",
    },
    {
      id: "demo_n3",
      pitch: "C5",
      midi: 72,
      measure: 2,
      beat: 1.0,
      onset_sec: 3.64,
      duration_ql: 1.5,
      hand: "right",
      confidence: 0.98,
      needs_review: false,
    },
    {
      id: "demo_n4",
      pitch: "C4",
      midi: 60,
      measure: 4,
      beat: 2.0,
      onset_sec: 11.82,
      duration_ql: 1.5,
      hand: "right",
      confidence: 0.68,
      needs_review: true,
      review_reason: "hand_ambiguous",
      review_detail: "由于双音下行，模型建议归入右手",
    },
  ],
};
