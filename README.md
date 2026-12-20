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

## Appearance and navigation

Use the sun or moon in the header for a quick switch. Press **J** and
choose **System**, **Light** or **Dark** to set the saved preference.

The task launcher groups available choices. Select a level with the pointer
or arrow keys, or use the task selector. **Review task** opens the same
confirmation as the library row. Recent runs, stage durations, worker
counts and file sizes link to their own evidence. Collapse the chart to
leave the list in focus. In the console, select a mark or **Next error**
to pause scrolling at a specific line.

RCC runs `scripts/install_three.py` during post-install to provision the
pinned Three.js modules and license in Holotree. RCC keys the build on the
hook command, so change the hook when updating the installer or asset pin.
The initial environment build needs access to the npm registry. Runner
uses local assets afterward. Browsers without worker WebGL use the same
controls with a flat chart. Motion follows the system reduced-motion
preference. See [motion and interaction design](docs/motion-design.md).

## Add a robot

Your library starts empty. Select **+ Add robot**. Adding inspects the manifest and local files without executing the project. Choose **Run** separately to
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

Open **Logs** for a single scrolling timeline of task progress, method
calls, console messages and errors. Switch to **Robocorp steps** to
focus on structured events or
**Raw console** for diagnostic output. Scroll up to pause. **Save visible**
downloads the displayed lines. A finished task opens **Reports** when a new
Robocorp log is available. A self-contained `log.html` runs in a sandboxed
frame with scripts enabled and network resources blocked. Use **Expand**
for more space. Standalone `.robolog` files have a decoded event view.
Previews are limited to 32 MiB per file and 5,000 decoded events. The
original files remain available in **Artifacts**.

**Artifacts** opens on **Results** with new or changed task files and reports
from the project's `artifactsDir` (default `output/`) and any recognized run
folder. **Diagnostics** keeps RCC's console captures, journal, environment
freeze, pipeline console logs and raw Robocorp parts with a matching HTML
report. A standalone Robocorp log stays in Results. The grouping uses known
paths and names. Unrecognized files stay in Results.

Search by path or filter by source. **Preview** opens up to 64 KiB of text
inline. **Results ZIP** downloads every result and **All files ZIP** includes
diagnostics too. Both ZIPs ignore search and source filters. **Copy path** points at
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

## Live Robocorp events

Before launch Runner offers the child an ephemeral listener on IPv4 loopback.
It preserves an existing `ROBOCORP_TASKS_LOG_LISTENER_PORT` and leaves the
parent environment alone. Tasks that support the upstream stream show
**Robocorp steps** during execution. Console output and saved reports still
work if a task never connects.

Runner retains 512 event groups. Repeated method calls are counted.
Each connection has its own decoder. Runner bounds its memory by refreshing
the decoder with retained definitions while keeping the socket open.
Repeated delivery errors are counted separately from task errors.
Runner shows lifecycle, method names, severity and progress, omitting raw
messages, arguments, local variables, payloads and console echoes. Explicit
worker tags and identifiers on the same event can identify a worker or
attempt. Other events stay at run scope. Item, queue, owner, launch and
attempt references use per-run aliases. No queue connection is made.
An identifier is a label supplied by the task, not proof of identity.
The upstream socket has no authentication. Use Runner on a trusted machine.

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

## Task and workflow discovery

Runner uses the project's existing `robot.yaml`. Every task and developer
task can run independently through RCC. A packaging task such as **JATT**
works the same way as any other task. Select it to run that task once.
Runner never starts another task to prepare or finish it.

The library looks for Robocorp and Robot Framework entry points, work-item
imports, dependencies, and local work-item environment files. **Possible
tasks** lists calls found in a launcher. It cannot determine which branches
will run. Matching input and output settings suggest potential handoffs.
Neither task names nor their order in the manifest establish a workflow.
Dynamic imports, custom adapters and indirect scripts may yield no hints.
No new project file, SDK or instrumentation is required.

- Choose a task to review optional inputs. Leaving a field blank preserves
  the inherited environment. To reuse a run, explicitly supply the project's
  run identifier if it supports one. Selecting a work-item environment passes
  that existing file to RCC with `-e`. Review the file and its target before
  starting. It may connect to a live service.
- **Run workflow** appears for recognized local Bash launchers that call
  several declared tasks. It requires a separate confirmation and runs that
  script once. The project owns scheduling, parallelism and recovery.
- **Overview** shows the selected task's name, live status and elapsed time.
  When a workflow reports stages, the diagram expands to show them.
  Select a task or stage to inspect its logs. **Workers** opens
  with live cards. Choose **Compare durations** or **Compare workers**
  for the optional charts. Compare workers by processed items, linked result
  files or their size. Select a worker to open its logs or files. When a
  report provides final item outcomes, those take precedence over console
  counters. Retries are separate attempts. Shared outputs stay at run level.
  Both views use observed stage markers, worker messages
  and available reports. Progress and queue counts appear only when emitted.
  Missing telemetry stays unavailable. Runner does not open a queue database,
  fetch work items, or ask an adapter to perform recovery.
- For recognized run folders, **Artifacts** includes new reports, logs and
  deliverables from `logs/`, `artifacts/` and `final/`. **Stop run** stops
  the process group without launching a follow-up task.

## Develop

Run `rcc run --dev -t UnitTests`. The web client needs no build step.
Set `RUNNER_LIVE_RCC=1` to include the real concurrent Tasks fixture.
It uses synthetic SDK claim objects without opening a queue.

Extracted from [Fetch Repos Bot at 84ddd0e](https://github.com/joshyorko/fetch-repos-bot/tree/84ddd0ee550c4197010b5d01fe2afc3dcb900e78/runner).
Licensed under Apache 2.0.
