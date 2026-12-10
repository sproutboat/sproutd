//! What the data helper does to itself before it reads a request (the same boundary sproutd puts on a worker, in
//! `sandbox-hardened.h`: `restrict_worker`, `restrict_syscalls`):
//!
//! * `no_new_privs`, and no capability (sproutd's fork server dropped them with the uid switch; this checks, and clears what is
//!   left);
//! * Landlock: the only file system the process can reach is the app's directory (all access but execute) and
//!   `/dev/urandom` for reading, and no TCP bind or connect; signals and abstract unix sockets are scoped to the process;
//! * a seccomp denylist: no new socket, no new process (a thread only), no `execve`, no way to reach another process (`ptrace`,
//!   `process_vm_*`, `process_madvise`, `pidfd_open`, `pidfd_getfd`, `pidfd_send_signal`, `kcmp`, the whole `kill` family), none
//!   of the kernel's attack surface a helper never needs (`io_uring`, `bpf`, `mount`, `unshare`, `setns`, `keyctl`,
//!   `userfaultfd`, `perf_event_open`...). It stays a denylist: an allowlist for Rust's runtime plus SQLite on two architectures
//!   needs a traced call set per architecture that has not been collected, and a missed call would be a helper that dies.
//!
//! Landlock scopes signals and abstract unix sockets only from ABI 6 (kernel 6.12). On an older kernel (ABI 4 or 5, the minimum)
//! that scoping is absent and the seccomp list above carries it: with no `socket` call and no `kill`, `tgkill`, `tkill`,
//! `rt_sigqueueinfo` or pidfd call there is neither an abstract socket to connect to nor a signal to send, to the app's own worker or
//! anything else of its uid. The residual risk there is a kernel call that does one of those things under another name; the
//! denylist is where it would be added.
//!
//! It fails closed: a kernel without Landlock ABI 4 or a filter that does not load means no helper (the agent answers
//! `storage-unavailable`). A debug build (tests on a machine without Landlock) honours `SPROUTD_DATA_HELPER_SANDBOX=none`;
//! a release build has no such switch.

use crate::safefs::Dir;

#[cfg(not(target_os = "linux"))]
pub fn confine(_app: Option<&Dir>) -> Result<(), String> {
    Ok(())
}

#[cfg(all(debug_assertions, target_os = "linux"))]
pub use linux::capabilities;
#[cfg(target_os = "linux")]
pub use linux::confine;

#[cfg(target_os = "linux")]
pub(super) mod linux {
    use super::Dir;
    use std::ffi::CString;

    const NR_LANDLOCK_CREATE_RULESET: libc::c_long = 444;
    const NR_LANDLOCK_ADD_RULE: libc::c_long = 445;
    const NR_LANDLOCK_RESTRICT_SELF: libc::c_long = 446;
    const CREATE_RULESET_VERSION: u32 = 1;
    const RULE_PATH_BENEATH: libc::c_int = 1;

    const FS_EXECUTE: u64 = 1 << 0;
    const FS_READ_FILE: u64 = 1 << 2;
    const FS_REFER: u64 = 1 << 13;
    const FS_TRUNCATE: u64 = 1 << 14;
    const FS_IOCTL_DEV: u64 = 1 << 15;
    const NET_BIND_TCP: u64 = 1 << 0;
    const NET_CONNECT_TCP: u64 = 1 << 1;
    const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1 << 0;
    const SCOPE_SIGNAL: u64 = 1 << 1;

    #[repr(C)]
    struct RulesetAttr {
        handled_access_fs: u64,
        handled_access_net: u64,
        scoped: u64,
    }

    /// The effective, permitted and inheritable capability sets of this process, as 64-bit masks (tests).
    #[cfg(debug_assertions)]
    pub fn capabilities() -> (u64, u64, u64) {
        #[repr(C)]
        struct Header {
            version: u32,
            pid: i32,
        }
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Data {
            effective: u32,
            permitted: u32,
            inheritable: u32,
        }
        let mut header = Header { version: 0x2008_0522, pid: 0 };
        let mut data = [Data { effective: 0, permitted: 0, inheritable: 0 }; 2];
        unsafe { libc::syscall(libc::SYS_capget, &mut header as *mut Header, data.as_mut_ptr()) };
        let join = |lo: u32, hi: u32| u64::from(lo) | (u64::from(hi) << 32);
        (
            join(data[0].effective, data[1].effective),
            join(data[0].permitted, data[1].permitted),
            join(data[0].inheritable, data[1].inheritable),
        )
    }

    #[repr(C, packed)]
    struct PathBeneath {
        allowed_access: u64,
        parent_fd: i32,
    }

    fn landlock(app: Option<&Dir>) -> Result<(), String> {
        let abi = unsafe { libc::syscall(NR_LANDLOCK_CREATE_RULESET, std::ptr::null::<u8>(), 0usize, CREATE_RULESET_VERSION) };
        if abi < 4 {
            return Err(format!("Landlock ABI 4 or later is required (the kernel has {abi})"));
        }
        let mut fs = (1u64 << 13) - 1;
        if abi >= 2 {
            fs |= FS_REFER;
        }
        if abi >= 3 {
            fs |= FS_TRUNCATE;
        }
        if abi >= 5 {
            fs |= FS_IOCTL_DEV;
        }
        let mut attr = RulesetAttr { handled_access_fs: fs, handled_access_net: NET_BIND_TCP | NET_CONNECT_TCP, scoped: 0 };
        let size = if abi >= 6 {
            attr.scoped = SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL;
            std::mem::size_of::<RulesetAttr>()
        } else {
            16
        };
        let ruleset = unsafe { libc::syscall(NR_LANDLOCK_CREATE_RULESET, &attr as *const RulesetAttr, size, 0u32) };
        if ruleset < 0 {
            return Err(format!("landlock_create_ruleset: {}", std::io::Error::last_os_error()));
        }
        let ruleset = ruleset as i32;
        let allow = |fd: i32, access: u64| -> Result<(), String> {
            let rule = PathBeneath { allowed_access: access & fs, parent_fd: fd };
            if unsafe { libc::syscall(NR_LANDLOCK_ADD_RULE, ruleset, RULE_PATH_BENEATH, &rule as *const PathBeneath, 0u32) } != 0 {
                return Err(format!("landlock_add_rule: {}", std::io::Error::last_os_error()));
            }
            Ok(())
        };
        if let Some(dir) = app {
            allow(dir.raw(), fs & !FS_EXECUTE)?;
        }
        // SQLite and the temp names read the system's randomness here.
        let urandom = CString::new("/dev/urandom").map_err(|e| e.to_string())?;
        let fd = unsafe { libc::open(urandom.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if fd >= 0 {
            let r = allow(fd, FS_READ_FILE);
            unsafe { libc::close(fd) };
            r?;
        }
        let done = unsafe { libc::syscall(NR_LANDLOCK_RESTRICT_SELF, ruleset, 0u32) };
        unsafe { libc::close(ruleset) };
        if done != 0 {
            return Err(format!("landlock_restrict_self: {}", std::io::Error::last_os_error()));
        }
        Ok(())
    }

    /// No capability left, in any set. Clears what the process still has and checks it took.
    fn no_capabilities() -> Result<(), String> {
        #[repr(C)]
        struct Header {
            version: u32,
            pid: i32,
        }
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Data {
            effective: u32,
            permitted: u32,
            inheritable: u32,
        }
        let mut header = Header { version: 0x2008_0522, pid: 0 };
        let mut data = [Data { effective: 0, permitted: 0, inheritable: 0 }; 2];
        let cleared = [Data { effective: 0, permitted: 0, inheritable: 0 }; 2];
        unsafe {
            libc::prctl(libc::PR_CAP_AMBIENT, libc::PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
            if libc::syscall(libc::SYS_capset, &mut header as *mut Header, cleared.as_ptr()) != 0 {
                return Err(format!("capset: {}", std::io::Error::last_os_error()));
            }
            let mut check = Header { version: 0x2008_0522, pid: 0 };
            if libc::syscall(libc::SYS_capget, &mut check as *mut Header, data.as_mut_ptr()) != 0 {
                return Err(format!("capget: {}", std::io::Error::last_os_error()));
            }
        }
        if data.iter().any(|d| d.effective != 0 || d.permitted != 0 || d.inheritable != 0) {
            return Err("the process still has capabilities".into());
        }
        Ok(())
    }

    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xc000_00b7;

    fn stmt(code: u16, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt: 0, jf: 0, k }
    }
    fn jump(code: u16, k: u32, jt: u8, jf: u8) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }

    /// The syscalls the helper is refused, with the errno it gets.
    pub(super) fn denied() -> Vec<(libc::c_long, i32)> {
        let eperm = libc::EPERM;
        #[allow(unused_mut)] // only the x86-64 list grows below
        let mut v: Vec<(libc::c_long, i32)> = vec![
            (libc::SYS_socket, eperm),
            (libc::SYS_socketpair, eperm),
            (libc::SYS_clone3, libc::ENOSYS),
            (libc::SYS_execve, eperm),
            (libc::SYS_execveat, eperm),
            (libc::SYS_ptrace, eperm),
            (libc::SYS_process_vm_readv, eperm),
            (libc::SYS_process_vm_writev, eperm),
            (libc::SYS_process_madvise, eperm),
            (libc::SYS_pidfd_open, eperm),
            (libc::SYS_pidfd_getfd, eperm),
            (libc::SYS_pidfd_send_signal, eperm),
            (libc::SYS_kcmp, eperm),
            (libc::SYS_kill, eperm),
            (libc::SYS_tkill, eperm),
            (libc::SYS_tgkill, eperm),
            (libc::SYS_rt_sigqueueinfo, eperm),
            (libc::SYS_rt_tgsigqueueinfo, eperm),
            (libc::SYS_io_uring_setup, eperm),
            (libc::SYS_io_uring_enter, eperm),
            (libc::SYS_io_uring_register, eperm),
            (libc::SYS_bpf, eperm),
            (libc::SYS_userfaultfd, eperm),
            (libc::SYS_perf_event_open, eperm),
            (libc::SYS_keyctl, eperm),
            (libc::SYS_add_key, eperm),
            (libc::SYS_request_key, eperm),
            (libc::SYS_unshare, eperm),
            (libc::SYS_setns, eperm),
            (libc::SYS_mount, eperm),
            (libc::SYS_umount2, eperm),
            (libc::SYS_pivot_root, eperm),
            (libc::SYS_chroot, eperm),
            (libc::SYS_open_tree, eperm),
            (libc::SYS_move_mount, eperm),
            (libc::SYS_fsopen, eperm),
            (libc::SYS_fsmount, eperm),
            (libc::SYS_fspick, eperm),
            (libc::SYS_mount_setattr, eperm),
            (libc::SYS_kexec_load, eperm),
            (libc::SYS_init_module, eperm),
            (libc::SYS_finit_module, eperm),
            (libc::SYS_delete_module, eperm),
            (libc::SYS_reboot, eperm),
            (libc::SYS_swapon, eperm),
            (libc::SYS_swapoff, eperm),
            (libc::SYS_open_by_handle_at, eperm),
            (libc::SYS_name_to_handle_at, eperm),
            (libc::SYS_fanotify_init, eperm),
            (libc::SYS_personality, eperm),
            (libc::SYS_quotactl, eperm),
            (libc::SYS_acct, eperm),
            (libc::SYS_settimeofday, eperm),
            (libc::SYS_clock_settime, eperm),
            (libc::SYS_adjtimex, eperm),
        ];
        #[cfg(target_arch = "x86_64")]
        v.extend([(libc::SYS_fork, eperm), (libc::SYS_vfork, eperm), (libc::SYS_iopl, eperm), (libc::SYS_ioperm, eperm)]);
        v
    }

    fn seccomp() -> Result<(), String> {
        const LD_W_ABS: u16 = (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16;
        const JEQ: u16 = (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16;
        const JSET: u16 = (libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K) as u16;
        const RET: u16 = (libc::BPF_RET | libc::BPF_K) as u16;
        const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
        const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;
        const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
        // struct seccomp_data: nr at 0, arch at 4, args at 16.
        let (nr, arch, arg0) = (0u32, 4u32, 16u32);
        let mut f = vec![stmt(LD_W_ABS, arch), jump(JEQ, ARCH, 1, 0), stmt(RET, SECCOMP_RET_KILL_PROCESS), stmt(LD_W_ABS, nr)];
        #[cfg(target_arch = "x86_64")]
        {
            // The x32 ABI shares the numbers' space with a flag.
            f.push(jump((libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K) as u16, 0x4000_0000, 0, 1));
            f.push(stmt(RET, SECCOMP_RET_KILL_PROCESS));
        }
        // clone only for a thread: the flags are the low word of the first argument.
        f.push(jump(JEQ, libc::SYS_clone as u32, 0, 4));
        f.push(stmt(LD_W_ABS, arg0));
        f.push(jump(JSET, libc::CLONE_THREAD as u32, 1, 0));
        f.push(stmt(RET, SECCOMP_RET_ERRNO | libc::EPERM as u32));
        f.push(stmt(RET, SECCOMP_RET_ALLOW));
        for (call, errno) in denied() {
            f.push(jump(JEQ, call as u32, 0, 1));
            f.push(stmt(RET, SECCOMP_RET_ERRNO | errno as u32));
        }
        f.push(stmt(RET, SECCOMP_RET_ALLOW));
        let program = libc::sock_fprog { len: f.len() as u16, filter: f.as_mut_ptr() };
        if unsafe { libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program as *const libc::sock_fprog) } != 0 {
            return Err(format!("seccomp: {}", std::io::Error::last_os_error()));
        }
        Ok(())
    }

    pub fn confine(app: Option<&Dir>) -> Result<(), String> {
        #[cfg(debug_assertions)]
        if std::env::var("SPROUTD_DATA_HELPER_SANDBOX").as_deref() == Ok("none") {
            return Ok(());
        }
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(format!("no_new_privs: {}", std::io::Error::last_os_error()));
        }
        // No core file: the address space holds the tenant's database pages.
        let zero = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        unsafe { libc::setrlimit(libc::RLIMIT_CORE, &zero) };
        no_capabilities()?;
        landlock(app)?;
        seccomp()
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    #[test]
    fn the_denylist_covers_reaching_other_processes_and_the_kernel_surface() {
        let denied: Vec<libc::c_long> = super::linux::denied().into_iter().map(|(call, _)| call).collect();
        for (name, call) in [
            ("pidfd_getfd", libc::SYS_pidfd_getfd),
            ("pidfd_open", libc::SYS_pidfd_open),
            ("pidfd_send_signal", libc::SYS_pidfd_send_signal),
            ("kcmp", libc::SYS_kcmp),
            ("process_madvise", libc::SYS_process_madvise),
            ("process_vm_readv", libc::SYS_process_vm_readv),
            ("process_vm_writev", libc::SYS_process_vm_writev),
            ("ptrace", libc::SYS_ptrace),
            ("kill", libc::SYS_kill),
            ("tkill", libc::SYS_tkill),
            ("tgkill", libc::SYS_tgkill),
            ("rt_sigqueueinfo", libc::SYS_rt_sigqueueinfo),
            ("rt_tgsigqueueinfo", libc::SYS_rt_tgsigqueueinfo),
            ("bpf", libc::SYS_bpf),
            ("perf_event_open", libc::SYS_perf_event_open),
            ("userfaultfd", libc::SYS_userfaultfd),
            ("keyctl", libc::SYS_keyctl),
            ("add_key", libc::SYS_add_key),
            ("request_key", libc::SYS_request_key),
            ("mount", libc::SYS_mount),
            ("unshare", libc::SYS_unshare),
            ("setns", libc::SYS_setns),
        ] {
            assert!(denied.contains(&call), "{name} is not denied");
        }
        let mut seen = denied.clone();
        seen.sort_unstable();
        seen.dedup();
        assert_eq!(seen.len(), denied.len(), "a call listed twice");
    }
}
