# Phase 1 Film contract

- `ProjectSnapshot.film.scriptRevision` points to the exact archived text and SHA-256 in
  `scriptSources`. New edit creates a fresh ID even if the earlier text later repeats; undo/redo
  restores the exact revision, no rewriting of old proposals.
- `setFilmOutline { outline }` supplies source-grounded ordered beats, scenes, entities. Source range
  offsets are half-open JS UTF-16 indices into exact source. Source gaps may contain whitespace only;
  overlapping ranges support multiple beats from one source sentence. Dialogue preserves the original
  substring and explicit speaker, action prose is a creative interpretation, not semantic truth proof.
- `addDirectorProposal { proposal }` records a complete structural plan, no adoption.
  `adoptDirectorProposal { proposalId }` alone creates/updates stable project shot records. Ordered
  active scene/shot presentation comes from the outline/proposal; old records remain addressable so
  no timeline/media references are removed. A new outline invalidates earlier plan bases even with
  unchanged script text. `currentDirectorProposal` returns only matching current adoption.
- Reference candidate IDs bind immutable image asset, semantic entity ID, role, script revision and
  outline ID. Asynchronous stale candidates may be kept in the inbox; adoption must match current
  basis and is explicit. `currentAssetCandidates` returns only currently adopted references. Old
  choices remain visible in `adoptions`; media bytes never disappear on undo.
- Commands go through `ProjectRepository.execute`, not direct SQLite patches, and are atomic with
  the existing history/receipt journal. Undo restores the affected film/scene/shot bundle, not the
  timeline or media. The new greenfield Phase 1 data shape assumes a newly created v4 project; no v3
  migration. Historical source/outline/proposal validation and scoped JSON undo bundles prioritize
  correctness in this slice; large serial/long novel workloads still need measured profiling.
- Planned lines are NOT observed spoken lines. No subtitle-only or text-only result constitutes
  speech-performance verification. Actual playback, voice identity, generation and creative QC are
  separate contracts.

Design references, no copied code:
[Blender Studio Editorial](https://studio.blender.org/tools/pipeline-overview/pre-production/editorial)
describes the rough animatic evolving before finished footage;
[Kitsu production setup](https://github.com/cgwire/kitsu-developer-documentation/blob/main/docs/guides/production-setup.md)
and [publishing](https://github.com/cgwire/kitsu-developer-documentation/blob/main/docs/guides/publishing.md)
separate identity from reviewable versions. This module keeps the same concepts without importing a
production-management server or assuming review previews are approved output.
