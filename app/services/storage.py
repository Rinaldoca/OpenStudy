"""Filesystem-backed storage layer.

Course materials live as plain files under `STUDY_ROOT/<user_id>/...`
(STUDY_ROOT defaults to `/opt/courses`). All read/write/list/move/delete
operations in the app funnel through this module.

Every public function takes `user_id: UUID` as its first param; internally
`_safe_resolve` prepends `<user_id>/` before resolving against STUDY_ROOT,
so callers continue to pass user-facing relative paths like
`"ASB/lecture1.pdf"`. Path traversal both above the user's prefix AND
above STUDY_ROOT is rejected.

`list_files` returns `{name, id, updated_at, metadata: {size, mimetype}}`
per entry, with `id=None` marking folders so the UI can distinguish them
without a second stat.

Every operation emits an `events` row so the Activity page shows
everything that touches the course tree (MCP tool calls, web uploads,
periodic syncs).

All public functions are `async def`. Filesystem I/O is offloaded via
`asyncio.to_thread()` so we don't block the event loop on disk reads
or writes; `_log()` writes to Postgres through the async pool.
"""
from __future__ import annotations

import asyncio
import logging
import mimetypes
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote
from uuid import UUID

from ..schemas import EventCreate
from . import events as events_svc

log = logging.getLogger(__name__)


def _root() -> Path:
    return Path(os.environ.get("STUDY_ROOT", "/opt/courses"))


def _user_root(user_id: UUID) -> Path:
    return _root() / str(user_id)


def local_mode() -> bool:
    """LOCAL_MODE=true: the backend runs on the user's own machine (not a
    server/container), so course folders may be linked to folders elsewhere
    on disk. Never enable on a shared deployment."""
    return os.environ.get("LOCAL_MODE", "").strip().lower() == "true"


def machine_access(user_id: UUID) -> bool:
    """Features that act on this Mac as its owner — the folder picker, and the
    AI CLIs logged into the owner's personal subscriptions — are for the
    operator only, even when friends have accounts on the same instance."""
    from ..config import get_settings  # local: config is cheap, avoids import cycles

    return local_mode() and str(user_id) == get_settings().operator_user_id


def ai_bridge_url() -> str:
    """AI_BRIDGE_URL: where scripts/ai_bridge.py listens on the host, when the
    backend runs in Docker on a home server. Empty = no bridge."""
    return os.environ.get("AI_BRIDGE_URL", "").strip().rstrip("/")


def ai_access(user_id: UUID) -> bool:
    """Ask AI and the quiz run on the host owner's AI subscriptions.

    LOCAL_MODE: the operator only (the CLIs run on their own computer).
    Through the host bridge: the operator, or every account with AI_USERS=all."""
    from ..config import get_settings

    if machine_access(user_id):
        return True
    if not ai_bridge_url():
        return False
    if os.environ.get("AI_USERS", "operator").strip().lower() == "all":
        return True
    return str(user_id) == get_settings().operator_user_id


def linked_folder(user_id: UUID, folder: str) -> Path | None:
    """Target of a linked course folder (a top-level symlink in the user's
    root), or None if `folder` isn't linked."""
    link = _user_root(user_id) / folder
    return link.resolve() if folder and "/" not in folder and link.is_symlink() else None


def _safe_resolve(user_id: UUID, rel: str) -> Path:
    """Join `rel` under `STUDY_ROOT/<user_id>/`, refusing escape via `..`
    or absolute path. Returns the absolute path. Raises ValueError on
    traversal attempt (above user_root, which also catches above
    STUDY_ROOT). In LOCAL_MODE a linked course folder's target counts as
    inside, but nothing beyond it (symlinks *inside* it are still refused)."""
    user_root = _user_root(user_id).resolve()
    rel = (rel or "").lstrip("/")
    target = (user_root / rel).resolve()
    if user_root == target or user_root in target.parents:
        return target
    linked = linked_folder(user_id, rel.split("/", 1)[0])
    # Outside LOCAL_MODE only a link into the file store itself counts — that is
    # how scripts/share_folders.py shares the operator's copy with a friend.
    if linked and not local_mode() and _root().resolve() not in linked.parents:
        linked = None
    if linked and (linked == target or linked in target.parents):
        return target
    raise ValueError(f"path escapes user root: {rel!r}")


def _course_code_from_path(p: str | None) -> str | None:
    """Extract the leading path segment as a course code if it looks like one.
    Paths here are user-facing (no user_id prefix), so the leading segment
    is the course folder name. Returns None if the path doesn't match the
    convention (e.g. empty list-prefix, or a top-level file)."""
    if not p:
        return None
    first = p.lstrip("/").split("/", 1)[0]
    # Match the convention: 2-12 chars, uppercase letters/digits/dash.
    # Don't be too lax — we'd rather log course_code=NULL than a bogus value.
    if 2 <= len(first) <= 12 and first == first.upper() and all(
        c.isalnum() or c == "-" for c in first
    ):
        return first
    return None


async def _log(user_id: UUID, kind: str, payload: dict[str, Any]) -> None:
    """Best-effort event log. Never breaks a storage op when the DB is
    having a moment — exceptions are swallowed.

    Extracts course_code from the payload's first path-shaped value (path,
    prefix, source, or first of paths[]). The events table has a
    course_code column that's been silently NULL for every storage event
    since v0.5.0 — fixed in Batch A so the activity log can filter by
    course."""
    # Find the first path-shaped value in the payload to derive course_code.
    candidate: str | None = None
    for key in ("path", "prefix", "source", "destination", "from", "to"):
        if key in payload and isinstance(payload[key], str):
            candidate = payload[key]
            break
    if candidate is None and isinstance(payload.get("paths"), list) and payload["paths"]:
        first_path = payload["paths"][0]
        if isinstance(first_path, str):
            candidate = first_path
    course_code = _course_code_from_path(candidate)

    # Swallow errors so a flaky audit log doesn't break a storage op.
    try:
        await events_svc.record_event(
            user_id,
            EventCreate(kind=kind, course_code=course_code, payload=payload),
        )
    except Exception:
        pass


def _mtime_iso(p: Path) -> str:
    return datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc).isoformat()


_TMP_NAME = re.compile(r"\.tmp-\d+$")  # an upload still being written (_upload_sync)


# ── sync helpers ─────────────────────────────────────────────────────────────
# Internal blocking implementations. The async public functions wrap these
# in `asyncio.to_thread()` so the event loop stays free for other work.


def _list_files_sync(user_id: UUID, prefix: str, limit: int) -> list[dict[str, Any]]:
    try:
        base = _safe_resolve(user_id, prefix)
    except ValueError:
        return []
    if not base.exists() or not base.is_dir():
        return []

    out: list[dict[str, Any]] = []
    try:
        entries = sorted(
            (p for p in base.iterdir() if not p.name.startswith(".") and not _TMP_NAME.search(p.name)),
            key=lambda p: p.name.lower(),
        )
    except OSError:
        return []

    for child in entries[:limit]:
        try:
            if child.is_dir():
                out.append({
                    "name": child.name,
                    "id": None,
                    "updated_at": _mtime_iso(child),
                    "metadata": None,
                })
            else:
                mime, _ = mimetypes.guess_type(child.name)
                st = child.stat()
                out.append({
                    "name": child.name,
                    "id": str(st.st_ino),
                    "updated_at": _mtime_iso(child),
                    "metadata": {
                        "size": st.st_size,
                        "mimetype": mime or "application/octet-stream",
                    },
                })
        except FileNotFoundError:
            continue  # deleted or renamed while we were listing
    return out


def _list_recursive_sync(user_id: UUID, prefix: str) -> list[str]:
    try:
        base = _safe_resolve(user_id, prefix)
    except ValueError:
        return []
    if not base.exists() or not base.is_dir():
        return []
    # Build keys from the requested prefix, not the resolved path: a linked
    # course folder resolves outside the user root.
    key = "/".join(seg for seg in prefix.split("/") if seg)
    out: list[str] = []
    for p in base.rglob("*"):
        rel = p.relative_to(base).as_posix()
        full = f"{key}/{rel}" if key else rel
        if p.is_file() and not any(part.startswith(".") for part in full.split("/")):
            out.append(full)
    out.sort()
    return out


def _manifest_sync(user_id: UUID, prefix: str, limit: int) -> list[dict[str, Any]]:
    try:
        base = _safe_resolve(user_id, prefix)
    except ValueError:
        return []
    if not base.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for p in base.rglob("*"):
        rel = p.relative_to(base).as_posix()
        if any(part.startswith(".") for part in rel.split("/")) or _TMP_NAME.search(rel) or not p.is_file():
            continue
        try:
            st = p.stat()
        except FileNotFoundError:
            continue
        out.append({"path": rel, "size": st.st_size, "mtime_ms": int(st.st_mtime * 1000)})
        if len(out) >= limit:
            break
    out.sort(key=lambda e: e["path"])
    return out


def _download_sync(user_id: UUID, path: str) -> bytes:
    target = _safe_resolve(user_id, path)
    if not target.is_file():
        raise FileNotFoundError(f"not found: {path}")
    return target.read_bytes()


def _exists_sync(user_id: UUID, path: str) -> bool:
    try:
        return _safe_resolve(user_id, path).is_file()
    except ValueError:
        return False


def _stat_sync(user_id: UUID, path: str) -> dict[str, Any] | None:
    try:
        target = _safe_resolve(user_id, path)
    except ValueError:
        return None
    if not target.is_file():
        return None
    mime, _ = mimetypes.guess_type(target.name)
    return {
        "path": path,
        "size": target.stat().st_size,
        "mimetype": mime or "application/octet-stream",
        "updated_at": _mtime_iso(target),
    }


def _upload_sync(user_id: UUID, path: str, data: bytes) -> None:
    target = _safe_resolve(user_id, path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + f".tmp-{os.getpid()}")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _delete_sync(user_id: UUID, paths: list[str]) -> list[str]:
    deleted: list[str] = []
    for p in paths:
        try:
            target = _safe_resolve(user_id, p)
        except ValueError:
            continue
        if target.is_file():
            try:
                target.unlink()
                deleted.append(p)
            except OSError as e:
                log.warning("delete failed for %s: %s", p, e)
        elif target.is_dir():
            # safety: only allow rmtree on empty dirs here; recursive deletes
            # come through delete folder via the router which lists first.
            try:
                target.rmdir()
                deleted.append(p)
            except OSError:
                pass
    return deleted


def _move_sync(user_id: UUID, source: str, destination: str) -> None:
    src = _safe_resolve(user_id, source)
    dst = _safe_resolve(user_id, destination)
    if not src.exists():
        raise FileNotFoundError(f"source not found: {source}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dst))


# ── Read ─────────────────────────────────────────────────────────────────────


async def list_files(user_id: UUID, prefix: str = "", *, limit: int = 200) -> list[dict[str, Any]]:
    """List entries (folders + files) at the given prefix. Non-recursive.

    Each entry: `{name, id, updated_at, metadata: {size, mimetype}}`.
    Folders are returned with `id=None` and `metadata=None` so the caller
    can distinguish them from files without an extra stat call. Dotfiles
    (anything starting with `.`) are filtered out of listings.
    """
    out = await asyncio.to_thread(_list_files_sync, user_id, prefix, limit)
    await _log(user_id, "storage:list", {"prefix": prefix, "count": len(out)})
    return out


async def list_recursive(user_id: UUID, prefix: str) -> list[str]:
    """Return every file path (relative to the user's root) under `prefix`,
    descending into subfolders. Skips dotfiles."""
    return await asyncio.to_thread(_list_recursive_sync, user_id, prefix)


async def manifest(user_id: UUID, prefix: str, *, limit: int = 20_000) -> list[dict[str, Any]]:
    """Every file under `prefix` (recursive, dotfiles skipped) with its size
    and modification time, paths relative to `prefix`. The browser's folder
    sync compares this with the folder on the user's computer."""
    return await asyncio.to_thread(_manifest_sync, user_id, prefix, limit)


async def download(user_id: UUID, path: str) -> bytes:
    """Return raw bytes of a file."""
    data = await asyncio.to_thread(_download_sync, user_id, path)
    await _log(user_id, "storage:read", {"path": path, "size": len(data)})
    return data


async def exists(user_id: UUID, path: str) -> bool:
    return await asyncio.to_thread(_exists_sync, user_id, path)


async def stat(user_id: UUID, path: str) -> dict[str, Any] | None:
    """Return file metadata or None if the path doesn't exist."""
    return await asyncio.to_thread(_stat_sync, user_id, path)


# ── Write ────────────────────────────────────────────────────────────────────


async def upload(user_id: UUID, path: str, data: bytes, content_type: str = "application/octet-stream") -> dict[str, Any]:
    """Write (or overwrite) a file. Atomic via tmp+rename within the same dir."""
    await asyncio.to_thread(_upload_sync, user_id, path, data)
    await _log(user_id, "storage:upload", {"path": path, "size": len(data), "content_type": content_type})
    return {"path": path, "size": len(data), "content_type": content_type}


async def delete(user_id: UUID, paths: list[str]) -> dict[str, Any]:
    """Delete one or more files. Missing paths are silently OK (idempotent)."""
    deleted = await asyncio.to_thread(_delete_sync, user_id, paths)
    await _log(user_id, "storage:delete", {"paths": paths, "count": len(deleted)})
    return {"deleted": deleted}


async def signed_url(user_id: UUID, path: str, expires_in: int = 3600) -> str:
    """Return an in-app URL the browser can fetch the file from.

    Same-origin path that hits `GET /api/files/raw`, which streams the
    file under session-cookie auth. The `expires_in` parameter is part
    of the API surface for parity with externally signed URLs but isn't
    enforced here — the session cookie is the auth token.
    """
    if not await exists(user_id, path):
        raise FileNotFoundError(f"not found: {path}")
    await _log(user_id, "storage:sign", {"path": path, "expires_in": expires_in})
    return f"/api/files/raw?path={quote(path, safe='/')}"


async def signed_upload_url(user_id: UUID, path: str) -> dict[str, Any]:
    """Return a URL the browser can PUT the file body to.

    Two-step uploads: the JSON endpoint at `POST /api/files/upload-url`
    calls this to mint the target URL; the browser then PUTs the body
    there, which lands in `/api/files/upload-target` and persists it
    via `upload()`.
    """
    await _log(user_id, "storage:sign:upload", {"path": path})
    return {
        "url": f"/api/files/upload-target?path={quote(path, safe='/')}",
        "token": None,
        "path": path,
    }


async def move(user_id: UUID, source: str, destination: str) -> dict[str, Any]:
    """Rename or move a file. Cross-directory moves work as long as both
    sides are under the user's root."""
    await asyncio.to_thread(_move_sync, user_id, source, destination)
    await _log(user_id, "storage:move", {"from": source, "to": destination})
    return {"from": source, "to": destination}


# ── Linked course folders (LOCAL_MODE) ───────────────────────────────────────


def _link_folder_sync(user_id: UUID, folder: str, target: Path) -> None:
    root = _root().resolve()
    target = target.resolve()
    if not target.is_dir():
        raise ValueError(f"not a folder: {target}")
    if target == root or root in target.parents or target in root.parents:
        raise ValueError("pick a folder outside OpenStudy's own file store")
    link = _user_root(user_id) / folder
    if link.is_symlink():
        link.unlink()
    elif link.exists():
        if any(p.name != ".keep" for p in link.iterdir()):
            raise FileExistsError(
                f"{folder}/ already has files stored in OpenStudy; move them out first"
            )
        shutil.rmtree(link)
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(target, target_is_directory=True)


async def link_folder(user_id: UUID, folder: str, target: Path) -> dict[str, Any]:
    """Point course folder `folder` at `target`, a folder elsewhere on this
    machine. Files stay where they are; the app reads them live."""
    await asyncio.to_thread(_link_folder_sync, user_id, folder, target)
    await _log(user_id, "storage:link", {"path": folder, "target": str(target)})
    return {"folder": folder, "path": str(target)}
