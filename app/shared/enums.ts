export const EMAILS = {
  PROD_APPROVED: 'prod-approved',
  CREATE_INTEGRATION_APPLIED: 'create-integration-applied',
  UPDATE_INTEGRATION_APPLIED: 'update-integration-applied',
  DELETE_INTEGRATION_SUBMITTED: 'delete-integration-submitted',
  TEAM_MEMBER_ADDED: 'team-member-added',
  TEAM_MEMBER_DELETED_ADMINS: 'team-member-deleted-admins',
  TEAM_MEMBER_DELETED_USER_REMOVED: 'team-member-deleted-user-removed',
  ORGANIZATION_TEAM_NOTIFICATION: 'organization-team-notification',
  TEAM_DELETED: 'team-deleted',
  REQUEST_LIMIT_EXCEEDED: 'request-limit-exceeded',
  CREATE_TEAM_API_ACCOUNT_APPROVED: 'create-team-api-account-approved',
  DELETE_TEAM_API_ACCOUNT_SUBMITTED: 'delete-team-api-account-submitted',
  DELETE_INACTIVE_IDIR_USER: 'delete-inactive-idir-users',
  REMOVE_INACTIVE_IDIR_USER_FROM_TEAM: 'remove-inactive-idir-user-from-team',
  RESTORE_INTEGRATION: 'restore-integration',
  RESTORE_TEAM_API_ACCOUNT: 'restore-team-api-account',
  ORPHAN_INTEGRATION: 'orphan-integration',
  DISABLE_BCSC_IDP: 'disable-bcsc-idp',
  KEYCLOAK_VULNERABILITY_REPORT: 'keycloak-vulnerability-report',
};

export const REQUEST_TYPES = {
  INTEGRATION: 'integration',
  ROLE: 'role',
  CLIENT_SECRET: 'client-secret',
  COMPOSITE_ROLE: 'composite-role',
};

export const ACTION_TYPES = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
};
