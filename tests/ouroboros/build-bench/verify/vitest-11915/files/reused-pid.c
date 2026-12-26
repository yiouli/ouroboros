// Preloaded into vitest and all it starts. The environment cannot hand out a chosen pid, so kill() does the next best
// thing: the file $REUSED_PID says "<ended pid> <new pid>", and a signal for the ended pid goes to the new process, as it
// would had the system given that process the ended one's pid. Every kill is written to $REUSED_PID.log.
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>

int kill(pid_t pid, int sig) {
  const char *path = getenv("REUSED_PID");
  if (path) {
    char log[4096];
    snprintf(log, sizeof log, "%s.log", path);
    FILE *f = fopen(log, "a");
    if (f) { fprintf(f, "%d %d\n", pid, sig); fclose(f); }
    int ended, now;
    if ((f = fopen(path, "r"))) {
      if (fscanf(f, "%d %d", &ended, &now) == 2 && pid == ended) pid = now;
      fclose(f);
    }
  }
  return syscall(SYS_kill, pid, sig);
}
