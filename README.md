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

Choose **Load folder** to list a project or a folder of projects. To start with
a specific library, run `ROBOT_FOLDER=/path/to/robots rcc run -t Runner`.
Runner reads `robot.yaml` in the chosen folder and its immediate children.
It skips itself, hidden children and symlink entries. By default it looks for
a containing or sibling `robots` directory, then a sibling `fetch-repos-bot`
checkout, then projects under this directory.

## Tasks and output

- Each task uses the selected project's own manifest, working directory and RCC
  environment. Developer tasks appear under **Developer**. Supply required
  environment variables before launching Runner.
- Run one job at a time. The console keeps up to 512 lines from the current or
  latest job in memory, including while the browser is disconnected. It displays
  complete lines after the process flushes them. Lines over 2 KiB are omitted.
- Only launch trusted projects. Tasks run in place with your permissions and
  inherited environment. Inspect output before sharing it. Masking catches
  common credential formats, but arbitrary task output can contain sensitive
  data. Stopping a process cannot undo external actions.

## Optional Fetch Repos support

Load a current [Fetch Repos Bot](https://github.com/joshyorko/fetch-repos-bot)
checkout. **Run pipeline** invokes its own `scripts/run_pipeline.sh`. Runner
follows the stage and worker logs and reads the final report. Select a worker
to filter its messages, or switch from **Activity** to **Full log** for diagnostics.
The result stays in that checkout's run directory.

**Producer** uses the account field to plan without cloning. Subsequent
QueueStatus, Consumer, Reporter, Dashboard and InspectQueue tasks share that
checkout's latest run ID for this session. To target an existing queue with
Producer, set `FRB_RUN_ID` before launch. Use the robot's **AssistantOrg** for
guided recovery and JATT.

## Develop

Run `rcc run --dev -t UnitTests`. The web client needs no build step.

Extracted from [Fetch Repos Bot at 84ddd0e](https://github.com/joshyorko/fetch-repos-bot/tree/84ddd0ee550c4197010b5d01fe2afc3dcb900e78/runner).
Licensed under Apache 2.0.
