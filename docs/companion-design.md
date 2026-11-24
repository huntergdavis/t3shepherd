# Companion interface design brief

Use this brief with steps 3–5 of the [implementation and cutover plan](../IMPLEMENTATION_AND_CUTOVER.md#build-order-and-acceptance). The first release serves an owner who often opens the desk for one of three reasons: answer a decision, direct an agent, or find out what is holding up a project. Each flow starts in the companion and opens the full T3 workspace on demand.

## Screens and primary actions

| Destination | What the owner sees first | Primary action and destination |
|---|---|---|
| Inbox | Directed messages and agent events with project, sender, subject, time and attention state. A message preview and reply action are available in the list. | Compose to a named role, reply to the originating thread, or open its conversation in Workspace. A pending owner decision opens its Questions card. |
| Questions (audit) | Retired as an active owner surface (owner decision 2026-11-23): no top-navigation tab and no badge. The route is kept for audit and is opened from the small **Questions audit** link beside Memory in the Projects view, which opens a standalone read-only cross-project list (project, time, question and recorded answer) in one click, also in the strip layout. It reads every thread T3 lists (bound and pending ones first, then the 300 most recently active others, archived included) and says what it did not read; owner-decision issues and threads T3 no longer lists are not covered. | Browse or answer pending questions as before. Opening from a project still selects it; **All questions** switches scope and a project link returns to Projects. |
| Projects | One entry per project with coordinator, current work, blockers, review status and a Questions link with the pending count. | Select the count to answer that project's questions immediately. Select the project name to inspect the team, issues, reviews, available usage, knowledge and terminal links. Repeat the Questions link in project detail. |
| Workspace | The selected T3 environment and thread, including its available terminal. | Continue the conversation or use the terminal. Browser Back returns to the originating companion view and scope. |

Keep host metrics together and labeled as host-wide. Link Play from the shell and project knowledge from project detail. The Memory browser follows the fleet cutover. On a narrow screen, stack the same project fields and keep the Questions link in the project summary.

## Project-to-answer walkthrough

These wireframes use illustrative data. The bracketed items are controls.

```text
Projects    Workspace    Play        (Questions audit: a link beside Memory in Projects; no tab, no badge)

Projects
Project            Coordinator       Current work        Owner decisions
Pool of Radiance   Poolrad coord.    Issue 42 · blocked  [2 questions]
Desktop tools      Desktop coord.    PR 18 · in review   [1 question]
```

Selecting **2 questions** opens a bookmarkable project-scoped Questions view. Both entry points use the same queue and the same answer operation. A VP question without a project belongs in the global queue.

```text
[Projects] / Pool of Radiance / Questions      [All questions (3)]

2 pending · Pool of Radiance
Poolrad coordinator                                     [Issue 42]
Which save format should the writer target for this release?
The writer needs a target before finishing the import change.

( ) Original DOS saves
( ) New export format

[Submit answer]
```

Render the choices and selection rules supplied by the request. Show a text field for an open question or where a custom answer is allowed. Keep the current card and entered answer visible while submitting. On acceptance, show the next question in scope and update both counts. In this example Projects now shows **1 question** for Pool of Radiance and global navigation shows **Questions (2)**. Answering the final project question shows “You're caught up for Pool of Radiance” with links to Projects and All questions. The owner controls when to leave that scope.

While data is loading, show a loading state. If the source is unavailable, show that status with a refresh action. Reserve a zero count for a successful read. If submitting an answer fails, keep the draft and show the returned problem on the card. If the source reports that the request has already closed or changed, refresh the card before accepting another answer.

## Implementation boundaries

| Interaction | Minimum data and behavior |
|---|---|
| Project counts and queues | Use the same set of pending, owner-addressed requests for the global list, scoped lists and counts. Key a decision by its source and request ID. Carry project identity, asking role, prompt, input rules, status and originating issue/thread reference. An Inbox event for that request links to the same decision. |
| Submitting a decision | The server adapter takes the request identity and the selected or typed answer from the owner. For T3, submit to the waiting input request. For an issue-backed request, persist the decision against the issue, clear the owner blocker and route the result to its coordinator. Report completion when the required actions succeed. |
| Sending mail | Resolve the selected project and role to the current T3 environment/thread. Keep the originating thread identity on replies and workspace links. An unbound role shows as unavailable in the recipient picker. |
| Projects and Workspace | Join roster and thread activity to GitHub work by stable project, issue and PR identifiers. Label absent cost attribution as unavailable. Fetch the T3 workspace when opened so its assets stay out of the cold Inbox path. |

During the integration pilot, record the T3 operation and provider used for listing owner inputs, submitting an answer, sending to a role and opening its thread. The exact upstream operations for cross-project access still require verification.

## Review scenario

1. Set up two pending Pool of Radiance decisions and one Desktop tools decision, as shown above. Compare the counts in navigation, Projects and project detail.
2. Open Pool of Radiance from its count. Submit one choice and one free-text answer across the two requests. Check each answer at its source and confirm the waiting coordinator can continue.
3. After the second answer, verify the project queue is empty and Desktop tools still has one pending decision. Open **All questions** and answer it. Refresh Projects and confirm both projects show zero pending.
4. From Inbox, address the VP, read the reply and open the same thread in Workspace. Return to Inbox. During the pilot record the cold load time to a usable message list on the owner's laptop over Tailscale against the one-second target.
