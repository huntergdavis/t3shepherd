export function delegatedApprovalParent(thread) {
  const lineage = thread?.lineage;
  const parent = lineage?.parentThreadId;
  if (lineage?.relationshipToParent === "subagent" && typeof parent === "string" &&
      parent.length > 0 && parent.length <= 256 && parent.trim() === parent && parent !== thread.id) return parent;
  return null;
}

export function approvalTargetBinding(bindings, project, thread, parent = null) {
  const direct = bindings.filter(binding => binding.thread === thread);
  if (!parent) return direct.length === 1 && direct[0].project === project ? direct[0] : null;
  if (direct.length) return null;
  const parents = bindings.filter(binding => binding.thread === parent);
  if (parents.length !== 1 || parents[0].project !== project) return null;
  const role = parents[0].role.toLowerCase();
  if (role === "coordinator" || role === "vp")
    return { role: role === "coordinator" ? "worker" : role };
  return null;
}
