# Robot Runner

Browse local RCC robots and launch their tasks from a small browser UI. Watch
stdout and stderr, pause scrolling, filter by source or text, and save the
visible lines. The app runs on loopback and uses plain HTML, CSS and JavaScript.

## Start on Linux

Install [RCC](https://github.com/joshyorko/rcc) v18.20.1 or newer and put it on
your PATH. RCC provisions the pinned Python environment on first use.

```sh
git clone https://github.com/joshyorko/robot-runner.git
cd robot-runner
rcc run -t Runner
```

Open the private file link printed in the terminal if the browser doesn't open
automatically. Keep that terminal open. Closing a tab leaves the run active.
Press Ctrl+C in the terminal to shut down Runner and stop the active run.

## Add a robot

Your library starts empty. Select **+ Add robot**. Adding reads task names. Choose **Run** separately to
execute a task.

- **Local folder** accepts a path such as `~/robots` or `~/robots/invoices`.
  Runner finds `robot.yaml` in that folder and its immediate children, skipping
  itself, hidden children and symlink entries. Local robots run in place.
- **GitHub** accepts `owner/repository` or its HTTPS URL. Leave the revision
  blank for the default branch, or enter a branch, tag or full commit SHA.
  Runner uses `rcc pull` and falls back to a shallow Git checkout if RCC fails.
  For private repositories, configure Git credentials on this machine.
  Keep credentials out of the URL.
- **RCC bundle** accepts a file made by `rcc robot bundle`. Choose a file up to
  1 GiB or enter its local path for any size. Runner uses `rcc robot unpack`
  to extract the project. Tasks use the usual RCC environment resolution from
  the manifest. This workflow does not import the embedded Holotree environment.

**Refresh** rescans saved folders on disk. Adding the same repository and
revision or bundle in the same download folder reuses its local copy.
To track upstream changes, add a local Git checkout you maintain. **Remove** takes a robot out of the
library and leaves its files in place.

GitHub and bundle imports default to `~/robots`. Set **Download folder** to
an absolute path or a path beginning with `~/`. Runner remembers the folder
after a successful import. It leaves existing downloads where they are.
Keep working copies outside RCC's cache in `ROBOCORP_HOME`.

Runner saves the library index in `$XDG_DATA_HOME/robot-runner/library.json`.
The default is `~/.local/share/robot-runner/library.json`.
Runner only scans folders you add. On upgrade, if the first saved local folder
matches a previous automatic location, Runner removes it from the library.
You can add it again with **+ Add robot**.

## Tasks and output

Search by robot or task. Select the robot name to see its folder and options.
For a single task, use **Run** on the row. For a robot with several tasks,
select **Choose task**. Review the project path before confirming the run.
The first run can take a few minutes while RCC prepares the environment.

Click **Runner** at the top or press **J** to jump between Robots, Activity
and the current run. Type to filter, move with the arrow keys, press Enter to
open a page or Escape to close the menu. **Stop run** always targets the live
job, even when you are reading an earlier run.

Scroll up in **Console** to pause automatic scrolling. **Save visible**
downloads the displayed lines. A finished task opens **Reports** when a new
Robocorp log is available. A self-contained `log.html` runs in a sandboxed
frame with scripts enabled and network resources blocked. Use **Expand**
for more space. Standalone `.robolog` files have a decoded event view.
Previews are limited to 32 MiB per file and 5,000 decoded events. The
original files remain available in **Artifacts**.

**Artifacts** lists new and changed files in the project's `artifactsDir`
(default `output/`), including subfolders. Filter by path, download one file
or choose **Download ZIP** for the entire snapshot. **Copy path** points at
the original location on disk, which later runs may reuse. The snapshots
and downloads contain original, unmasked data. Review them before sharing.

- Each task uses the selected project's own manifest, working directory and RCC
  environment. Developer tasks appear under **Developer**. Supply required
  environment variables before launching Runner.
- Use **Stop run** to stop the current task, parallel workers or packaging.
  Runner stops the process group it launched. Detached external services can outlive a run.
- Run one job at a time. The console keeps up to 512 lines from the current or
  latest job in memory, including while the browser is disconnected. It displays
  complete lines after the process flushes them. Lines over 2 KiB are omitted.
- Only launch trusted projects. Tasks run in place with your permissions and
  inherited environment. Inspect output before sharing it. Masking catches
  common credential formats, but arbitrary task output can contain sensitive
  data. Stopping a process cannot undo external actions.

## Review recent runs

Open **Activity** to search by robot or task and filter by status. Select a
run to reopen its reports, console, artifacts and any pipeline details.
Back returns to the previous view. Reloading preserves the selected run.

Runner retains 20 runs with up to 512 console lines each. Private temporary
files preserve captured output across runs until eviction or shutdown. Closing
the browser leaves the history available. Runner skips links, special files,
unsafe filenames and private queue data. Output must be inside the project.
Scans stop at 50,000 entries per root. Copies leave 256 MiB free in temporary
storage. Check the warning on a run for skipped files or incomplete scans.

## Optional Fetch Repos support

Add a current [Fetch Repos Bot](https://github.com/joshyorko/fetch-repos-bot)
checkout. Select **Archive repositories** and enter a GitHub account.
Set the worker limit and optionally select **Also pack a JATT capsule**.
Select **View pipeline** to preview the steps, or **Run pipeline** to start.

With JATT selected, the robot's JATT task runs the archive pipeline once and
packs the reconciled result under the same run ID. Runner displays the capsule
path after packaging succeeds. Check the repository counts for any failures.
With the checkbox clear, Runner only runs the archive pipeline.

**Overview** shows elapsed time from the stage changes Runner observes.
Select a stage for its reports or console. Choose a launch
from the report selector. **Consumer** groups worker logs. **JATT** uses
the pipeline log. Use the back arrow to return to the diagram.

**Workers** shows live cards with the current or last repository, totals and
recent results. Use **Failures only** to isolate workers with errors. Select
a worker to inspect its reports and console. Switch from **Highlights**
to **Full log** to include setup and diagnostic output.

After a run, **Overview** shows the run folder and any combined ZIP and capsule
that Runner found. **Artifacts** also includes the run's `final/`, `artifacts/`,
`logs/`, pipeline and stage logs, manifest and dashboard when available. The queue
database and work item attachments stay private. A partial ZIP can contain only the successful repositories.
Check the counts before using it. For individual tasks or guided recovery,
run `rcc run -t AssistantOrg` in the Fetch Repos checkout.

## Develop

Run `rcc run --dev -t UnitTests`. The web client needs no build step.

Extracted from [Fetch Repos Bot at 84ddd0e](https://github.com/joshyorko/fetch-repos-bot/tree/84ddd0ee550c4197010b5d01fe2afc3dcb900e78/runner).
Licensed under Apache 2.0.
