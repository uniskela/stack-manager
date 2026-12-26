export type AuditAction =
  | 'wud.connection_saved'
  | 'wud.connection_removed'
  | 'wud.portainer_connection_saved'
  | 'wud.portainer_connection_removed'
  | 'wud.portainer_identity_refreshed'
  | 'wud.stack_binding_updated'
  | 'wud.reconciliation_rules_saved'
  | 'wud.pilot_approved'
  | 'wud.pilot_applied'
  | 'wud.pilot_stopped'
  | 'wud.pilot_rolled_back'
  | 'wud.pull_request_created'
  | 'wud.pull_request_merged'
  | 'wud.pull_request_rebased'
  | 'wud.pull_request_superseded'
  | 'wud.image_update_checked'
  | 'deployment.routing_evaluated'
  | 'deployment.stack_skipped'
  | 'deployment.automatic_requested'
  | 'deployment.binding_created'
  | 'deployment.binding_updated'
  | 'deployment.destination_validated'
  | 'deployment.binding_disabled'
  | 'deployment.binding_removed'
  | 'deployment.secret_rotated'
  | 'deployment.requested'
  | 'deployment.accepted'
  | 'deployment.rejected'
  | 'deployment.unknown'
  | 'auth.setup'
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.logout'
  | 'auth.password_changed'
  | 'auth.password_change_failed'
  | 'auth.git_identity_updated'
  | 'workspace.create'
  | 'workspace.update'
  | 'credential.create'
  | 'credential.update'
  | 'credential.replace_secret'
  | 'credential.delete'
  | 'repository.create'
  | 'repository.update'
  | 'repository.test'
  | 'repository.sync_requested'
  | 'repository.sync'
  | 'repository.delete'
  | 'stack.create'
  | 'stack.update'
  | 'stack.delete'
  | 'draft.save'
  | 'draft.discard'
  | 'git.commit'
  | 'git.push'
  | 'git.push_rejected'
  | 'git.commit_validation_overridden';

export interface AuditEvent {
  id: string;
  createdAt: Date;
  actorUserId: string | null;
  workspaceId: string | null;
  action: AuditAction;
  outcome: 'success' | 'failure';
  entityType: string | null;
  entityId: string | null;
  meta: Record<string, unknown>;
}
