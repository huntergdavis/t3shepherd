// Install as a configured build service's ExecStopPost, with journal stdout.
// Systemd supplies these fields for the main process, including signal exits.
const { SERVICE_RESULT: result, EXIT_CODE: code, EXIT_STATUS: status } = process.env;
if (/^[a-z-]{1,32}$/.test(result ?? "") &&
    ((code === "exited" && /^\d{1,3}$/.test(status ?? "")) ||
      (["killed", "dumped"].includes(code) && /^[A-Z0-9+_-]{1,16}$/.test(status ?? "")))) {
  console.log(JSON.stringify({ type: "completion-build-exit-v1", result, code, status }));
}
