// The sandbox provider interface, version 1: everything sproutd does to confine one app's worker (or a data helper's supervisor) lives behind
// the table below, and src/native-host.cpp reaches it only through that table. C ABI: no C++ type crosses it, so a provider can be a separate
// object later (an .so named by absolute path, checked for `version` and `size` as SproutModuleV1 is). Two providers exist: the open default
// (src/sandbox-open.h, `sandbox open` in the config: rlimits only) and the hardened one (src/sandbox-hardened.h), which a build compiles in
// through SPROUTD_PROVIDER_HEADER (src/native-host.cpp); a build without it has the open provider alone.
//
// Where a provider runs. sproutd is one daemon that makes a fork server and a frontend (the HTTP side) once, and the fork server then forks every
// worker from the prepared runtime template: workers are NEVER exec'd (that is the density model), so every hook below runs inside one of three
// processes that already exist, or in a child that was just forked from the fork server and has not yet run a line of app code:
//
//   daemon      the second pass of `serve` (the daemon has re-exec'd itself with an empty environment), before the fork server exists. It still holds
//               whatever capabilities the unit gave it. Hooks: host_check (both passes), host_start.
//   fork server forked from the daemon after host_start; keeps the capabilities the frontend drops. Hooks: spawn_fork, worker_kill, worker_reaped,
//               purge. State a provider built in host_start (a cgroup root, a uid base) is in this process because it was made before the fork.
//   child       a fork of the fork server: a worker or a data-helper supervisor. Hooks: child_prepare, child_spool, child_identity, child_restrict, in
//               that order, between the fork and the first line of tenant code. A hook that fails makes the child _exit(125): one app fails closed.
//   frontend    no capabilities, one thread per event loop. Hooks: worker_group, sample, host_memory (reads only).
//
// A provider holds no secret and starts no thread: every worker is a copy of the fork server, so what is in the provider's memory is in every
// worker's memory (src/sandbox-provider.h is the contract; the clean-template check of `main` runs after host_start too).
//
// Isolation levels (src/isolation.h) are computed by the engine from the facts host_start returns, never from what the config asked for. A host
// that pins `isolation full` refuses to start unless the provider reports every fact `full` needs: with no provider, or one that reports less,
// the pin refuses.
#ifndef SPROUT_SANDBOX_PROVIDER_H
#define SPROUT_SANDBOX_PROVIDER_H
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif

#define SPROUT_SANDBOX_VERSION 1u

// What a hook is being asked about: an app's worker, or the supervisor that runs one data-exec helper (admin `data-exec`).
#define SPROUT_SANDBOX_WORKER 0
#define SPROUT_SANDBOX_DATA_SUPERVISOR 1

// The longest group token (a cgroup directory) worker_group hands the frontend; /proc/PID/cgroup is read through a 1 KiB buffer, so no longer path
// was ever accepted.
#define SPROUT_SANDBOX_GROUP_MAX 1024
#define SPROUT_SANDBOX_ASSETS_DIR_MAX 4200

// What the engine offers the provider (a table the engine owns, valid for the life of the process). Every function returns quickly and touches
// engine state only through the engine's own rules.
typedef struct {
  uint32_t version, size;
  // Is PATH exactly STATE/ID of a valid app id under the fork server's state root? WHAT names the action for the refusal line on stderr. RESOLVE
  // non-zero also opens the id under the root's descriptor (fork server only); zero is the text rule alone, for a child that closed every
  // descriptor. Returns 1 when it is, 0 (and a line on stderr) when not.
  int (*state_ok)(const char* path, const char* what, int resolve);
  // The app id of a state path (the text rule). Returns 1 and writes the id (NUL-terminated, at most CAP bytes), or 0.
  int (*state_id)(const char* state, char* id, size_t cap);
  // Drop every capability and the ambient set of this process. Returns 0, or -1.
  int (*drop_capabilities)(void);
} SproutSandboxHostV1;

// What the config says, copied from the engine when the daemon starts. Strings are borrowed for the call: a provider that keeps one copies it.
typedef struct {
  uint32_t version, size;
  const SproutSandboxHostV1* host;
  int serve;             // 1 for `serve CONFIG`; 0 for the benchmark layout (flags on the command line, no config)
  int dynamic_template;  // 1 when workers are forked from the dynamic template (the only mode that starts per-app workers)
  int final_pass;        // 1 in the second pass (the one whose output is served), 0 in the first; notices print only when 1
  int want_cgroup;       // `cgroup on` or --cgroup
  int disk_quota;        // `disk-quota`: 0 off, 1 on, 2 required
  long uid_base;         // `uids BASE` or --uid-base, -1 for none (every worker keeps the daemon's uid)
  long ship_gid;         // the ship group's gid (config ship-group), -1 for none
  long app_cpu_percent;  // cpu.max of a worker as a percent of one core, 0 for none
  long max_apps;         // the highest slot count, so the uid range BASE..BASE+max_apps is known
  const char* state_root;    // the config's `state`, "" in the benchmark layout
  const char* assets_views;  // the config's `assets-views` directory, "" for off
  long rlimit_cpu_s;   // `rlimit-cpu SECONDS` (the open provider's backstop on a worker's total CPU time; 0 for none), -1 when the config did not say
  long rlimit_data_mb; // `rlimit-data MB` (the open provider's fixed allowance above an app's memory limit), -1 when the config did not say
} SproutSandboxConfig;

// What this host can give its workers, probed in host_start while the daemon still holds its capabilities. The engine turns it into the level
// (src/isolation.h) and the isolation report. Never what the config asked for.
typedef struct {
  uint32_t version, size;
  int uid;           // per-app uids are configured and the process holds what switching to them takes
  int landlock_abi;  // 0 when Landlock is unavailable
  int seccomp;       // the kernel has seccomp filters
  int cgroup;        // a delegated cgroup v2 subtree was found, made ready, and `cgroup on` is in effect
  int quota;         // kernel disk quotas are enforced on the state filesystem and the config asked for them
  int unconfined;    // the open default provider: no Landlock, no seccomp, one uid; the level reads `shared-uid` and `missing=` lists the gaps (src/isolation.h)
} SproutSandboxFacts;

// One spawn, for spawn_fork. kind WORKER: a worker of app slot INDEX. kind DATA_SUPERVISOR: the supervisor of a data-exec helper for slot INDEX.
typedef struct {
  uint32_t version, size;
  int kind;
  long index;       // the app's slot
  long memory;      // memory.max for a worker's cgroup (bytes)
  long nested_cpu;  // design 048: -1 the flat layout, else the app group's cpu.max in percent of one core
  int extra_copy;   // design 048: this worker is an extra copy of the app, not its primary
} SproutSandboxSpawn;

// What a child hook sees. Filled by the engine; child_prepare writes assets_view and assets_dir.
typedef struct {
  uint32_t version, size;
  int kind;
  long index;                // the app's slot
  long tenant;               // the slot whose uid the child takes (a canary's app); equals index otherwise
  long ship;                 // the ship gid the spawn message carried, -1 for none
  const char* id;            // the app id (a data supervisor)
  const char* state;         // STATE/ID
  const char* module;        // the template module: a read grant
  const char* slot_module;   // this app's module: a read grant
  int spool_on;              // the app captures files into a spool beside its state
  const char* spool;         // STATE/ID.ltx, when spool_on
  pid_t child;               // a data supervisor's helper (child_restrict)
  int assets_view;           // out of child_prepare: a descriptor on the app's assets view, -1 for none
  char assets_dir[SPROUT_SANDBOX_ASSETS_DIR_MAX];  // out of child_prepare: its path, "" for none
} SproutSandboxChild;

// What worker_group reads for one worker's group.
typedef struct {
  char path[SPROUT_SANDBOX_GROUP_MAX];  // the worker's own group (a cgroup directory), the token sample takes
  int nested;                            // the group is a leaf of the app's own group (design 048 layout)
} SproutSandboxGroup;

// One sample of a worker's group (a gauge and two counters); memory.current is required, the rest degrade to zero.
typedef struct {
  uint64_t cur, peak, cpu_us, oom;
} SproutSandboxSample;

// The host's memory as the copies policy reads it: used bytes (-1 when the provider has no limit to measure against) and the nearest limit, in bytes
// (0 for none). The engine falls back to the machine's own reading when used < 0 or both limits are 0.
typedef struct {
  double used, high, max;
} SproutSandboxHostMemory;

typedef struct {
  uint32_t version, size;
  const char* name;

  // 1. daemon, BOTH passes, right after the config is read and before anything else is made. Config checks that need no privilege and make
  //    nothing: today `disk-quota required` refuses when quotas are not enforced on the state filesystem, and the second pass notes whether they
  //    are (final_pass). Nonzero refuses to start: the value is the exit status, and the provider has printed why.
  int (*host_check)(const SproutSandboxConfig*);

  // 2. daemon, second pass only, the template is prepared and the fork server is not yet forked; capabilities still held. Makes what workers will
  //    be placed in (today: the delegated cgroup's host/ leaf and its controllers), probes the facts, and keeps whatever the fork server and the
  //    frontend will need (both are forked after this). Nonzero refuses to start (the provider has printed why). May not start a thread or leave
  //    a descriptor open.
  int (*host_start)(const SproutSandboxConfig*, SproutSandboxFacts*);

  // 3. fork server, per spawn, in place of fork(): make whatever the new process must be born into, fork, and in the parent record it. Returns the
  //    child's pid in the parent, 0 in the child (the child is then in whatever group the provider chose), -1 when this spawn fails closed (the
  //    provider has undone what it made; the engine says "unavailable"). Workers are forked from the fork server, never exec'd.
  pid_t (*spawn_fork)(const SproutSandboxSpawn*);

  // 4-7. child, in this order, between the fork and the first line of tenant code. All run as the daemon's user unless the previous hook changed
  //    that. A nonzero return ends the child with status 125; the provider has printed its reason.
  //    child_prepare:  open what the child will be given by descriptor while it is still the host user (today the app's assets view).
  int (*child_prepare)(SproutSandboxChild*);
  //    child_spool:    make the app's spool directory (STATE/ID.ltx) and give it to the app's uid and the ship group. Runs only when spool_on.
  int (*child_spool)(SproutSandboxChild*);
  //    child_identity: become the app's own identity (today: uid, gid, no supplementary groups, no capabilities; a tree left by an earlier uid is
  //                    re-owned first). Secrets are already loaded; after this the child can no longer read them. For a data supervisor, drop the
  //                    capabilities even where there is no per-app uid.
  int (*child_identity)(SproutSandboxChild*);
  //    child_restrict: install the last restrictions and seal them (today: Landlock, no_new_privs, seccomp; for a data supervisor, its own
  //                    seccomp). Nothing after this hook may loosen what it set. Closes assets_view.
  int (*child_restrict)(SproutSandboxChild*);

  // 8. fork server: end the worker PID by means the engine does not have (today cgroup.kill, which needs no capability for another uid).
  //    Returns 1 when the provider signalled something, else 0; the engine then also kill()s PID.
  int (*worker_kill)(pid_t pid);

  // 9. fork server: PID of KIND was reaped; drop what the provider kept for it and remove what it made (an empty cgroup).
  void (*worker_reaped)(int kind, pid_t pid);

  // 10. fork server: delete the app's state tree at STATE/ID (the engine has run state_ok on PATH): its state directory, spool (with the
  //    shipper's deleted-marker), logs and stored versions, as the owner of each tree. Returns 0 or -1.
  int (*purge)(const char* path);

  // 11. frontend: the group worker PID runs in. Returns 0 and fills OUT, or -1 for "none" (no verdict). INDEX is the app's slot.
  int (*worker_group)(pid_t pid, long index, SproutSandboxGroup* out);

  // 12. frontend: one sample of the group worker_group named. Returns 0, or -1 when it cannot be read (the engine asks worker_group again).
  int (*sample)(const char* group, SproutSandboxSample* out);

  // 13. frontend: the host's memory, for the copies policy. Fills OUT (see SproutSandboxHostMemory).
  void (*host_memory)(SproutSandboxHostMemory* out);
} SproutSandboxV1;

#ifdef __cplusplus
}
#endif
#endif
