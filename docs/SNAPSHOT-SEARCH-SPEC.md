# Snapshot search

## Entry points

- **Snapshot find** in the Snapshots workspace opens the search form for the connected repository.
- Find stays in its tab, and completed search results are available when switching back from the snapshot browser.

## Search options

| Option | Behavior |
| --- | --- |
| One snapshot | Search the selected snapshot. |
| Selected snapshots | Search the snapshots chosen in the list. |
| All snapshots | Search all loaded snapshots in the connected repository, including rows hidden by the snapshot history filter. |
| File or folder name | Match the last component of each entry’s path. |
| Full path | Match the entire snapshot path, including its leading slash. |
| Use regular expression | Off by default. Plain text matches case-insensitive substrings and treats punctuation literally. Turning the switch on enables case-sensitive Rust regex matching, with inline flags such as `(?i)` available. |

## Results and recovery

- Plain-text search uses Restic Find to narrow matches and checks candidates against the requested match target. Regex and literal patterns that cannot be represented as a Find pattern scan the snapshot listing. The inline message shows which snapshot is being searched and provides a **Cancel** action. A progress bar tracks snapshots processed in a multi-snapshot search. A single-snapshot search shows a status message because Restic does not report its completion percentage. Matches already shown remain visible after cancellation.
- Matches appear while each snapshot is being searched and are grouped by snapshot, with up to 500 matches per snapshot. A path that appears in several snapshots is listed in each relevant group.
- Selecting a match opens the snapshot browser with that file or folder selected for restore.
- Invalid regular expressions are reported before Restic runs. Snapshot listing failures identify the affected snapshot and leave successful results available.

## Acceptance checks

- Find a file by part of its name and a folder by part of its name. Verify case-insensitive matching and literal punctuation.
- Search a full path and verify that its parent components can match.
- Enable regex and verify an anchored pattern and an invalid pattern.
- Search one, selected, and all snapshots. Apply a history filter and verify that it does not change the **All snapshots** scope.
- Cancel a multi-snapshot search, open a completed result, and verify that the correct snapshot and path are selected for restore.
