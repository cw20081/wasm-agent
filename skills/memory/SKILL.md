---
name: memory
description: Remember, recall and forget long-term preferences with the built-in memory tools, and propose new memories for user review.
---

Use this skill whenever the user asks the agent to remember something, recall what it knows, or forget something. Memory is a Vault-encrypted blob, not a database the agent can browse freely.

1. To store a preference or reusable workflow, call `remember` with a short key and the content. Only store what the user explicitly stated, or a workflow grounded in a completed task. Never store credentials or sensitive personal details.
2. To recall, call `retrieve` with keywords from what the user is asking about. Retrieval is ranked lexical search over keys and content: case-insensitive, multi-term, and CJK-aware (character bigrams, so word order does not matter), returning the best matches first with scores. It is not semantic search — synonyms with no shared words will not match — so try the user's own words first, then related terms. An empty query lists everything. If nothing matches, say so; do not invent a memory. The same ranking backs `chatrecall` over past conversations.
3. To remove, call `forget` with the key. Confirm what was removed.
4. To suggest a memory the user should keep, call `propose_memory` with `key`, `content` and `kind` (`preference` or `workflow`). The proposal goes to the user for review after the turn; the user accepts, dismisses or undoes it in Memory settings. A proposal is not stored until the user accepts it.
5. Limits — state them when they matter:
   - Total memory is capped at 1 MiB. When the cap is hit, old memories must be forgotten before new ones can be stored.
   - Retrieval is ranked keyword matching, not semantic search; true paraphrases with no shared words will not match.
   - Memory is NOT automatically injected into every conversation. The agent recalls only when it calls `retrieve` (or when a skill tells it to), so a stored preference does not guarantee it will be applied without a lookup.
   - Memory is per workspace/Vault. It does not sync to other devices or workspaces by itself.
