"""Browser UI for trusted local robots. No network listener outside loopback."""

import asyncio
import json
import os
import secrets
import socket
import tempfile
import threading
import webbrowser
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, Response, StreamingResponse
from pydantic import BaseModel

from runner import Session
from runner.library import Library


class Selection(BaseModel):
    path: str
    group: str
    task: str = ""
    org: str = ""
    workers: int = 4
    jatt: bool = False


class Source(BaseModel):
    kind: Literal["local", "github", "bundle"]
    source: str
    ref: str = ""
    destination: str = ""


def create_app(origin, key, *, home=None):
    session = Session()
    previous_runs = deque(maxlen=19)
    current = None
    library = Library(home)
    importing = asyncio.Lock()
    stopping = asyncio.Lock()

    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            session.stop()

    app = FastAPI(lifespan=lifespan, openapi_url=None)

    @app.middleware("http")
    async def local_only(request: Request, call_next):
        if (request.headers.get("host") != origin.removeprefix("http://")
                or request.headers.get("origin", origin) != origin
                or (request.url.path != "/" and not secrets.compare_digest(
                    request.headers.get("x-runner-key", "").encode(), key.encode()))):
            return Response(status_code=403)
        response = await call_next(request)
        response.headers.update({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                                 "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'"})
        return response

    @app.get("/")
    async def index():
        root = Path(__file__).parent
        html = (root / "index.html").read_text()
        css = (root / "runner.css").read_text()
        js = (root / "runner.js").read_text()
        return HTMLResponse(html.replace('<link rel="stylesheet" href="/runner.css">', f"<style>{css}</style>")
                            .replace('<script src="/runner.js"></script>', f"<script>{js}</script>"))

    @app.get("/library")
    async def read_library():
        return library.current

    async def change(operation, *args):
        try:
            return await asyncio.to_thread(operation, *args)
        except (OSError, RuntimeError) as exc:
            raise HTTPException(400, "Check the path, permissions and installed tools.") from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/library")
    async def load(folder: str = ""):
        return await change(library.update, "add" if folder else "refresh", folder)

    @app.post("/library/add")
    async def add(item: Source):
        value = item.source.strip()
        if item.kind == "local":
            return await change(library.update, "add", value)
        async with importing:
            return await change(library.import_robot, item.kind, value, item.ref.strip(), "", item.destination)

    @app.post("/library/bundle")
    async def upload(request: Request, filename: str, destination: str = ""):
        async with importing:
            with tempfile.NamedTemporaryFile(dir=library.home) as bundle:
                async for chunk in request.stream():
                    if bundle.tell() + len(chunk) > 1024 ** 3:
                        raise HTTPException(413, "For bundles over 1 GiB, enter the local file path.")
                    bundle.write(chunk)
                bundle.flush()
                return await change(library.import_robot, "bundle", bundle.name, "", filename, destination)

    @app.post("/library/remove")
    async def remove(path: str):
        if not any(r["path"] == path for r in library.current["robots"]):
            raise HTTPException(400, "Refresh the library and choose a listed robot.")
        return await change(library.update, "remove", path)

    @app.post("/start")
    async def start(selection: Selection):
        nonlocal current
        if stopping.locked():
            raise HTTPException(409, "Wait for the current run to stop.")
        robot = next((r for r in library.current["robots"] if r["path"] == selection.path), None)
        if not robot:
            raise HTTPException(400, "Reload the robot folder.")
        try:
            previous = session.status()
            state = session.start(robot, selection.group, selection.task, selection.org, selection.workers,
                                  jatt=selection.jatt)
            if current:
                previous_runs.appendleft((*current, previous))
            current = (session.console, robot["name"])
            return state
        except (OSError, RuntimeError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc

    def runs():
        if current:
            yield (*current, session.status())
        yield from previous_runs

    @app.get("/runs")
    async def history():
        return [dict(robot=name, started=console.started, finished=console.finished,
                     **{k: v for k, v in state.items() if k != "workers"})
                for console, name, state in runs()]

    @app.get("/runs/{run}")
    async def run_log(run: str):
        for console, _, _ in runs():
            if console.id == run:
                return console.after(0)
        raise HTTPException(404, "This run is no longer available.")

    @app.get("/status")
    async def status():
        return session.status()

    @app.get("/stream")
    async def stream(run: str = "", after: int = 0):
        async def updates():
            console = session.console
            cursor = after if run == console.id else 0
            previous = None
            while console is session.console:
                state = session.status()
                final = not state["active"] and console.closed
                lines = console.after(cursor)
                if lines or state != previous or final:
                    yield json.dumps(dict(run=console.id, state=state, lines=lines, final=final)) + "\n"
                    previous = state
                    if lines:
                        cursor = lines[-1][0]
                if final:
                    break
                await asyncio.sleep(0.1)

        if not session.console:
            return Response(status_code=204)
        return StreamingResponse(updates(), media_type="application/x-ndjson")

    @app.post("/stop")
    async def stop(run: str):
        try:
            async with stopping:
                await asyncio.to_thread(session.stop, run)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        return session.status()

    return app


def main():
    os.environ["PYTHONUNBUFFERED"] = "1"
    key = secrets.token_urlsafe(32)
    with socket.socket() as sock, tempfile.TemporaryDirectory(prefix="robot-runner-") as tmp:
        sock.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        app = create_app(origin, key)
        # Keep the session key out of RCC's captured console and HTTP access logs.
        shortcut = Path(tmp) / "open.html"
        shortcut.write_text(f'<meta http-equiv="refresh" content="0;url={origin}/#{key}">')
        print(f"Open {shortcut.as_uri()} on this machine. Press Ctrl+C here to stop.", flush=True)
        server = uvicorn.Server(uvicorn.Config(app, access_log=False))

        sock.listen()
        if os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY"):
            threading.Thread(target=webbrowser.open, args=(shortcut.as_uri(),), daemon=True).start()
        try:
            server.run(sockets=[sock])
        except KeyboardInterrupt:
            pass  # Uvicorn re-raises Ctrl+C after shutting down the app.


if __name__ == "__main__":
    main()
