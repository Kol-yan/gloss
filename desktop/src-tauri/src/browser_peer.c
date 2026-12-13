/*
 * Peer identity shim for the macOS desktop app.
 *
 * Read-only access to the kernel's process and socket tables through libproc.
 * Nothing here signals, attaches to, reads the memory of, or spawns a process.
 * Every loop is bounded: a fixed number of processes, descriptors per process
 * and socket queries per call. Anything unexpected returns -1, so the Rust
 * caller fails closed and reports no browser.
 */

#include <arpa/inet.h>
#include <libproc.h>
#include <netinet/in.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define GLOSS_PEER_MAX_PIDS 4096
#define GLOSS_PEER_MAX_FDS 4096
#define GLOSS_PEER_MAX_SOCKET_QUERIES 65536

/* Mirrors `ProcessInfo` in browser_peer.rs. Keep the layout in sync. */
struct gloss_peer_process_info {
    int32_t ppid;
    uint32_t uid;
    uint64_t started_at_us;
};

/*
 * Whether one socket is the far end of the connection between our endpoint
 * (local) and the client endpoint (peer). The far end has the same two
 * endpoints with both sides swapped: its local endpoint is our peer and its
 * foreign endpoint is our local one. Addresses are in network byte order, ports
 * in host byte order.
 */
static int is_mirror_socket(const struct socket_fdinfo *info, uint32_t local_addr, uint16_t local_port, uint32_t peer_addr, uint16_t peer_port) {
    const struct socket_info *sock = &info->psi;
    const struct in_sockinfo *inet;

    if (sock->soi_kind != SOCKINFO_TCP || sock->soi_family != AF_INET) {
        return 0;
    }
    if (sock->soi_proto.pri_tcp.tcpsi_state != TSI_S_ESTABLISHED) {
        return 0;
    }
    inet = &sock->soi_proto.pri_tcp.tcpsi_ini;
    if ((inet->insi_vflag & INI_IPV4) == 0) {
        return 0;
    }
    return inet->insi_laddr.ina_46.i46a_addr4.s_addr == peer_addr
        && (uint16_t)inet->insi_lport == htons(peer_port)
        && inet->insi_faddr.ina_46.i46a_addr4.s_addr == local_addr
        && (uint16_t)inet->insi_fport == htons(local_port);
}

/*
 * Lists the processes of the effective user that hold a TCP socket which
 * mirrors the connection (local_addr:local_port, peer_addr:peer_port). Writes
 * up to `capacity` distinct pids into `pids` and returns how many matched.
 * Returns 0 when none matched, and -1 on any error or when a limit was hit.
 */
int gloss_peer_tcp_owners(uint32_t local_addr, uint16_t local_port, uint32_t peer_addr, uint16_t peer_port, int32_t *pids, size_t capacity) {
    const size_t pid_bytes_cap = sizeof(pid_t) * GLOSS_PEER_MAX_PIDS;
    const size_t fd_bytes_cap = sizeof(struct proc_fdinfo) * GLOSS_PEER_MAX_FDS;
    pid_t *all = NULL;
    struct proc_fdinfo *fds = NULL;
    size_t pid_count;
    size_t queries = 0;
    int listed;
    int matches = 0;
    int result = -1;
    size_t i;

    if (pids == NULL && capacity > 0) {
        return -1;
    }
    all = malloc(pid_bytes_cap);
    fds = malloc(fd_bytes_cap);
    if (all == NULL || fds == NULL) {
        goto done;
    }

    listed = proc_listpids(PROC_UID_ONLY, (uint32_t)geteuid(), all, (int)pid_bytes_cap);
    if (listed <= 0 || (size_t)listed >= pid_bytes_cap) {
        goto done;
    }
    pid_count = (size_t)listed / sizeof(pid_t);

    for (i = 0; i < pid_count; i++) {
        pid_t pid = all[i];
        int listed_fds;
        size_t fd_count;
        size_t j;
        int owns = 0;

        if (pid <= 0) {
            continue;
        }
        listed_fds = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, (int)fd_bytes_cap);
        if (listed_fds <= 0) {
            continue; /* exited meanwhile, or not readable */
        }
        if ((size_t)listed_fds >= fd_bytes_cap) {
            goto done; /* too many descriptors to check completely */
        }
        fd_count = (size_t)listed_fds / sizeof(struct proc_fdinfo);

        for (j = 0; j < fd_count && !owns; j++) {
            struct socket_fdinfo info;
            int got;

            if (fds[j].proc_fdtype != PROX_FDTYPE_SOCKET) {
                continue;
            }
            if (++queries > GLOSS_PEER_MAX_SOCKET_QUERIES) {
                goto done;
            }
            got = proc_pidfdinfo(pid, fds[j].proc_fd, PROC_PIDFDSOCKETINFO, &info, (int)sizeof info);
            if (got != (int)sizeof info) {
                continue;
            }
            owns = is_mirror_socket(&info, local_addr, local_port, peer_addr, peer_port);
        }

        if (owns) {
            if ((size_t)matches < capacity) {
                pids[matches] = (int32_t)pid;
            }
            matches++;
        }
    }
    result = matches;

done:
    free(all);
    free(fds);
    return result;
}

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
