#!/usr/bin/env python3
"""Self-contained POSIX descriptor-relative reader and flock lease helper for decision caches.

Uses only the Python 3.9+ standard library. Never falls back to race-prone path opens.
"""

import base64
import errno
import fcntl
import hashlib
import json
import os
import stat
import sys
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from itertools import repeat

F_GETPATH_DARWIN = 50
# Darwin MAXPATHLEN is 1024; Python 3.9-3.12 fcntl.fcntl enforces a 1024-byte arg limit.
DARWIN_MAXPATHLEN = 1024


def validate_zone_segment(seg):
    """Validates a configured zone path component (allows dot-prefixed folders like .archive)."""
    if not isinstance(seg, str) or not seg:
        return False
    if seg in (".", "..") or "/" in seg or "\\" in seg or "\x00" in seg:
        return False
    return True


def validate_segment(seg):
    """Validates a project slug or decision filename (rejects dotfiles and traversal)."""
    if not validate_zone_segment(seg) or seg.startswith("."):
        return False
    return True


def split_zone_components(zone_dir):
    if not isinstance(zone_dir, str) or not zone_dir:
        return None
    trimmed = zone_dir.rstrip("/")
    if not trimmed or trimmed.startswith("/"):
        return None
    parts = trimmed.split("/")
    if not parts or any(not validate_zone_segment(p) for p in parts):
        return None
    return parts


def kernel_fd_path(fd):
    """Returns kernel-resolved absolute path of an open fd, or raises OSError if unsupported."""
    if sys.platform == "darwin":
        buf = fcntl.fcntl(fd, F_GETPATH_DARWIN, b"\x00" * DARWIN_MAXPATHLEN)
        raw = buf.split(b"\x00", 1)[0]
        return os.fsdecode(raw)
    if sys.platform.startswith("linux"):
        return os.readlink(f"/proc/self/fd/{fd}")
    raise OSError(errno.ENOTSUP, "kernel fd path verification is unsupported on this platform")


def assert_platform_supported():
    if sys.platform != "darwin" and not sys.platform.startswith("linux"):
        raise OSError(errno.ENOTSUP, "descriptor-relative confinement is unsupported on this platform")


def err_code(exc):
    num = getattr(exc, "errno", None)
    if num is not None:
        return errno.errorcode.get(num, f"ERRNO_{num}")
    return "EIO"


class RootDriftError(Exception):
    """Fatal vault-root confinement error that must never be downgraded to a scoped warning."""

    def __init__(self, message, code="confinement_failed"):
        super().__init__(message)
        self.code = code


def assert_root_fd(root_fd, root_identity, root_real):
    """Raises RootDriftError immediately if root_fd changed identity, moved, or root_real no longer names it."""
    try:
        cur_root = os.fstat(root_fd)
        if (cur_root.st_dev, cur_root.st_ino) != root_identity:
            raise RootDriftError("vault root identity changed during traversal")
        if kernel_fd_path(root_fd) != root_real:
            raise RootDriftError("vault root moved during traversal")
        lst = os.lstat(root_real)
        if stat.S_ISLNK(lst.st_mode):
            raise RootDriftError("vault root replaced by symbolic link")
        if not stat.S_ISDIR(lst.st_mode):
            raise RootDriftError("vault root replaced by non-directory")
        if (lst.st_dev, lst.st_ino) != root_identity:
            raise RootDriftError("vault root replaced at canonical path")
    except RootDriftError:
        raise
    except OSError as exc:
        raise RootDriftError(f"vault root verification failed: {exc}") from exc


def traversal_flags():
    """Pin a known directory for traversal, not listing, on Darwin and Linux."""
    access = getattr(os, "O_PATH", getattr(os, "O_SEARCH", os.O_RDONLY))
    return access | os.O_DIRECTORY | os.O_NOFOLLOW


def open_pinned_root(expected_root_real, expected_dev=None, expected_ino=None, test_hooks=None):
    """Opens expected_root_real directly without following symlinks and verifies its kernel path and optional identity."""
    if not isinstance(expected_root_real, str) or not expected_root_real.startswith("/"):
        raise OSError(errno.EINVAL, "vaultRoot must be an absolute canonical path")
    try:
        lst = os.lstat(expected_root_real)
        if stat.S_ISLNK(lst.st_mode):
            raise OSError(errno.ELOOP, "vault root must not be a symbolic link")
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise
    root_fd = os.open(expected_root_real, traversal_flags())
    try:
        if isinstance(test_hooks, dict):
            hook_open = test_hooks.get("renameRootDuringOpen")
            if isinstance(hook_open, dict) and hook_open.get("from") and hook_open.get("to"):
                os.rename(hook_open["from"], hook_open["to"])
        try:
            resolved = kernel_fd_path(root_fd)
        except OSError as exc:
            raise RootDriftError(f"vault root verification failed after open: {exc}") from exc
        if resolved != expected_root_real:
            raise RootDriftError("vault root resolved outside expected canonical path")
        try:
            st = os.fstat(root_fd)
        except OSError as exc:
            raise RootDriftError(f"vault root fstat failed after open: {exc}") from exc
        if not stat.S_ISDIR(st.st_mode):
            raise OSError(errno.ENOTDIR, "vault root is not a directory")
        assert_root_fd(root_fd, (st.st_dev, st.st_ino), expected_root_real)
        dev_str = str(st.st_dev)
        ino_str = str(st.st_ino)
        if expected_dev is not None and dev_str != str(expected_dev):
            raise RootDriftError("vault root device changed")
        if expected_ino is not None and ino_str != str(expected_ino):
            raise RootDriftError("vault root inode changed")
        return root_fd, (st.st_dev, st.st_ino), dev_str, ino_str
    except Exception:
        os.close(root_fd)
        raise


def selected_slugs(req, zone_parts):
    """None means discover children. An empty list means do not open this zone."""
    if "projectPaths" not in req:
        return None
    prefix = "/".join(zone_parts) + "/"
    return sorted({path[len(prefix):] for path in req["projectPaths"] if path.startswith(prefix)})


def open_dir_chain_verified(root_fd, root_identity, root_real, components, traverse_only=False):
    """Steps component-by-component from root_fd without following symlinks.

    If a component returns ENOENT, verifies the exact parent descriptor that returned ENOENT
    still resolves to its canonical path before returning (None, 'ENOENT'). Raises OSError on
    any other error or if the parent descriptor moved.
    """
    cur = root_fd
    opened = []
    cur_rel = []
    try:
        for seg in components:
            if not validate_zone_segment(seg):
                raise OSError(errno.EINVAL, f"invalid path segment: {seg}")
            try:
                flags = traversal_flags() if traverse_only else os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
                nxt = os.open(seg, flags, dir_fd=cur)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    if cur_rel:
                        p_verr = verify_dir_fd(root_fd, root_identity, root_real, cur_rel, cur)
                        if p_verr is not None:
                            raise OSError(errno.ESTALE if hasattr(errno, "ESTALE") else errno.EIO, p_verr[1])
                    else:
                        assert_root_fd(root_fd, root_identity, root_real)
                    for fd in opened:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                    return None, "ENOENT"
                assert_root_fd(root_fd, root_identity, root_real)
                raise
            opened.append(nxt)
            cur = nxt
            cur_rel.append(seg)
        final_fd = opened.pop()
        for fd in opened:
            os.close(fd)
        return final_fd, None
    except Exception:
        for fd in opened:
            try:
                os.close(fd)
            except OSError:
                pass
        raise


def open_dir_chain(root_fd, components):
    """Traverse to a known file without requiring permission to list its ancestors."""
    cur = root_fd
    opened = []
    try:
        for seg in components:
            if not validate_zone_segment(seg):
                raise OSError(errno.EINVAL, f"invalid path segment: {seg}")
            nxt = os.open(seg, traversal_flags(), dir_fd=cur)
            opened.append(nxt)
            cur = nxt
        final_fd = opened.pop()
        for fd in opened:
            os.close(fd)
        return final_fd
    except Exception:
        for fd in opened:
            try:
                os.close(fd)
            except OSError:
                pass
        raise


def verify_dir_fd(root_fd, root_identity, root_real, rel_parts, dir_fd, transient_mid_move=None):
    """Verifies that root_fd kept its identity before and after checking dir_fd resolves to expected canonical path."""
    assert_root_fd(root_fd, root_identity, root_real)
    moved = False
    try:
        st = os.fstat(dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            assert_root_fd(root_fd, root_identity, root_real)
            return ("not_directory", "opened descriptor is not a directory")
        if isinstance(transient_mid_move, dict) and transient_mid_move.get("from") and transient_mid_move.get("to"):
            os.rename(transient_mid_move["from"], transient_mid_move["to"])
            moved = True
        resolved = kernel_fd_path(dir_fd)
        expected = os.path.join(root_real, *rel_parts)
        if resolved != expected:
            assert_root_fd(root_fd, root_identity, root_real)
            return ("confinement_failed", "opened directory descriptor resolved outside expected path")
        assert_root_fd(root_fd, root_identity, root_real)
        return None
    except OSError as exc:
        assert_root_fd(root_fd, root_identity, root_real)
        return (err_code(exc), str(exc))
    finally:
        if moved:
            os.rename(transient_mid_move["to"], transient_mid_move["from"])


def verify_leaf_fd(root_fd, root_identity, root_real, rel_parts, leaf_fd):
    assert_root_fd(root_fd, root_identity, root_real)
    try:
        st = os.fstat(leaf_fd)
        refused = refused_leaf(st)
        if refused is not None:
            assert_root_fd(root_fd, root_identity, root_real)
            return None, refused
        resolved = kernel_fd_path(leaf_fd)
        expected = os.path.join(root_real, *rel_parts)
        if resolved != expected:
            assert_root_fd(root_fd, root_identity, root_real)
            return None, ("confinement_failed", "opened descriptor resolved outside expected path")
        assert_root_fd(root_fd, root_identity, root_real)
        return st, None
    except OSError as exc:
        assert_root_fd(root_fd, root_identity, root_real)
        return None, (err_code(exc), str(exc))


def check_leaf_entry(dir_fd, fname):
    """The metadata of a file by its entry in a verified folder, or why it is refused. It opens no file that may be
    read: on a network mount, opening and verifying one takes several trips to the server, and this at most two. Before
    the text is read, `read_single_under_root` opens the file and verifies it again."""
    try:
        st = os.stat(fname, dir_fd=dir_fd, follow_symlinks=False)
    except OSError as exc:
        return None, (err_code(exc), str(exc))
    if stat.S_ISLNK(st.st_mode):
        return None, ("ELOOP", str(OSError(errno.ELOOP, os.strerror(errno.ELOOP), fname)))
    refused = refused_leaf(st)
    if refused is None and not os.access(fname, os.R_OK, dir_fd=dir_fd, effective_ids=True):
        # Only the open says why this account may not read it.
        try:
            os.close(os.open(fname, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd))
        except OSError as exc:
            return None, (err_code(exc), str(exc))
    return st, refused


def refused_leaf(st):
    """Why a file with this metadata can't be a record, or None."""
    if not stat.S_ISREG(st.st_mode):
        return ("not_regular_file", "refused non-regular file")
    if st.st_nlink != 1:
        return ("hard_linked_file", f"the file has {st.st_nlink} hard links, and a record may have only one")
    return None


def stat_dict(st):
    """Exact full-precision stat metadata (decimal strings prevent JS number rounding and ms truncation)."""
    return {
        "dev": str(st.st_dev),
        "ino": str(st.st_ino),
        "mtimeNs": str(st.st_mtime_ns),
        "ctimeNs": str(st.st_ctime_ns),
        "sizeBytes": int(st.st_size),
    }


def stat_stable(st1, st2):
    return (
        st1.st_dev == st2.st_dev
        and st1.st_ino == st2.st_ino
        and st1.st_mtime_ns == st2.st_mtime_ns
        and st1.st_ctime_ns == st2.st_ctime_ns
        and st1.st_size == st2.st_size
    )


def read_all_nonblocking(fd):
    chunks = []
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        chunks.append(chunk)
    return b"".join(chunks)


def make_record_key(vault_name, archived, slug, filename):
    zone_label = "archived" if archived else "active"
    return f"file:{vault_name}:{zone_label}:{slug}/{filename}"


def handle_scan(req):
    assert_platform_supported()
    vault_name = req["vaultName"]
    root_real = req["vaultRoot"]
    expected_dev = req.get("expectedRootDev")
    expected_ino = req.get("expectedRootIno")
    projects_dir = req["projectsDir"]
    archive_dir = req["archiveDir"]
    include_archived = bool(req.get("includeArchived", False))
    cached_projects = req.get("cachedProjects") or []
    if "projectPaths" in req:
        paths = set(req["projectPaths"])
        cached_projects = [
            p for p in cached_projects
            if (archive_dir if p["archived"] else projects_dir) + "/" + p["projectSlug"] in paths
        ]
    test_hooks = req.get("testHooks") or {}

    proj_parts = split_zone_components(projects_dir)
    arch_parts = split_zone_components(archive_dir)
    if not proj_parts or not arch_parts:
        return {"ok": False, "code": "invalid_zone", "message": "invalid configured projectsDir or archiveDir"}

    try:
        root_fd, root_identity, root_dev, root_ino = open_pinned_root(
            root_real, expected_dev, expected_ino, test_hooks=test_hooks
        )
    except RootDriftError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}
    except OSError as exc:
        if (
            exc.errno == errno.ENOENT
            and expected_dev is None
            and expected_ino is None
            and not os.path.islink(root_real)
        ):
            # Vault root does not exist yet (and is not a broken symlink): clean empty vault.
            return {
                "ok": True,
                "vaultRootReal": root_real,
                "rootDev": None,
                "rootIno": None,
                "verified": [],
                "unverifiedKeys": [],
                "unverifiedSubtrees": [],
                "enumeratedZones": [False, True] if include_archived else [False],
                "confirmedAbsentProjects": [
                    {"archived": bool(p["archived"]), "projectSlug": p["projectSlug"]}
                    for p in cached_projects
                    if include_archived or not p.get("archived")
                ],
                "enumeratedSubtrees": [],
                "scanErrors": [],
            }
        return {"ok": False, "code": err_code(exc), "message": str(exc)}

    verified = []
    unverified_keys = []
    unverified_subtrees = []
    enumerated_zones = []
    confirmed_absent_projects = []
    enumerated_subtrees = []
    scan_errors = []
    pool = ThreadPoolExecutor(req["readConcurrency"])

    def note_failure(archived, rel_parts, code, message, slug=None, rec_key=None):
        """Reports a path left out of the results. Without a slug, it is a whole projects or archive folder."""
        if rec_key is not None:
            unverified_keys.append(rec_key)
        elif slug is not None:
            unverified_subtrees.append({"archived": archived, "projectSlug": slug, "code": code, "message": message})
        scan_errors.append(
            {
                "path": os.path.join(root_real, *rel_parts),
                "recordKey": rec_key,
                "projectSlug": slug,
                "archived": archived,
                "code": code,
                "message": message,
            }
        )

    try:
        zones_to_scan = [(False, proj_parts)]
        if include_archived:
            zones_to_scan.append((True, arch_parts))

        for archived, z_parts in zones_to_scan:
            selected = selected_slugs(req, z_parts)
            if selected == []:
                enumerated_zones.append(archived)
                continue
            zone_fd = None
            zone_complete = False
            zone_absent = False
            live_slugs = set()

            try:
                zone_fd, missing_code = open_dir_chain_verified(
                    root_fd, root_identity, root_real, z_parts, selected is not None
                )
                if missing_code == "ENOENT":
                    zone_absent = True
                    zone_complete = True
                    enumerated_zones.append(archived)
            except OSError as exc:
                assert_root_fd(root_fd, root_identity, root_real)
                note_failure(archived, z_parts, err_code(exc), str(exc))
                continue

            if zone_absent:
                for cp in cached_projects:
                    if bool(cp.get("archived")) == archived:
                        confirmed_absent_projects.append({"archived": archived, "projectSlug": cp["projectSlug"]})
                continue

            try:
                # Verify zone_fd resolves to canonical path BEFORE listing.
                z_verr = verify_dir_fd(
                    root_fd,
                    root_identity,
                    root_real,
                    z_parts,
                    zone_fd,
                    transient_mid_move=test_hooks.get("transientMoveRootDuringChildVerify"),
                )
                if z_verr is not None:
                    note_failure(archived, z_parts, *z_verr)
                    continue

                raw_entries = sorted(os.listdir(zone_fd)) if selected is None else selected

                # Optional test hook simulating a zone move right after listdir.
                hook_move_zone = test_hooks.get("renameZoneAfterListdir")
                if isinstance(hook_move_zone, dict) and hook_move_zone.get("archived") == archived:
                    os.rename(hook_move_zone["from"], hook_move_zone["to"])

                # Verify zone_fd STILL resolves to canonical path AFTER listing before trusting absence evidence!
                z_verr_after = verify_dir_fd(root_fd, root_identity, root_real, z_parts, zone_fd)
                if z_verr_after is not None:
                    note_failure(archived, z_parts, *z_verr_after)
                    continue

                if test_hooks.get("failZoneAfterYield") == ("archived" if archived else "active"):
                    note_failure(archived, z_parts, "EIO", "simulated mid-walk zone readdir failure")
                else:
                    zone_complete = True
                    enumerated_zones.append(archived)
            except OSError as exc:
                note_failure(archived, z_parts, err_code(exc), str(exc))
                continue

            try:
                for slug in raw_entries:
                    if not validate_segment(slug):
                        continue
                    live_slugs.add(slug)

                    # Distinguish ordinary non-directory files from symlinks (Linux returns ENOTDIR on O_DIRECTORY|O_NOFOLLOW symlinks!).
                    try:
                        entry_st = os.lstat(slug, dir_fd=zone_fd)
                    except OSError as exc:
                        if selected is not None and exc.errno == errno.ENOENT:
                            if verify_dir_fd(root_fd, root_identity, root_real, z_parts, zone_fd) is None:
                                confirmed_absent_projects.append({"archived": archived, "projectSlug": slug})
                                continue
                        note_failure(archived, z_parts + [slug], err_code(exc), str(exc), slug)
                        continue

                    if stat.S_ISLNK(entry_st.st_mode):
                        note_failure(archived, z_parts + [slug], "ELOOP", "refused symlinked project directory", slug)
                        continue

                    if not stat.S_ISDIR(entry_st.st_mode):
                        # Ordinary non-directory file inside projects/ zone: not a project.
                        # Confirm subtree absence when zone_fd is still confined so replaced project dirs are evicted cleanly.
                        if zone_complete and verify_dir_fd(root_fd, root_identity, root_real, z_parts, zone_fd) is None:
                            enumerated_subtrees.append({"archived": archived, "projectSlug": slug, "filenames": []})
                        continue

                    proj_fd = None
                    try:
                        proj_fd = os.open(slug, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=zone_fd)
                    except OSError as exc:
                        note_failure(archived, z_parts + [slug], err_code(exc), str(exc), slug)
                        continue

                    dec_fd = None
                    try:
                        hook_transient = test_hooks.get("transientMoveRootBeforeProjectVerify")
                        transient_moved = False
                        if isinstance(hook_transient, dict) and hook_transient.get("projectSlug") == slug:
                            os.rename(hook_transient["from"], hook_transient["to"])
                            transient_moved = True
                        try:
                            p_verr = verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug], proj_fd)
                        finally:
                            if transient_moved:
                                os.rename(hook_transient["to"], hook_transient["from"])
                        if p_verr is not None:
                            note_failure(archived, z_parts + [slug], *p_verr, slug)
                            continue

                        try:
                            dec_lstat = os.lstat("decisions", dir_fd=proj_fd)
                        except OSError as exc:
                            if exc.errno == errno.ENOENT:
                                # Re-verify proj_fd confinement before accepting empty subtree absence evidence!
                                p_recheck = verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug], proj_fd)
                                if p_recheck is not None:
                                    note_failure(archived, z_parts + [slug, "decisions"], *p_recheck, slug)
                                elif zone_complete:
                                    enumerated_subtrees.append({"archived": archived, "projectSlug": slug, "filenames": []})
                                continue
                            note_failure(archived, z_parts + [slug, "decisions"], err_code(exc), str(exc), slug)
                            continue

                        if stat.S_ISLNK(dec_lstat.st_mode):
                            note_failure(archived, z_parts + [slug, "decisions"], "ELOOP", "refused symlinked decisions directory", slug)
                            continue

                        try:
                            dec_fd = os.open("decisions", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=proj_fd)
                        except OSError as exc:
                            note_failure(archived, z_parts + [slug, "decisions"], err_code(exc), str(exc), slug)
                            continue

                        d_verr_pre = verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug, "decisions"], dec_fd)
                        if d_verr_pre is not None:
                            note_failure(archived, z_parts + [slug, "decisions"], *d_verr_pre, slug)
                            continue

                        try:
                            dec_entries = sorted(os.listdir(dec_fd))
                        except OSError as exc:
                            note_failure(archived, z_parts + [slug, "decisions"], err_code(exc), str(exc), slug)
                            continue

                        # Verify dec_fd STILL resolves to canonical path AFTER listdir before accepting absence evidence!
                        d_verr_post = verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug, "decisions"], dec_fd)
                        if d_verr_post is not None:
                            note_failure(archived, z_parts + [slug, "decisions"], *d_verr_post, slug)
                            continue

                        md_names = [f for f in dec_entries if f.endswith(".md") and validate_segment(f)]
                        if zone_complete:
                            enumerated_subtrees.append({"archived": archived, "projectSlug": slug, "filenames": md_names})

                        for fname in md_names:
                            if test_hooks.get("unlinkBeforeOpenKey") == make_record_key(vault_name, archived, slug, fname):
                                try:
                                    os.unlink(os.path.join(root_real, *z_parts, slug, "decisions", fname))
                                except OSError:
                                    pass

                        # All are looked at before the first result is used, so no look outlives the open folder.
                        looks = list(pool.map(check_leaf_entry, repeat(dec_fd), md_names))
                        leaves = []
                        for fname, (st, verr) in zip(md_names, looks):
                            rec_key = make_record_key(vault_name, archived, slug, fname)
                            rel_parts = z_parts + [slug, "decisions", fname]
                            rel_path = "/".join(rel_parts)
                            canonical_path = os.path.join(root_real, *rel_parts)
                            if verr is not None:
                                note_failure(archived, rel_parts, *verr, slug, rec_key)
                                continue
                            if not zone_complete:
                                unverified_keys.append(rec_key)
                                continue
                            entry = {
                                "recordKey": rec_key,
                                "vault": vault_name,
                                "archived": archived,
                                "projectSlug": slug,
                                "filename": fname,
                                "relPath": rel_path,
                                "canonicalPath": canonical_path,
                            }
                            entry.update(stat_dict(st))
                            leaves.append(entry)

                        # The entries count only while the folder they came from is still the one at this path.
                        d_verr_end = verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug, "decisions"], dec_fd)
                        if d_verr_end is not None:
                            note_failure(archived, z_parts + [slug, "decisions"], *d_verr_end, slug)
                            continue
                        verified.extend(leaves)
                    finally:
                        if dec_fd is not None:
                            os.close(dec_fd)
                        os.close(proj_fd)

                if zone_complete:
                    for cp in cached_projects:
                        if bool(cp.get("archived")) != archived:
                            continue
                        slug = cp.get("projectSlug")
                        if not validate_segment(slug) or slug in live_slugs:
                            continue
                        probe_fd = None
                        try:
                            probe_st = os.lstat(slug, dir_fd=zone_fd)
                            if stat.S_ISLNK(probe_st.st_mode):
                                note_failure(archived, z_parts + [slug], "ELOOP", "refused symlinked project directory", slug)
                                continue
                            probe_fd = os.open(slug, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=zone_fd)
                            try:
                                dec_probe = os.open("decisions", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=probe_fd)
                                os.close(dec_probe)
                                note_failure(archived, z_parts + [slug, "decisions"], "EAGAIN", "project appeared after zone enumeration", slug)
                            except OSError as dec_exc:
                                if dec_exc.errno == errno.ENOENT and verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug], probe_fd) is None:
                                    confirmed_absent_projects.append({"archived": archived, "projectSlug": slug})
                                else:
                                    note_failure(archived, z_parts + [slug, "decisions"], err_code(dec_exc), str(dec_exc), slug)
                        except OSError as exc:
                            if exc.errno == errno.ENOENT and verify_dir_fd(root_fd, root_identity, root_real, z_parts, zone_fd) is None:
                                confirmed_absent_projects.append({"archived": archived, "projectSlug": slug})
                            else:
                                note_failure(archived, z_parts + [slug], err_code(exc), str(exc), slug)
                        finally:
                            if probe_fd is not None:
                                os.close(probe_fd)
            finally:
                os.close(zone_fd)

        assert_root_fd(root_fd, root_identity, root_real)

        return {
            "ok": True,
            "vaultRootReal": root_real,
            "rootDev": root_dev,
            "rootIno": root_ino,
            "verified": verified,
            "unverifiedKeys": unverified_keys,
            "unverifiedSubtrees": unverified_subtrees,
            "enumeratedZones": enumerated_zones,
            "confirmedAbsentProjects": confirmed_absent_projects,
            "enumeratedSubtrees": enumerated_subtrees,
            "scanErrors": scan_errors,
        }
    except RootDriftError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}
    finally:
        pool.shutdown()
        os.close(root_fd)


def handle_scan_projects(req):
    """Confined descriptor-relative scan of PROJECT.md charters for safe --project selector resolution."""
    assert_platform_supported()
    root_real = req["vaultRoot"]
    expected_dev = req.get("expectedRootDev")
    expected_ino = req.get("expectedRootIno")
    projects_dir = req["projectsDir"]
    archive_dir = req["archiveDir"]
    include_archived = bool(req.get("includeArchived", False))
    test_hooks = req.get("testHooks") or {}

    proj_parts = split_zone_components(projects_dir)
    arch_parts = split_zone_components(archive_dir)
    if not proj_parts or not arch_parts:
        return {"ok": False, "code": "invalid_zone", "message": "invalid configured projectsDir or archiveDir"}

    try:
        root_fd, root_identity, root_dev, root_ino = open_pinned_root(
            root_real, expected_dev, expected_ino, test_hooks=test_hooks
        )
    except RootDriftError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}
    except OSError as exc:
        if (
            exc.errno == errno.ENOENT
            and expected_dev is None
            and expected_ino is None
            and not os.path.islink(root_real)
        ):
            return {"ok": True, "vaultRootReal": root_real, "rootDev": None, "rootIno": None, "projects": []}
        return {"ok": False, "code": err_code(exc), "message": str(exc)}

    projects = []
    try:
        hook_move_root = test_hooks.get("renameRootAfterOpen")
        if isinstance(hook_move_root, dict) and hook_move_root.get("from") and hook_move_root.get("to"):
            os.rename(hook_move_root["from"], hook_move_root["to"])

        assert_root_fd(root_fd, root_identity, root_real)

        zones = [(False, proj_parts)]
        if include_archived:
            zones.append((True, arch_parts))

        for archived, z_parts in zones:
            selected = selected_slugs(req, z_parts)
            if selected == []:
                continue
            zone_fd = None
            try:
                zone_fd, z_err = open_dir_chain_verified(root_fd, root_identity, root_real, z_parts, selected is not None)
                if z_err == "ENOENT":
                    assert_root_fd(root_fd, root_identity, root_real)
                    continue
            except OSError as exc:
                assert_root_fd(root_fd, root_identity, root_real)
                return {"ok": False, "code": err_code(exc), "message": str(exc)}

            try:
                z_verr = verify_dir_fd(root_fd, root_identity, root_real, z_parts, zone_fd)
                if z_verr is not None:
                    return {"ok": False, "code": z_verr[0], "message": z_verr[1]}
                raw_slugs = sorted(os.listdir(zone_fd)) if selected is None else selected
                z_verr_after = verify_dir_fd(root_fd, root_identity, root_real, z_parts, zone_fd)
                if z_verr_after is not None:
                    return {"ok": False, "code": z_verr_after[0], "message": z_verr_after[1]}
                for slug in raw_slugs:
                    if not validate_segment(slug):
                        continue
                    try:
                        est = os.lstat(slug, dir_fd=zone_fd)
                    except OSError:
                        assert_root_fd(root_fd, root_identity, root_real)
                        continue
                    if not stat.S_ISDIR(est.st_mode) or stat.S_ISLNK(est.st_mode):
                        continue
                    proj_fd = None
                    charter_fd = None
                    try:
                        proj_fd = os.open(slug, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=zone_fd)
                        if verify_dir_fd(root_fd, root_identity, root_real, z_parts + [slug], proj_fd) is not None:
                            continue
                        charter_fd = os.open("PROJECT.md", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=proj_fd)
                        rel_parts = z_parts + [slug, "PROJECT.md"]
                        st1, verr = verify_leaf_fd(root_fd, root_identity, root_real, rel_parts, charter_fd)
                        if verr is not None:
                            continue
                        raw_bytes = read_all_nonblocking(charter_fd)
                        st2, verr2 = verify_leaf_fd(root_fd, root_identity, root_real, rel_parts, charter_fd)
                        if verr2 is not None or not stat_stable(st1, st2):
                            continue
                        projects.append(
                            {
                                "slug": slug,
                                "archived": archived,
                                "rawCharter": raw_bytes.decode("utf-8", errors="replace"),
                            }
                        )
                    except OSError:
                        assert_root_fd(root_fd, root_identity, root_real)
                        continue
                    finally:
                        if charter_fd is not None:
                            os.close(charter_fd)
                        if proj_fd is not None:
                            os.close(proj_fd)
            finally:
                os.close(zone_fd)

        assert_root_fd(root_fd, root_identity, root_real)

        return {
            "ok": True,
            "vaultRootReal": root_real,
            "rootDev": root_dev,
            "rootIno": root_ino,
            "projects": projects,
        }
    except RootDriftError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}
    finally:
        os.close(root_fd)


def read_single_under_root(root_fd, root_identity, root_real, item, include_raw_base64=False):
    z_parts = split_zone_components(item.get("zoneDir", ""))
    slug = item.get("projectSlug", "")
    fname = item.get("filename", "")
    if not z_parts or not validate_segment(slug) or not validate_segment(fname):
        return {"ok": False, "code": "invalid_path", "message": "invalid relative path component"}

    rel_parts = z_parts + [slug, "decisions", fname]
    dir_fd = None
    leaf_fd = None
    try:
        dir_fd = open_dir_chain(root_fd, z_parts + [slug, "decisions"])
        leaf_fd = os.open(fname, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)

        hook = item.get("testHookRenameAncestor")
        if isinstance(hook, dict) and hook.get("from") and hook.get("to"):
            os.rename(hook["from"], hook["to"])

        st1, verr = verify_leaf_fd(root_fd, root_identity, root_real, rel_parts, leaf_fd)
        if verr is not None:
            code, msg = verr
            return {"ok": False, "code": code, "message": msg}

        raw_bytes = read_all_nonblocking(leaf_fd)
        st2, verr2 = verify_leaf_fd(root_fd, root_identity, root_real, rel_parts, leaf_fd)
        if verr2 is not None:
            code, msg = verr2
            return {"ok": False, "code": code, "message": msg}
        if not stat_stable(st1, st2):
            return {"ok": False, "code": "file_mutated_during_read", "message": "file metadata changed while reading"}

        digest = hashlib.sha256(raw_bytes).hexdigest()
        text = raw_bytes.decode("utf-8", errors="replace")
        res = {
            "ok": True,
            "sha256": digest,
            "content": text,
            "canonicalPath": os.path.join(root_real, *rel_parts),
        }
        if include_raw_base64:
            res["contentBase64"] = base64.b64encode(raw_bytes).decode("ascii")
        res.update(stat_dict(st2))
        return res
    except OSError as exc:
        assert_root_fd(root_fd, root_identity, root_real)
        return {"ok": False, "code": err_code(exc), "message": str(exc)}
    finally:
        if leaf_fd is not None:
            os.close(leaf_fd)
        if dir_fd is not None:
            os.close(dir_fd)


def handle_read_batch(req):
    assert_platform_supported()
    root_real = req["vaultRoot"]
    expected_dev = req.get("expectedRootDev")
    expected_ino = req.get("expectedRootIno")
    include_raw_base64 = bool(req.get("includeRawBase64", False))
    items = req.get("items") or []
    try:
        root_fd, root_identity, root_dev, root_ino = open_pinned_root(root_real, expected_dev, expected_ino)
    except RootDriftError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}
    except OSError as exc:
        return {"ok": False, "code": err_code(exc), "message": str(exc)}

    try:
        results = [
            read_single_under_root(
                root_fd,
                root_identity,
                root_real,
                item,
                include_raw_base64=include_raw_base64,
            )
            for item in items
        ]
        assert_root_fd(root_fd, root_identity, root_real)
        return {
            "ok": True,
            "vaultRootReal": root_real,
            "rootDev": root_dev,
            "rootIno": root_ino,
            "results": results,
        }
    except RootDriftError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}
    finally:
        os.close(root_fd)


def read_in_order(items, read, at_once):
    """Reads up to `at_once` files side by side and gives their results in the order of `items`, never holding more
    than that many. On a network mount each file costs several trips to the server."""
    with ThreadPoolExecutor(at_once) as pool:
        waiting = deque()
        for item in items:
            if len(waiting) == at_once:
                yield waiting.popleft().result()
            waiting.append(pool.submit(read, item))
        while waiting:
            yield waiting.popleft().result()


def handle_read_stream(req):
    """Streams one NDJSON line per verified file so Python never holds a whole vault in memory."""
    assert_platform_supported()
    root_real = req["vaultRoot"]
    expected_dev = req.get("expectedRootDev")
    expected_ino = req.get("expectedRootIno")
    include_raw_base64 = bool(req.get("includeRawBase64", False))
    items = req.get("items") or []
    try:
        root_fd, root_identity, root_dev, root_ino = open_pinned_root(root_real, expected_dev, expected_ino)
    except RootDriftError as exc:
        sys.stdout.write(json.dumps({"type": "done", "ok": False, "code": exc.code, "message": str(exc)}) + "\n")
        sys.stdout.flush()
        return 0
    except OSError as exc:
        sys.stdout.write(json.dumps({"type": "done", "ok": False, "code": err_code(exc), "message": str(exc)}) + "\n")
        sys.stdout.flush()
        return 0

    try:
        def read(item):
            return read_single_under_root(
                root_fd, root_identity, root_real, item, include_raw_base64=include_raw_base64
            )

        for idx, res in enumerate(read_in_order(items, read, req["readConcurrency"])):
            sys.stdout.write(json.dumps({"type": "item", "index": idx, "result": res}) + "\n")
            sys.stdout.flush()
            del res
        assert_root_fd(root_fd, root_identity, root_real)
        sys.stdout.write(
            json.dumps(
                {
                    "type": "done",
                    "ok": True,
                    "vaultRootReal": root_real,
                    "rootDev": root_dev,
                    "rootIno": root_ino,
                }
            )
            + "\n"
        )
        sys.stdout.flush()
        return 0
    except RootDriftError as exc:
        sys.stdout.write(json.dumps({"type": "done", "ok": False, "code": exc.code, "message": str(exc)}) + "\n")
        sys.stdout.flush()
        return 0
    finally:
        os.close(root_fd)


def handle_lease_shared(lock_path):
    try:
        fd = os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as exc:
        sys.stdout.write(json.dumps({"ok": False, "code": err_code(exc), "message": str(exc)}) + "\n")
        sys.stdout.flush()
        return 1
    try:
        fcntl.flock(fd, fcntl.LOCK_SH)
        sys.stdout.write(json.dumps({"ok": True}) + "\n")
        sys.stdout.flush()
        sys.stdin.read(1)
        return 0
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)


def handle_try_reclaim(req):
    lock_path = req["lockPath"]
    files = req.get("files") or []
    try:
        fd = os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return {"ok": True, "reclaimed": True}
        return {"ok": False, "code": err_code(exc), "message": str(exc)}

    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"ok": True, "reclaimed": False}
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                return {"ok": True, "reclaimed": False}
            return {"ok": False, "code": err_code(exc), "message": str(exc)}

        for p in files:
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass
        try:
            os.unlink(lock_path)
        except FileNotFoundError:
            pass
        return {"ok": True, "reclaimed": True}
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("missing helper action\n")
        return 2
    action = sys.argv[1]
    if action == "lease-shared":
        if len(sys.argv) < 3:
            sys.stderr.write("missing lock path\n")
            return 2
        return handle_lease_shared(sys.argv[2])

    raw = sys.stdin.read()
    try:
        req = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as exc:
        sys.stdout.write(json.dumps({"ok": False, "code": "invalid_json", "message": str(exc)}) + "\n")
        return 1

    try:
        if action == "scan":
            resp = handle_scan(req)
        elif action == "scan-projects":
            resp = handle_scan_projects(req)
        elif action == "read-batch":
            resp = handle_read_batch(req)
        elif action == "read-stream":
            return handle_read_stream(req)
        elif action == "try-reclaim":
            resp = handle_try_reclaim(req)
        else:
            resp = {"ok": False, "code": "unknown_action", "message": f"unknown action: {action}"}
    except OSError as exc:
        resp = {"ok": False, "code": err_code(exc), "message": str(exc)}

    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
