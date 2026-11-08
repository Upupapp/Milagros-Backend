// Test-only preload (node --import): a line "SIGTERM" or "SIGINT" on stdin is delivered to the process's own signal
// handlers. Windows cannot send POSIX signals to a child process (kill() terminates it outright), so the graceful
// shutdown test drives src/server.ts's real handlers this way there; on POSIX it also sends a real SIGTERM.
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const line of chunk.split(/\r?\n/)) {
    const signal = line.trim();
    if (signal === 'SIGTERM' || signal === 'SIGINT') process.emit(signal, signal);
  }
});
