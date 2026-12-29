# F10/F14 voice alignment evidence

prepareSpeechEvidenceBinding selects the active episode, current language variant, exact line/
beat/shot/selected take/director/source revisions, full independently registered short voice
WAV and an actual matching audio occurrence inside one complete current subtitle cue. The
bindingId hashes these facts, source and language text, asset IDs/hashes, voice placement,
picture clock and source ranges. ASR provider target must be {projectId,targetId:lineId,
revision:bindingId}. The caller supplies real decoded audio from readApprovedSpeechAudio.
The registered content-addressed path can have a generic .media extension: actual RIFF/WAVE
bytes and measured samples establish audio type, not the filename. Subranges of a longer
voice asset are deliberately not uploaded or guessed; first import a separately approved
exact short audio segment.

saveSpeechEvidence(binding,result,receipt) is a backend-only local persistence action. The
caller must supply the actual result of executeTranscription and actual trusted application-global
DispatchLedger.find(result.requestId) receipt, not a renderer declaration. The local project
verifies request ID/response ID/model/current source digest/ledger target and result state,
actual registered voice SHA/RIFF bytes, sample count, exact source and timeline word/segment
coordinates, original expected turn and unreviewed speaker identity/confidence. It stores
only the binding/evidence and opaque request/response IDs, not credentials, account data,
billing proofs or audio payload. A ledger receipt is not proof that a speaker is a given
actor; it is not a cryptographic signature of provider content. No network or billing is
performed by saving a record. Provider response parsing and trusted receipt verification
remain the backend adapter's responsibility.

Records live in a dedicated SQLite speech_evidence table, not film adoption or the editable
subtitle document. No project revision/undo changes; repeated request IDs cannot rewrite the
result. listSpeechEvidence re-derives whether the exact current binding and voice bytes remain
valid, including episode, language, manual revision, take, voice or trim changes. Results already
stale at return stay stale, even if user later restores an identical edit. Earlier current results
may become usable again only when every original binding is restored exactly.

suggestStoredSpeechCue(recordId,{wordIndexes,characterId}) rechecks the current binding and
voice hash. The reviewer must explicitly choose actual contiguous timed words and the known
character for the source line; multiple labels, missing offsets or gap-spanning segments reject.
The returned recognized words/time are a **suggestion only**, no subtitle write/approve action.
No automatic assignment of provider speaker labels, no overwrite of manual translation or
voice version, no fabricated timing/recognition. Actual human listening and approval remain
required; a separate future explicit edit may author a subtitle cue.

Tests use real locally imported silent WAV, actual decoded sample count, injected protocol
responses and a real synthetic local ledger; these test provenance and persistence, NOT
recognition accuracy, speech performance, speaker identity or payment eligibility.
