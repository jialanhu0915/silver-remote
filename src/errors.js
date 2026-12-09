// Errors that carry the process exit code the CLI should report.
//
// Exit codes: 0 success, 1 runtime failure (config, WSL, ssh, no channel),
// 2 usage error. Remote exit codes are passed through unchanged by `exec`.

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export class UsageError extends CliError {
  constructor(message) {
    super(message, 2);
    this.name = "UsageError";
  }
}
