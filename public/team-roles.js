export const approvalsRole = "Approvals";
export const isApprovalsRole = (role) => role?.toLowerCase() === approvalsRole.toLowerCase();
export const registeredApprover = (binding) => isApprovalsRole(binding.role) && binding.approvalAuthority === 1;
export const isWorkerRole = (role) => /^(worker|writer|researcher|reviewer( [12])?)$/i.test(role);
export const isApprovalTarget = (role) => role.toLowerCase() === "coordinator" || isWorkerRole(role);
