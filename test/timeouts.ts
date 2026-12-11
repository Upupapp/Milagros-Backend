/**
 * Time limit for a child process a test starts (a fresh server, a script, a restart on the same store). Such a child
 * loads the whole app, which tsx compiles first; on a busy machine (the pre-push gate beside other work) that can take
 * tens of seconds. The limit is only there to stop a hung child, so it is generous: a tight one fails a good run.
 */
export const CHILD_TIMEOUT_MS = 180_000;
