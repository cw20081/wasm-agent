---
name: meeting-notes
description: Turn a meeting transcript or rough notes into minutes with decisions and action items, then file follow-ups as goals and reminders.
---

Use this skill whenever the user provides a transcript or notes from a meeting and wants minutes, a summary, or follow-ups tracked. The agent cannot join or record a meeting and has no speech-to-text service: the input is text the user pastes or a transcript file in the workspace (voice input in the composer can dictate short notes where the browser supports it).

1. Read the input: pasted text directly, or `read_file` for a transcript file. If speakers or timestamps are marked, keep them; if the transcript is machine-generated, flag likely mis-hearings of names and numbers instead of silently fixing them.
2. Produce structured minutes: title and date, attendees (only those named), agenda topics, decisions (what was decided, by whom), discussion summary per topic, and open questions. Separate what was decided from what was merely discussed.
3. Extract action items as a table: task, owner, due date. Only include items actually committed to in the text; mark owner or date as unspecified when the transcript does not say, and ask the user to fill gaps rather than inventing them.
4. Save the minutes with `write_file` (for example `meetings/2026-12-11-sync.md`) and read it back. Offer `export_document` docx or html when the user wants a shareable document.
5. Wire the follow-ups only with the user's agreement: add tracked items to goals.json following the goals-tracker skill, and create due-date reminders with `manage_schedule` notify_only following the reminders skill. Never create reminders for other people or send the minutes anywhere without explicit confirmation.
6. Limitations: no audio transcription, no calendar invites from this skill (the mail-calendar skill prepares those in the web UI), and summary quality is bounded by transcript quality.
