# Plugin runtime ownership in local delegated tasks

An installed plugin is one package and one approved revision, **not** one
mutable runtime. Every foreground-WASM delegated job has a host-created
child-session ID. Every nested job receives a fresh ID, even for identical
prompts, models, argument objects and role names.

* Installed plugin operations from the same job and revision reuse one hidden
  iframe (or, for binary Extism calls, the same variable snapshot). Operation
  calls in that instance serialize. Siblings and the parent have independent
  state; children never take over the visible panel. Appending a caller ID to
  tool arguments has no effect on host routing.
* Frames, RPC ports, pending calls and Extism variable snapshots are discarded
  on job completion/failure/cancellation, plugin disable/replacement/force-close
  or host teardown. Child storage begins with manifest defaults, not the
  existing mutable Vault state. It is ephemeral: reopening a task transcript
  does not restore a terminated VM. Capacity exhaustion returns busy rather
  than evicting a sibling or falling back to the foreground.
* Ordinary foreground conversations and the user's manual panel retain their
  original shared workspace and Vault behavior. They are **not** mutually
  isolated root sessions. Installed code, launch config, explicit workspace
  file access/grants and authorized external services remain shared resources;
  this is not a filesystem fork, separate credentials or CPU/RAM reservation.
* A sandbox-off, same-origin workspace plugin must be run in the foreground or
  have its sandbox enabled; it cannot be presented as an isolated child.
  Child replicas do not register themselves as the global network proxy.
* Delegated children still cannot invoke host management/file-transfer tools,
  connectors or the built-in editor. Existing foreground file exchange continues
  to operate on the foreground runtime. Hosts without scoped dispatch (e.g.
  the background custodian) reject child plugin operations instead of executing
  them against a shared workspace. This is separate from per-model inference.
