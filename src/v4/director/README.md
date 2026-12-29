# Local director / planned animatic

This first slice consumes the ordered, source-grounded FilmOutline edited in the script
workflow. It does **not** infer facts from arbitrary prose, call a model, generate sound,
or render video. It groups compatible adjacent beats within the same scene/actor set;
dialogue changes speaker at a cut, actions and spoken lines retain their original IDs.
Unknown actors/locations need review; a known continuity conflict is rejected through
the film-domain validator. A long indivisible beat is preserved and flagged, never cut
in the middle or marked as a verified provider-compatible shot.

Blender Studio's [Singularity story process](https://studio.blender.org/blog/the-story-process-of-singularity/)
estimates early editorial timing by reading the screenplay aloud, and its
[editorial workflow](https://studio.blender.org/tools/pipeline-overview/pre-production/editorial)
starts with the rough animatic and iteratively replaces available material.
[Storyboard](https://studio.blender.org/tools/pipeline-overview/pre-production/storyboard)
uses a 3D base for spatial awareness. The practical design here is the smallest
offline approach with explicit authored facts, estimate/override durations and the
existing exact timeline clock. A fully semantic model director can later supply the
same proposal, subject to the same validator. Directly mapping every paragraph to a
shot or using free-text model results alone would hide missing or reordered events.
No Blender runtime or third-party source was copied.

- `proposeDirector(outline,{id,frameRate,...timingOptions})` returns a reviewable
  `DirectorProposal` with stable IDs, source-bound beat IDs and requested entities.
- `compileAnimatic(outline,proposal,frameRate,...)` returns integer half-open planned
  shot/cue ranges; it rejects insufficient time, invalid frame duration and the
  wrong source revision. A cue is explicitly `evidence: "planned"`, not a spoken
  record; observed voice must be separately verified from actual media.
- Dialog timing is a rough CJK character / other-language word estimate with
  punctuation pauses. Actions begin with a 2-second estimate, not an observed
  duration. `beatDurationSeconds` can override these before re-planning; pass the
  same estimates when compiling. A future measured voice asset should supply
  actual read-through values. Target duration is a review hint, not a forced speedup.
- User may adjust durations or grouping by editing proposal data; film domain
  validates the result. No external I/O; repository command revision guards the
  eventual apply. Does not implement cinematic blocking, inference of gestures,
  real audio/3D/video production, provider capability discovery or finished film QA.

Test from the repository using `pnpm exec vitest run src/v4/director/director.test.ts`.
