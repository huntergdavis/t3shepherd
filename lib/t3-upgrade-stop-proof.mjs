// Evaluates the post-stop conjunction. Every condition must be positively proven;
// any probe error means the stop is not proven (fail closed).
export function stoppedByProof({ show, unitCgroupEmpty, holders, log = () => {} }) {
  try {
    const state = show("ActiveState");
    const pid = show("MainPID");
    return (state === "inactive" || state === "failed") && pid === "0" && unitCgroupEmpty() && holders() === 0;
  } catch (error) { log("stop proof error: " + error.message); return false; }
}
