---
"@solidjs/router": patch
---

Fix scroll restoration for asynchronously rendered pages such as virtual
lists. Back/forward and reload restoration now re-asserts the saved offset on
animation frames while the document grows, bounded by a deadline, a frame cap
and bottom-dwell detection, and cancels as soon as the user scrolls. The
scroll events a restoration produces no longer overwrite the saved position
when the document is temporarily too short.
