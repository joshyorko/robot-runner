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
revision or the same bundle reuses its local copy. To track upstream changes,
add a local Git checkout you maintain. **Remove** takes a robot out of the
library and leaves its files in place.

Runner stores the library and imported projects under
`$XDG_DATA_HOME/robot-runner` (default `~/.local/share/robot-runner`).
Runner only scans folders you add. On upgrade, if the first saved local folder
matches a previous automatic location, Runner removes it from the library.
You can add it again with **+ Add robot**.

## Tasks and output

- Each task uses the selected project's own manifest, working directory and RCC
  environment. Developer tasks appear under **Developer**. Supply required
  environment variables before launching Runner.
- Use **Stop run** to stop the current task, parallel workers or packaging.
  The control stays visible when the console is collapsed. Runner stops the
  process group it launched. Detached external services can outlive a run.
- Run one job at a time. The console keeps up to 512 lines from the current or
  latest job in memory, including while the browser is disconnected. It displays
  complete lines after the process flushes them. Lines over 2 KiB are omitted.
- Only launch trusted projects. Tasks run in place with your permissions and
  inherited environment. Inspect output before sharing it. Masking catches
  common credential formats, but arbitrary task output can contain sensitive
  data. Stopping a process cannot undo external actions.

## Optional Fetch Repos support

Add a current [Fetch Repos Bot](https://github.com/joshyorko/fetch-repos-bot)
checkout. Its card shows one **Run pipeline** action. Enter a GitHub account,
choose the worker limit, and optionally select **Create JATT capsule after
archiving**. No environment variables are required for this choice.

With JATT selected, the robot's JATT task runs the archive pipeline once and
packs the reconciled result under the same run ID. Runner displays the capsule
path after packaging succeeds. Check the repository counts for any failures.
With the checkbox clear, Runner only runs the archive pipeline.

Follow the steps in **Overview**. **Workers** shows each worker's current or
last repository, recent results and totals. Select a worker to filter the
console, or switch from **Activity** to **Full log** for diagnostics. For individual tasks or guided recovery, use RCC in the Fetch
Repos checkout, including `rcc run -t AssistantOrg`.

## Develop

Run `rcc run --dev -t UnitTests`. The web client needs no build step.

Extracted from [Fetch Repos Bot at 84ddd0e](https://github.com/joshyorko/fetch-repos-bot/tree/84ddd0ee550c4197010b5d01fe2afc3dcb900e78/runner).
Licensed under Apache 2.0.
