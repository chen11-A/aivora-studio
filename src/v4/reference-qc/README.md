# Reference-asset technical verification (F03)

inspectReferenceAsset verifies one explicit candidate identity, role/variant, registered asset
ID, expected SHA-256 and byte length. Only actual local single static PNG/JPEG are accepted.
The decoder measures original encoded dimensions (no autorotation, no resizing) and exact
decoded alpha pixel buckets. Source digest is checked before and after decoding; changed or
undecodable bytes cannot receive a valid report.

PNG direct alpha and palette/colour-key tRNS are distinct encodings. RGBA is decoded at source alpha
precision: 8-bit or 16-bit. In a real counterexample FFmpeg 8→16-bit conversion mapped full
8-bit opacity 255 to 65280, while 16→8-bit conversion risks quantizing near-transparent alpha.
The implementation avoids both conversions and tests boundary pixels, not only image metadata.
Pixels already drawn as a transparent-looking checkerboard remain opaque. Completely transparent
images have no visible reference content. An opaque photo remains valid unless the caller explicitly
requires transparency; a reference role does not by itself imply a transparency requirement.
Bound decoded pixel count; process output is streamed rather than held as a full RGBA buffer.

inspectSelectedReferences reads only current explicitly adopted candidate IDs, not historical
selections, and keeps stable Film entity/variant/role linkage. Its diagnostic output never changes
the project or auto-adopts a replacement. Missing/changed source is invalid; stale selection must
be recreated/explicitly reviewed. createReferenceContactSheet verifies inspection digests and exact
source bytes, renders a local PNG on a neutral background and returns exact tile candidate/identity
metadata and output digest. It will not overwrite an existing sheet. Contact-sheet rendering is
visual evidence only, not a transparency test (inspection counts refer to original decoded pixels).
No model, identity similarity, same-face, clothing consistency or creative quality verdict.
No network, credentials or provider dispatch.

Sources: [W3C PNG Third Edition](https://www.w3.org/TR/png-3/) defines alpha and tRNS semantics;
[FFmpeg formats](https://ffmpeg.org/ffmpeg-formats.html) and
[filters](https://ffmpeg.org/ffmpeg-filters.html) support the local rawvideo decoder/scale/overlay/
xstack visual evidence. Existing FFmpeg dependency reused, no new runtime package.

Tests use actual encoded/decoded RGBA8, RGBA16, palette tRNS, checkerboard/JPEG, corrupted bytes,
same-filename/different-hash CAS variant images and a generated PNG contact sheet, with real
SQLite snapshot unchanged before/after inspection. Actual identity/creative viewing remains
unverified.
