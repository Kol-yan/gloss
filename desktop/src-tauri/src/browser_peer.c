/*
 * Peer identity shim for the macOS desktop app.
 *
 * Read-only access to the kernel's process table through libproc.
 * Nothing here signals, attaches to, reads the memory of, or spawns a process.
 * Anything unexpected returns -1, so the Rust caller fails closed and reports
 * no browser.
 */

#include <libproc.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/types.h>

/* Mirrors `ProcessInfo` in browser_peer.rs. Keep the layout in sync. */
struct gloss_peer_process_info {
    int32_t ppid;
    uint32_t uid;
    uint64_t started_at_us;
};

/* Fills `info` for one live process and returns 0, or returns -1. */
int gloss_peer_process_info(int32_t pid, struct gloss_peer_process_info *info) {
    struct proc_bsdinfo bsd;
    int size;

    if (pid <= 0 || info == NULL) {
        return -1;
    }
    size = proc_pidinfo((pid_t)pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof bsd);
    if (size != (int)sizeof bsd || bsd.pbi_pid != (uint32_t)pid) {
        return -1;
    }
    info->ppid = (int32_t)bsd.pbi_ppid;
    info->uid = (uint32_t)bsd.pbi_uid;
    info->started_at_us = (uint64_t)bsd.pbi_start_tvsec * 1000000u + (uint64_t)bsd.pbi_start_tvusec;
    return 0;
}

/*
 * Copies the executable path of one process into `buffer` as a NUL-terminated
 * string and returns its length. Returns -1 when the process is gone or the
 * path does not fit in `capacity` bytes including the terminator.
 */
int gloss_peer_process_path(int32_t pid, char *buffer, size_t capacity) {
    char path[PROC_PIDPATHINFO_MAXSIZE];
    int listed;
    size_t length;

    if (pid <= 0 || buffer == NULL || capacity == 0) {
        return -1;
    }
    listed = proc_pidpath((pid_t)pid, path, sizeof path);
    if (listed <= 0) {
        return -1;
    }
    path[sizeof path - 1] = '\0';
    length = strlen(path);
    if (length >= capacity) {
        return -1;
    }
    memcpy(buffer, path, length + 1);
    return (int)length;
}
