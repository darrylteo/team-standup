-- Meeting transcript and minutes (docs/TRANSCRIPTION.md).

-- Voice samples belong to the person, like the avatar. Only the owner can play or delete them (rule S8);
-- recorders receive the embeddings of a project's active members to put names on transcript lines.
CREATE TABLE voice_samples (
  id INTEGER PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id),
  audio TEXT NOT NULL,      -- base64 WAV, 16 kHz mono, ≤1 MB (rule S3)
  seconds REAL NOT NULL,
  embedding TEXT NOT NULL,  -- JSON array of unit-length vectors, one per 3 s of the sample
  model TEXT NOT NULL,      -- the model that made the embedding; embeddings from other models are ignored
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX voice_samples_member ON voice_samples (member_id);

-- One row per transcribed stretch of speech. seq is the recorder's piece number, so a retried upload replaces its rows.
CREATE TABLE transcript_segments (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  meeting_date TEXT NOT NULL,
  seq INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  text TEXT NOT NULL,
  speaker_id INTEGER REFERENCES members(id),
  speaker_source TEXT,      -- 'voice', 'presenter' or 'person'
  score REAL                -- share of the segment's voice windows that agreed on the speaker
);
CREATE INDEX transcript_segments_meeting ON transcript_segments (project_id, meeting_date, start_ms);

CREATE TABLE minutes (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  meeting_date TEXT NOT NULL,
  draft TEXT,               -- JSON from the LLM, with quote checks
  markdown TEXT NOT NULL DEFAULT '',
  model TEXT,
  drafted_at TEXT,
  accepted_by INTEGER REFERENCES members(id),
  accepted_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, meeting_date)
);
