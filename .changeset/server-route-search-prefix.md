---
"@solidjs/router": patch
---

Derive server component routes' call args, preload inputs, and flight collection from the matched prefix through each level, folding ancestor `search` schemas into child args. A parent's parsed `page` now reaches child components and `useSearchParams` reads agree with server route args, while a child's params or schema never re-key an ancestor.
