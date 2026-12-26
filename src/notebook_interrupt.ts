const SIGINT = 2;

/** What Ctrl-C does on a terminal: SIGINT to Python and to every process of
 * its group, so that what a shell command started ends too. The host signals
 * one process at a time; Python comes first, or a command that ends early
 * lets the cell's next line run. */
export function interruptGroup(
  host: {
    killProcess(pid: number, signal: number): number;
    listProcesses(): { pid: number; pgid: number; state: string }[];
  },
  leader: number,
): void {
  host.killProcess(leader, SIGINT);
  const processes = host.listProcesses();
  const group = processes.find((process) => process.pid === leader)?.pgid;
  for (const { pid, pgid, state } of processes) {
    if (pid !== leader && pgid === group && state !== "exited") {
      host.killProcess(pid, SIGINT);
    }
  }
}
