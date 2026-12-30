# Source-grounded model request contracts

1. segmentSource preserves the entire original JS string and matches the project's UTF-8 SHA-256.
   Half-open UTF-16 chunk offsets reconstruct exact text (including CRLF/emoji and the last
   unpunctuated words). Markdown/chapter/scene headings and paragraph/sentence breaks are
   suggestions, not automatically inferred story scenes. Bounded chunk size is a caller-adjustable
   UTF-16 budget, not a provider tokenizer estimate; a very long passage is split rather than
   truncated. Explicit reviewer boundaries can replace it.
2. approveSegmentation confirms exact source hash and chunk IDs. This is **not** authorization
   to upload the manuscript. Empty whitespace-only ranges use accountWhitespaceChunk locally.
   compileOutlineRequest contains only the selected chunk plus the caller's confirmed identity
   catalog, not all source text. For sequential extraction, supply already confirmed identities for
   subsequent chunks; conflicting IDs require review, never auto-merge. Each output's absolute
   UTF-16 evidence spans and verbatim quotes must match the exact input chunk.
3. decodeOutlineResponse(request,value,currentScope) validates schema, current source/boundary
   digest, required ordered ranges, exact literal fact excerpts, identity evidence, dialogue
   references and explicit recognized speaker-name line labels. Ambiguous prose attribution is
   a review item, even when the character's name appears somewhere in the source.
   assembleFilmOutline requires every approved chunk in order and uses the existing FilmOutline
   validator. Contextual evidence range coverage does not prove all action text was extracted.
   The assembled candidate includes a derived actionTextReview, shared with the existing outline
   confirmation UI: uniquely located literal excerpts may cover a shared wide quote; uncovered
   nonblank source ranges and ambiguous/paraphrased actions are nonblocking review advice, not
   a claim of missing events or narrative completeness. No dialogue-prefix check is replaced.
   confirmOutlineSpeakers requires every ambiguous beat explicitly reviewed and permits
   a correction to another known character. The caller must present the candidate for reviewer
   approval before issuing the existing setFilmOutline command; creative expansions are separate.
4. compileDirectorRequest binds the exact approved outline, selected reference asset digests and
   candidate IDs. No media bytes or secret are included. decodeDirectorResponse requires a current
   directorScope, uses core ordered-beat/speaker validation AND actual compileAnimatic timing gate,
   preserves known references, warns on plan issues and rejects impossible planned beat duration.
   The result's animatic, lines and reference selections are planned, not actual spoken/consumed
   evidence. A model plan does not automatically adopt itself.

Both compile methods return a job directly usable by the existing provider prepareRequest
contract and the local decoder as response validator. Bind actual project ID, chunk/outline target
ID and compiled request ID as target revision; recompile against the latest approved source/
outline/references before the remote guard. Provider still needs account/model capability, exact
request approval, and trusted credit-only funding. This module has no network/credentials and
does not auto-dispatch.

**Structural limits:** JSON Schema cannot prove narrative meaning. A quote may contain words but
still be an incorrect interpretation or omit events inside a broad span. Explicit label
attribution is checked only for known direct speaker labels; subtle attribution needs review.
Fact excerpts and actions are separate from proposed expansion descriptions. Expansion text is
an untrusted suggestion, NOT verified world truth or a guarantee that motives, events and outcome
are unchanged. Human review and actual audio/visual evidence are necessary. IDs/quotes/coverage
prevent concrete structural corruption, not all hallucination.

Official references (no copied code): [Gemini structured outputs](https://ai.google.dev/gemini-api/docs/structured-output)
and [OpenAI structured model outputs](https://developers.openai.com/api/docs/guides/structured-outputs)
describe schema-constrained output and local business validation. Installed Zod v4 derives both
local schema and JSON Schema; model-specific capabilities remain provider-owned.
[Blender Studio story process](https://studio.blender.org/blog/the-story-process-of-singularity/)
and [storyboarding](https://studio.blender.org/tools/artist-guide/pre-production/storyboard)
illustrate early story/edit timing and clear visual intent before production.

Tests cover long Unicode source, missing/reversed source/tail/beat, wrong speaker/fact/reference/
stale scope, explicit ambiguous speaker correction, impossibly short planned timing, provider
request serialization with fixture capability only, and real SQLite/animatic entry.
No actual provider requests or artist viewing were performed.


## Long-outline application session (F02)

The existing desktop story-review commands now use one revision-bound OutlineSession.
Only the next nonblank approved chunk can prepare an exact provider request; whitespace
is accounted locally. Earlier decoded identity records and the last scene are provisional
continuation context, not new human approvals. Same-ID conflicts and ambiguous duplicate
names are stopped for review, never silently merged. Each request requires its own immutable
provider request ID, actual capability, trusted approval and enforced credit-only proof
through the existing adapters and shared ledger. Confirming segmentation or a previous
chunk cannot authorize the next body; no fallback model, implicit retry, or account
lookup is introduced.

The shipped composition has **no** trusted model/credit authority, so the real panel
remains local-only and exposes no generation control. The worker rejects attempts to
invoke the dispatch command directly. Only trusted backend composition may supply
dependencies; tests instantiate that exact worker handler with a synthetic authority
and injected HTTP responses, never an environment flag, renderer credential/proof or
production fake account. The UI's actual candidate review and confirmation path is
exercised against SQLite with that internal injected transport. It is not a real provider
or production online-generation acceptance.

A session keeps validated chunk results and the assembled outline candidate in memory.
No partial result updates the project. The complete candidate exposes literal review
advice, proposed expansions (not persisted as story facts) and mandatory explicit
speaker choices for ambiguous attributions. Confirmation invokes the original
`setFilmOutline` command at the same expected project revision. Old media, adopted
takes, locks, voices, timeline and history are preserved. Changing revision invalidates
the session. Each preparation has a separate opaque backend lease; targeted cancel
revokes that lease permanently, even before a queued dispatch starts. Repeated preview
can create a fresh lease, but it cannot revive an older queued approval/dispatch: the
backend must freshly authorize the new lease and the exact provider request. Recreating
the identical approved scope in the same revision keeps the stable deterministic
attempt ID: an existing global ledger record
blocks dispatch again. Closing the session before confirmation discards its
unconfirmed in-memory candidate; no automatic replay or recovery of possibly billed
provider tasks is claimed. A future real accounting/recovery authority remains required
before production online dispatch.


## Rich director review application session (F02)

The existing director panel now uses DirectorSession and the same rich compiler/decoder,
not the former simplified three-field planning protocol. The actual prepared request
also includes each beat's minimum frame estimate from the existing timing contract.
Current image references are offered as immutable metadata only; the model must select
necessary versions, not every mother/variant. Only trusted injected backend authority
can prepare an executable request. The deployed Worker remains preview-only.
Prepared request ID is stable but cancel checks the exact local lease, and no lease
can create funding authority or bypass the application ledger.

The durable candidate's optional review records the offered catalog digest and exact
planned references per namespaced project shot, plus proposed expansions as distinct
guidance. The original add/adoptDirectorProposal commands retain their separation.
Old manual proposals and immutable reference records are preserved without migration.
Actual new adoption or a new read-only batch review checks selected current reference
versions; unchosen catalog entries becoming historical do not invalidate other
shots. Existing adopted plan preview can still display its immutable planned image
(first only, or honest placeholder). No automatic reference upload or provider
generation is implied. The tests use injected text responses, real managed PNG/PCM/
video and SQLite, and actual animatic rendering with a decoded color witness.
