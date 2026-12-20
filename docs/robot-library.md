# Find and run a robot

The Robots page answers “What can I run here?” The run views answer “What happened?”

## What makes the library hard to scan?

- **Alignment** matters when your eyes have to zigzag to compare names or find Run.
- **Information density** matters when a long task list pushes the next robot off the screen.
- **Action hierarchy** matters when Remove competes with Run for attention.

Alignment comes first. A one-task bundle and a multi-step archive pipeline need the same space in the list. Each can have as much room as it needs once you open it.

## Design vocabulary

| Pattern | What it means here | What to ask for |
| --- | --- | --- |
| [Data table](https://carbondesignsystem.com/components/data-table/usage/) | Common columns let you compare projects with different capabilities. | Align robot names, sources, and launch actions. |
| [Expandable table](https://carbondesignsystem.com/components/data-table/usage/) | A row can reveal its own controls without leaving the list. | Open settings under the robot and keep other rows compact. |
| [Disclosure](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/) | A button shows or hides a section and reports its state. | Let Enter and Space toggle a robot without launching it. |
| [Table toolbar](https://carbondesignsystem.com/components/data-table/usage/) | Controls that affect the whole list belong together. | Put search, refresh, and import above the rows. |
| [Quick Pick](https://code.visualstudio.com/api/ux-guidelines/quick-picks) | A typed query narrows the available choices. | Find a task even when its robot is closed. |
| [Details](https://design-system.service.gov.uk/components/details/) | Secondary information stays accessible behind a descriptive label. | Keep developer tasks and revision selection out of the default path. |
| [Empty state](https://carbondesignsystem.com/patterns/empty-states-pattern/) | An empty view explains how to proceed. | Offer import in a new library and Clear search for zero matches. |
| [Modal dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) | A confirmation keeps focus on one decision. | Identify the local project before execution and let Escape cancel. |

## What transfers from other tools?

A code editor's Quick Pick helps someone who knows a task name. A persistent list also helps someone who has never seen the project. Keep search available without making it the only way in.

Government forms use Details for optional guidance. That works for the Git revision. Keep the required account field and the effects of running code visible before confirmation.

Two projects can have identical names. Keep the source visible and the full path available before execution. Returning from a worker log should restore the operator's place, including the selected worker filter.

## Implementation brief

Build Robots as a searchable list with expandable rows. Give a single-task robot a direct Run action. Show task choices or pipeline inputs only when needed. Keep the pipeline diagram available on request. Preserve the selected robot and its inputs while the user inspects a run. Never launch a task when someone opens a row.
