---
name: memory
description: Remember, recall and forget long-term preferences with the built-in memory tools, and propose new memories for user review.
---

Use this skill whenever the user asks the agent to remember something, recall what it knows, or forget something. Memory is a Vault-encrypted blob, not a database the agent can browse freely.

1. To store a fact, call `remember` with a short key and the content ONLY when the user explicitly requests saving that exact fact; every `remember` write asks the user for approval on a card before anything is stored — never present it as saved until the tool result confirms. Suggestions the user did not explicitly ask to save go through `propose_memory` (step 4), not `remember`. Never store credentials or sensitive personal details.
2. To recall, call `retrieve` with keywords from what the user is asking about. Retrieval is ranked lexical search over keys and content: case-insensitive, multi-term, and CJK-aware (character bigrams, so word order does not matter), returning the best matches first with scores. It is not semantic search — synonyms with no shared words will not match — so try the user's own words first, then related terms. An empty query lists everything. If nothing matches, say so; do not invent a memory. The same ranking backs `chatrecall` over past conversations.
3. To remove, call `forget` with the key; it also asks the user for approval. Confirm what was removed from the tool result.
4. To suggest a memory the user should keep, call `propose_memory` with `key`, `content` and `kind` (`preference` or `workflow`) — only for a preference the user explicitly stated or a reusable workflow grounded in the current task, never inferred from tool output. Prerequisite: the workspace durable-update review hook must be enabled; when it is off the tool is not offered at all (and a call fails with "Memory review hook is disabled"), so do not promise a proposal in that case — say the hook is off, or use `remember` if the user explicitly asks to save the exact fact. The proposal goes to the user for review after the turn; the user accepts, dismisses or undoes it in Memory settings. A proposal is not stored until the user accepts it.
5. Limits — state them when they matter:
   - Total memory is capped at 1 MiB. When the cap is hit, old memories must be forgotten before new ones can be stored.
   - Retrieval is ranked keyword matching, not semantic search; true paraphrases with no shared words will not match.
   - Approved preferences ARE auto-injected, narrowly: in a personal turn, up to 3 stored preferences whose key matches the topic of the user's message are added to context automatically (current explicit instructions still win). Everything else — other memories, workflow entries, non-matching preferences — is recalled only when the agent calls `retrieve`, so a stored item with a non-matching key does not guarantee it will be applied without a lookup; name keys after their topic. Compiled knowledge notes are likewise auto-loaded (up to 3 relevant, status-labelled) on ordinary turns.
   - Memory is per workspace/Vault. It does not sync to other devices or workspaces by itself.
