export const FILE_TOOLS = Object.freeze(['list_project_files', 'read_project_file', 'create_deliverable', 'write_project_file',
  'read_project_files', 'search_project_files', 'edit_project_file']);
export const FILE_WRITE_TOOLS = Object.freeze(['create_deliverable', 'write_project_file', 'edit_project_file']);
export const PERMISSION_PRESETS = Object.freeze({
  read_only: Object.freeze({ sandbox: 'read_only', approval: 'on_request', reviewer: 'user' }),
  workspace_write: Object.freeze({ sandbox: 'workspace_write', approval: 'on_request', reviewer: 'user' }),
  auto_review: Object.freeze({ sandbox: 'workspace_write', approval: 'on_request', reviewer: 'auto_review' }),
  danger_full_access: Object.freeze({ sandbox: 'danger_full_access', approval: 'never', reviewer: 'user' }),
});
export const PERMISSION_LABELS = Object.freeze({
  read_only: '只读', workspace_write: '项目文件夹自动', auto_review: '智能把关', danger_full_access: '完全访问',
});

export function employeePolicy(input = {}, current = {}) {
  const sandbox = input.sandbox ?? current.sandbox ?? 'workspace_write';
  const same = sandbox === current.sandbox;
  const approval = input.approval ?? (same && current.approval || (sandbox === 'danger_full_access' ? 'never' : 'on_request'));
  const reviewer = input.reviewer ?? (same && current.reviewer || 'user');
  if (!Object.values(PERMISSION_PRESETS).some(p => p.sandbox === sandbox && p.approval === approval && p.reviewer === reviewer))
    throw new TypeError('Invalid employee permissions');
  return { sandbox, approval, reviewer };
}

export function permissionPreset(input) {
  const policy = employeePolicy(input);
  return policy.reviewer === 'auto_review' ? 'auto_review' : policy.sandbox;
}

export function projectPolicy(input = {}, current = {}) {
  const sandboxLimit = input.sandboxLimit ?? current.sandboxLimit ?? 'inherit';
  const allowAutoReview = input.allowAutoReview ?? current.allowAutoReview ?? true;
  if (!['inherit', 'read_only', 'workspace_write'].includes(sandboxLimit) || typeof allowAutoReview !== 'boolean')
    throw new TypeError('Invalid project permissions');
  return { sandboxLimit, allowAutoReview };
}

export function limitEmployeePolicy(employee, project) {
  const policy = employeePolicy(employee);
  if (!project) return policy;
  const { sandboxLimit, allowAutoReview } = projectPolicy(project);
  if (sandboxLimit === 'read_only') return { ...PERMISSION_PRESETS.read_only };
  if ((sandboxLimit === 'workspace_write' && policy.sandbox === 'danger_full_access') ||
      (!allowAutoReview && policy.reviewer === 'auto_review')) return { ...PERMISSION_PRESETS.workspace_write };
  return policy;
}

// Read legacy fields only at the SQLite and portable backup boundaries.
export function migratePermission(row, companyMode) {
  if (row.sandbox !== undefined) return employeePolicy(row);
  const old = row.permissionLevel ?? companyMode;
  if (old === undefined) return employeePolicy();
  const key = { read_only: 'read_only', ask: 'workspace_write', smart_review: 'auto_review', full_access: 'danger_full_access',
    auto_collaborate: 'auto_review', confirm_write: 'read_only', strict_audit: 'read_only' }[old];
  if (!Object.hasOwn(PERMISSION_PRESETS, key)) throw new TypeError('Invalid legacy permissions');
  return { ...PERMISSION_PRESETS[key] };
}

export function migrateProjectPolicy(row) {
  if (row.sandboxLimit !== undefined || row.permissionMode === undefined || row.permissionMode === 'inherit') return projectPolicy(row);
  switch (row.permissionMode) {
    case 'read_only': case 'ask': case 'confirm_write': case 'strict_audit':
      return { sandboxLimit: 'read_only', allowAutoReview: false };
    case 'smart_review': case 'auto_collaborate':
      return { sandboxLimit: 'workspace_write', allowAutoReview: true };
    default: throw new TypeError('Invalid legacy project permissions');
  }
}
