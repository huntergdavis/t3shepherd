export const approvalsRole = "Approvals";
export const isApprovalsRole = (role) => role?.toLowerCase() === approvalsRole.toLowerCase();
// The single registered approver is an Approvals binding or, per the owner decision on registered VP
// per-request approvals, a VP binding. Either needs approval authority, and only one may hold it.
export const registeredApprover = (binding) =>
  (isApprovalsRole(binding.role) || binding.role?.toLowerCase() === "vp") && binding.approvalAuthority === 1;
export const isWorkerRole = (role) => /^(worker|writer|researcher|reviewer( [12])?)$/i.test(role);
export const isApprovalTarget = (role) => role.toLowerCase() === "coordinator" || isWorkerRole(role);
