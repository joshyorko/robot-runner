"""Read existing RCC manifests, task entry points and launchers without running them."""

import ast
import json
import os
import re
import shlex
from pathlib import Path

from runner.reports import open_file

LIMIT = 512 * 1024
WORK_MODULES = ("robocorp.workitems", "actions.workitems", "actions.work_items", "RPA.Robocorp.WorkItems")
WORK_KEYS = {"RC_WORKITEM_ADAPTER", "RC_WORKITEM_QUEUE_NAME", "RC_WORKITEM_OUTPUT_QUEUE_NAME",
             "RC_WORKITEM_INPUT_PATH", "RC_WORKITEM_OUTPUT_PATH", "RC_WORKITEM_DB_PATH"}
READS = {"inputs", "get_input_work_item", "for_each_input_work_item", "get_work_item_variable"}
WRITES = {"outputs", "create_output_work_item", "save_work_item"}


def read(root, relative):
    if not isinstance(relative, str) or Path(relative).is_absolute() or ".." in Path(relative).parts:
        return ""
    try:
        with open_file(root / relative) as stream:
            raw = stream.read(LIMIT + 1)
            return raw.decode() if len(raw) <= LIMIT else ""
    except (OSError, ValueError):
        return ""


def candidates(root, folder, pattern):
    directory = root / folder
    if directory.is_symlink() or not directory.is_dir():
        return []
    try:
        with os.scandir(directory) as entries:
            paths = []
            for entry in entries:
                if re.fullmatch(pattern, entry.name) and entry.is_file(follow_symlinks=False):
                    paths.append(str(Path(folder) / entry.name))
                    if len(paths) == 64:
                        break
            return sorted(paths)
    except OSError:
        return []


def words(command):
    try:
        return shlex.split(command, comments=True)
    except ValueError:
        return []


def option(args, flags):
    for i, arg in enumerate(args):
        key, sep, value = arg.partition("=")
        if key in flags:
            return value if sep else (args[i+1] if i+1 < len(args) else "")
    return ""


def entry(config):
    if not isinstance(config, dict):
        return [], "Command"
    if config.get("robotTaskName"):
        return [], "Robot Framework"
    args = config.get("command") or []
    if isinstance(config.get("shell"), str):
        args = words(config["shell"])
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        return [], "Command"
    if "robocorp.tasks" in args:
        return args, "Robocorp task"
    if "robot" in args or any(a.endswith(".robot") for a in args):
        return args, "Robot Framework"
    return args, "Command"


def python_usage(source, task):
    """Follow local helper calls only from the selected function in a shared task file."""
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError, RecursionError):
        return set()
    aliases = {}
    functions = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            functions[node.name] = node
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for name in node.names:
                if isinstance(node, ast.Import):
                    aliases[name.asname or name.name.split(".")[0]] = name.name if name.asname else name.name.split(".")[0]
                else:
                    aliases[name.asname or name.name] = f"{node.module}.{name.name}"
    if not any(module.startswith(("actions", "robocorp", "RPA")) for module in aliases.values()):
        return set()
    usage = set()
    if task and task not in functions:
        return set()
    pending = [functions[task]] if task else [tree]
    seen = set()
    while pending:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        for node in ast.walk(current):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in functions:
                pending.append(functions[node.func.id])
            if not isinstance(node, (ast.Name, ast.Attribute)):
                continue
            parts = []
            while isinstance(node, ast.Attribute):
                parts.append(node.attr)
                node = node.value
            if not isinstance(node, ast.Name) or node.id not in aliases:
                continue
            path = ".".join([aliases[node.id], *reversed(parts)])
            for module in WORK_MODULES:
                if path == module or path.startswith(module + "."):
                    usage.add("Work items")
                    names = set(path.split("."))
                    if names & READS:
                        usage.add("Reads")
                    if names & WRITES:
                        usage.add("Writes")
    return usage


def usage(source, kind, task):
    if kind == "Robot Framework":
        if not re.search(r"(?im)^\s*Library\s+RPA\.Robocorp\.WorkItems\b", source):
            return set()
        found = {"Work items"}
        if re.search(r"(?i)\b(?:get|for each) (?:input )?work item", source):
            found.add("Reads")
        if re.search(r"(?i)\b(?:create output|save) work item", source):
            found.add("Writes")
        return found
    return python_usage(source, task)


def launch_steps(script, tasks):
    """Recognize literal RCC calls, including simple shell wrappers around rcc run."""
    wrappers = {}
    for match in re.finditer(r"(?ms)^([\w-]+)\s*\(\s*\)\s*\{(.*?)^\s*\}", script):
        body = match[2]
        slot = re.search(r'(?:-t|--task)[ =]+["\']?\$\{?(\d+)', body)
        if slot and re.search(r'(?i)\brcc\b[}"\']*\s+run\b', body):
            wrappers[match[1]] = int(slot[1])
    steps = []
    for line in script.splitlines():
        args = words(line)
        if not args or args[0] in {"echo", "printf", "export", "alias"}:
            continue
        for i, arg in enumerate(args):
            tail = args[i:]
            task = ""
            if arg.lower() in ("rcc", "$rcc", "${rcc}") and tail[1:2] == ["run"] and "--dev" not in tail:
                task = option(tail, {"-t", "--task"})
            elif arg in wrappers and len(tail) > wrappers[arg]:
                task = tail[wrappers[arg]]
            if task and task in tasks:
                parallel = "&" in tail or any("WORKER_ID=" in a for a in args)
                if task not in [s["task"] for s in steps]:
                    steps.append(dict(task=task, parallel=parallel))
                break
    return steps


def scope(script):
    """Use a run directory only when the launcher actually binds both variables."""
    match = re.search(r'(?m)^\s*(?:export )?\w*RUN_DIR=["\']?\$\{?(\w*STATE_DIR)\}?/runs/\$\{?(\w*RUN_ID)\}?["\']?\s*$', script)
    if not match:
        return None
    state, run = match.groups()
    default = re.search(r'\$\{' + state + r':-\$\{?\w+\}?/([.\w/-]+)\}', script)
    if not default or ".." in Path(default[1]).parts or Path(default[1]).is_absolute():
        return None
    return dict(state=state, run=run, folder=default[1])


def fields(script):
    # Only offer non-sensitive data inputs. Never expose inherited/default values.
    names = set(re.findall(r'(?:\$\{?|(?:getenv|environ\.get)\(\s*["\'])([A-Z][A-Z0-9_]+)', script))
    names.update(re.findall(r'(?m)^#.*?\b([A-Z][A-Z0-9_]+)(?==|\s+/)', script))
    names.difference_update(re.findall(r"(?m)^\s*([A-Z][A-Z0-9_]+)=", script))
    result = []
    for name in sorted(names):
        if re.search(r"TOKEN|KEY|PASS|SECRET|CREDENTIAL|AUTH|COOKIE", name):
            continue
        if re.fullmatch(r"(?:[A-Z0-9]+_)*(?:ORG|INPUT_FILE|INPUT_PATH|PROJECT|REGION|MAX_WORKERS|WORKER_COUNT|BATCH_SIZE)", name):
            if name.startswith(("RC_", "RCC_", "ROBOT_", "AWS_", "GITHUB_")):
                continue
            if name not in result:
                result.append(name)
    return result


def handoffs(environments):
    """Match only explicit local file paths or queue names. Keep values off the wire."""
    links = []
    for key, target in (("RC_WORKITEM_OUTPUT_PATH", "RC_WORKITEM_INPUT_PATH"),
                        ("RC_WORKITEM_OUTPUT_QUEUE_NAME", "RC_WORKITEM_QUEUE_NAME")):
        for name, env in environments.items():
            output = env.get(key)
            if not isinstance(output, str) or not output.strip() or "$" in output:
                continue
            for other, dest in environments.items():
                if name == other or dest.get(target) != output:
                    continue
                if any(env.get(k) != dest.get(k) for k in ("RC_WORKITEM_ADAPTER", "RC_WORKITEM_DB_PATH")):
                    continue
                links.append([name, other])
    return links


def discover(root, manifest, raw):
    cache = {}

    def source(path):
        if path not in cache and len(cache) < 100:
            cache[path] = read(root, path)
        return cache.get(path, "")

    envs = {}
    for path in candidates(root, "devdata", r"env[\w.-]*\.json"):
        try:
            env = json.loads(source(path))
            if isinstance(env, dict) and WORK_KEYS.intersection(env):
                envs[path] = env
        except (ValueError, RecursionError):
            continue
    configs = manifest.get("environmentConfigs") or []
    if not isinstance(configs, list):
        configs = []
    dependencies = [*configs[:8], manifest.get("condaConfigFile"), "conda.yaml"]
    sdk = any(re.search(r"(?im)^\s*-\s*['\"]?(?:actions-work-items|robocorp-workitems)\b", source(path))
              for path in dependencies if isinstance(path, str))
    tasks = manifest.get("tasks", {})
    launchers = {}
    for folder in ("", "scripts"):
        for path in candidates(root, folder, r"[\w.-]+\.sh"):
            script = source(path)
            steps = launch_steps(script, tasks)
            if len(steps) >= 2 and (path in raw or re.search(r"(?:pipeline|workflow|^run[_.-])", Path(path).name, re.I)):
                binding = scope(script)
                if binding:
                    prefix = binding["run"].removesuffix("RUN_ID")
                    live = prefix + "LIVE_CONSOLE"
                    if live in script:
                        binding["live"] = live
                launchers[path] = dict(steps=steps, scope=binding, fields=fields(script))

    choices = []
    direct_scripts = set()
    for group in ("tasks", "devTasks"):
        for task, config in manifest.get(group, {}).items():
            args, kind = entry(config)
            module = option(args, {"-m"})
            path = next((a for a in args if a.endswith((".py", ".robot", ".sh"))), "")
            if not path and module:
                path = "tasks.py" if module == "robocorp.tasks" else module.replace(".", "/") + ".py"
            text = source(path) if path else ""
            selector = option(args, {"-t", "--task"})
            if kind == "Robot Framework" and not text:
                text = "\n".join(source(p) for p in candidates(root, "", r".+\.robot"))
            found = usage(text, kind, selector)
            if module and kind == "Command" and "robocorp.tasks" in text:
                kind = "Robocorp task"
                found |= python_usage(source("tasks.py"), args[-1])
            choice = dict(group=group, task=task, kind=kind, usage=sorted(found), fields=fields(text))
            applicable = []
            for script, launch in launchers.items():
                direct = script in args or (Path(script).name in text and "subprocess" in text)
                member = any(step["task"] == task for step in launch["steps"])
                if direct:
                    choice.update(launch)
                    choice["fields"] = sorted(set(choice["fields"] + fields(text)))
                    choice["wrapper"] = script not in args
                    if script in args:
                        direct_scripts.add(script)
                    break
                if launch["scope"] and ((group == "tasks" and member) or launch["scope"]["run"] in text):
                    applicable.append(launch)
            if len(applicable) == 1 and not choice.get("steps"):
                choice["scope"] = applicable[0]["scope"]
                choice["fields"] = sorted(set(choice["fields"] + applicable[0]["fields"]))
            choices.append(choice)
    for path, launch in launchers.items():
        if path not in direct_scripts:
            choices.append(dict(group="workflows", task=path, kind="Workflow", usage=[], **launch))
    for choice in choices:
        binding = choice.get("scope")
        if binding:
            choice["fields"] = sorted(set(choice["fields"] + [binding["run"]] +
                                           ([binding["live"]] if binding.get("live") else [])))
    has_items = any(c["usage"] for c in choices)
    hint = "Work items" if has_items else "Work-item SDK" if sdk else "Work-item environments" if envs else ""
    return dict(choices=choices, environments=list(envs), handoffs=handoffs(envs), workitems=hint)
