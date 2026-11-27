# Snapshot search

## Entry points

- **Search files** beside **Filter snapshots** opens the search dialog for the connected repository.
- **Search files** in the snapshot browser opens the same dialog with the current snapshot selected.
- The search dialog shares the snapshot browser’s layout and supports dismissal with **Close** or Escape. Cancel an active search before closing it.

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

- Search reads snapshot metadata using Restic. The inline message shows which snapshot is being searched and provides a **Cancel** action. A progress bar tracks snapshots processed in a multi-snapshot search. A single-snapshot search shows a status message because Restic does not report its completion percentage. Completed results remain visible after cancellation.
- Results are grouped by snapshot, with up to 500 matches per snapshot. A path that appears in several snapshots is listed in each relevant group.
- Selecting a match opens the snapshot browser with that file or folder selected for restore.
- Invalid regular expressions are reported before Restic runs. Snapshot listing failures identify the affected snapshot and leave successful results available.

## Acceptance checks

- Find a file by part of its name and a folder by part of its name. Verify case-insensitive matching and literal punctuation.
- Search a full path and verify that its parent components can match.
- Enable regex and verify an anchored pattern and an invalid pattern.
- Search one, selected, and all snapshots. Apply a history filter and verify that it does not change the **All snapshots** scope.
- Cancel a multi-snapshot search, open a completed result, and verify that the correct snapshot and path are selected for restore.
