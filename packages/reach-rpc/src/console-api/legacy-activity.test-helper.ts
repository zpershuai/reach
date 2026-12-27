/** Build the pre-diagnostics activity schema in disposable upgrade fixtures. */
export const legacyActivity = `ALTER TABLE oauth_tokens DROP COLUMN subject_id;
ALTER TABLE client_principals DROP COLUMN all_engines_default;
DROP INDEX activity_diagnostic_id_ts;
DROP INDEX activity_parent_id_ts;
DROP INDEX activity_operation_ref_ts;
ALTER TABLE activity DROP COLUMN diagnostic_id;
ALTER TABLE activity DROP COLUMN parent_id;
ALTER TABLE activity DROP COLUMN operation_ref;
ALTER TABLE activity DROP COLUMN hop_ref;
ALTER TABLE activity DROP COLUMN diagnostic_stage;
ALTER TABLE activity DROP COLUMN observation;
ALTER TABLE activity DROP COLUMN execution;
ALTER TABLE activity DROP COLUMN next_action;`;
