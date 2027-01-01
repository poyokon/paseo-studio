import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
  down(db: DatabaseSync): void;
}

export const STUDIO_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_studio_core",
    up(db) {
      db.exec(`
        CREATE TABLE spaces (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          authority_host_id TEXT NOT NULL,
          isolation_mode TEXT NOT NULL CHECK (isolation_mode IN ('logical', 'dedicated_host')),
          default_profile TEXT NOT NULL CHECK (default_profile IN ('solo_autonomous', 'team_governed', 'fast_hotfix')),
          created_at TEXT NOT NULL
        );

        CREATE TABLE authorization_grants (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          resource_ref TEXT NOT NULL,
          actions_json TEXT NOT NULL,
          auth_version INTEGER NOT NULL CHECK (auth_version >= 1),
          expires_at TEXT NOT NULL,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_auth_grants_lookup
          ON authorization_grants (space_id, principal_id, resource_ref, revoked_at);

        CREATE TABLE projects (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          title TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('project', 'fast_hotfix')),
          phase TEXT NOT NULL CHECK (phase IN ('plan_design', 'executing', 'paused', 'completed', 'archived')),
          latest_revision_id TEXT,
          execution_baseline_revision_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
        );

        CREATE TABLE project_documents (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('overview', 'architecture', 'adr', 'lint_contract', 'acceptance')),
          version INTEGER NOT NULL CHECK (version >= 1),
          status TEXT NOT NULL CHECK (status IN ('draft', 'reviewing', 'frozen', 'superseded')),
          content TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          last_exported_content_hash TEXT,
          expected_git_base_sha TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id, version),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE project_revisions (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
          revision_kind TEXT NOT NULL CHECK (revision_kind IN ('initial', 'editorial', 'normative')),
          doc_manifest_json TEXT NOT NULL,
          task_tree_json TEXT NOT NULL,
          policy_json TEXT NOT NULL,
          frozen_by TEXT NOT NULL,
          frozen_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, project_id, revision_seq),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE milestones (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          title TEXT NOT NULL,
          execution_baseline_revision_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('planned', 'active', 'verifying', 'awaiting_decision', 'delivered', 'blocked', 'paused')),
          integration_branches_json TEXT NOT NULL DEFAULT '{}',
          preview_refs_json TEXT NOT NULL DEFAULT '{}',
          preview_manifest_hash TEXT,
          total_rework_count INTEGER NOT NULL DEFAULT 0,
          max_total_rework INTEGER NOT NULL DEFAULT 6,
          last_progress_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, project_id, seq),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE issues (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          milestone_id TEXT NOT NULL,
          title TEXT NOT NULL,
          execution_baseline_revision_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'implementing', 'guardrails', 'verifying', 'merged_to_milestone', 'escalated', 'blocked')),
          worktree_refs_json TEXT NOT NULL DEFAULT '{}',
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, milestone_id) REFERENCES milestones(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE execution_runs (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          milestone_id TEXT NOT NULL,
          issue_id TEXT,
          execution_baseline_revision_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          target_key TEXT NOT NULL,
          attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
          request_id TEXT NOT NULL,
          fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
          external_action_key TEXT,
          commit_sha_by_repo_json TEXT NOT NULL DEFAULT '{}',
          candidate_manifest_hash TEXT,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'external_unknown', 'aborted')),
          started_at TEXT NOT NULL,
          ended_at TEXT,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, request_id),
          UNIQUE (space_id, execution_baseline_revision_id, target_key, stage, attempt_no),
          FOREIGN KEY (space_id, milestone_id) REFERENCES milestones(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE verification_artifacts (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          execution_baseline_revision_id TEXT NOT NULL,
          commit_sha_by_repo_json TEXT NOT NULL,
          candidate_manifest_hash TEXT NOT NULL,
          kind TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed', 'unverified')),
          exit_code INTEGER,
          executed_test_count INTEGER NOT NULL DEFAULT 0,
          assertion_delta INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          raw_log_hash TEXT NOT NULL,
          evidence_summary TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, run_id) REFERENCES execution_runs(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE decision_briefs (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          milestone_id TEXT NOT NULL,
          execution_baseline_revision_id TEXT NOT NULL,
          candidate_manifest_hash TEXT NOT NULL,
          trigger TEXT NOT NULL,
          authority_user_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'decided', 'superseded')),
          payload_json TEXT NOT NULL,
          user_decision_json TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, milestone_id) REFERENCES milestones(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE studio_jobs (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'aborted')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, request_id),
          FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
        );
      `);
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS studio_jobs;
        DROP TABLE IF EXISTS decision_briefs;
        DROP TABLE IF EXISTS verification_artifacts;
        DROP TABLE IF EXISTS execution_runs;
        DROP TABLE IF EXISTS issues;
        DROP TABLE IF EXISTS milestones;
        DROP TABLE IF EXISTS project_revisions;
        DROP TABLE IF EXISTS project_documents;
        DROP TABLE IF EXISTS projects;
        DROP TABLE IF EXISTS authorization_grants;
        DROP TABLE IF EXISTS spaces;
      `);
    },
  },
  {
    version: 2,
    name: "m1_spaces_bots_and_governance",
    up(db) {
      db.exec(`
        CREATE TABLE space_policies (
          space_id TEXT PRIMARY KEY,
          authority_policy_json TEXT NOT NULL,
          sod_policy_json TEXT NOT NULL,
          quota_json TEXT NOT NULL,
          paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
          fault_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
        );

        CREATE TABLE bot_identities (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          name TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('orchestrator', 'specialist')),
          role_template_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          thinking_option_id TEXT NOT NULL,
          project_scope_json TEXT NOT NULL,
          memory_namespace TEXT NOT NULL,
          tool_policy_json TEXT NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
        );

        CREATE TABLE bot_memories (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          memory_namespace TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          topic TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );
        CREATE INDEX idx_bot_memories_ns
          ON bot_memories (space_id, memory_namespace, updated_at);

        CREATE TABLE bot_threads (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          project_id TEXT,
          title TEXT NOT NULL,
          adopted_from_thread_id TEXT,
          pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
          status TEXT NOT NULL CHECK (status IN ('active', 'handed_off', 'archived')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE bot_messages (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          sender_kind TEXT NOT NULL CHECK (sender_kind IN ('human', 'bot', 'system')),
          sender_id TEXT NOT NULL,
          body TEXT NOT NULL,
          card_json TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, thread_id) REFERENCES bot_threads(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE project_handoffs (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          active_thread_id TEXT NOT NULL,
          previous_thread_ids_json TEXT NOT NULL,
          readonly_context_summary TEXT NOT NULL,
          auth_version_bound INTEGER NOT NULL CHECK (auth_version_bound >= 1),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, project_id, bot_id),
          FOREIGN KEY (space_id, bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE bot_delegations (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          from_bot_id TEXT NOT NULL,
          to_bot_id TEXT NOT NULL,
          project_id TEXT,
          title TEXT NOT NULL,
          instructions TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'canceled')),
          receipt_summary TEXT,
          request_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, request_id),
          FOREIGN KEY (space_id, from_bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE,
          FOREIGN KEY (space_id, to_bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE bot_routines (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          name TEXT NOT NULL,
          schedule_expr TEXT NOT NULL,
          prompt TEXT NOT NULL,
          read_only INTEGER NOT NULL DEFAULT 1 CHECK (read_only = 1),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          last_run_at TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE sod_action_ledger (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          subject_key TEXT NOT NULL,
          role_kind TEXT NOT NULL CHECK (role_kind IN ('author', 'reviewer', 'releaser')),
          bot_id TEXT NOT NULL,
          human_principal_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );
        CREATE INDEX idx_sod_ledger_subject
          ON sod_action_ledger (space_id, subject_key, role_kind);

        CREATE TABLE tool_approval_audit (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          human_principal_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          resource_ref TEXT NOT NULL,
          action TEXT NOT NULL,
          decision TEXT NOT NULL CHECK (decision IN ('allowed', 'denied', 'requires_human_approval')),
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, bot_id) REFERENCES bot_identities(space_id, id) ON DELETE CASCADE
        );
      `);
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS tool_approval_audit;
        DROP TABLE IF EXISTS sod_action_ledger;
        DROP TABLE IF EXISTS bot_routines;
        DROP TABLE IF EXISTS bot_delegations;
        DROP TABLE IF EXISTS project_handoffs;
        DROP TABLE IF EXISTS bot_messages;
        DROP TABLE IF EXISTS bot_threads;
        DROP TABLE IF EXISTS bot_memories;
        DROP TABLE IF EXISTS bot_identities;
        DROP TABLE IF EXISTS space_policies;
      `);
    },
  },
  {
    version: 3,
    name: "m2_projects_docs_revisions",
    up(db) {
      db.exec(`
        CREATE TABLE project_repo_bindings (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          repo_slug TEXT NOT NULL,
          local_path TEXT NOT NULL,
          default_branch TEXT NOT NULL DEFAULT 'main',
          delivery_adapter TEXT NOT NULL CHECK (delivery_adapter IN ('direct_merge', 'github_pr', 'gitea_pr')),
          export_docs_enabled INTEGER NOT NULL DEFAULT 0 CHECK (export_docs_enabled IN (0, 1)),
          export_docs_path TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE project_doc_draft_proposals (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          doc_kind TEXT NOT NULL CHECK (doc_kind IN ('overview', 'architecture', 'adr', 'lint_contract', 'acceptance')),
          source TEXT NOT NULL CHECK (source IN ('repo_drift', 'design_learning', 'human')),
          source_ref TEXT NOT NULL,
          proposed_content TEXT NOT NULL,
          proposed_content_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE project_cross_checks (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          target_doc_manifest_hash TEXT NOT NULL,
          reviewer_a_model TEXT NOT NULL,
          reviewer_b_model TEXT NOT NULL,
          dual_model_verified INTEGER NOT NULL CHECK (dual_model_verified IN (0, 1)),
          findings_json TEXT NOT NULL,
          decision_brief_id TEXT,
          verdict TEXT NOT NULL CHECK (verdict IN ('ready_to_freeze', 'needs_revision')),
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );
      `);
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS project_cross_checks;
        DROP TABLE IF EXISTS project_doc_draft_proposals;
        DROP TABLE IF EXISTS project_repo_bindings;
      `);
    },
  },
  {
    version: 4,
    name: "m4_observability_schedules_worktrees",
    up(db) {
      db.exec(`
        CREATE TABLE observability_events (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('telemetry', 'crash', 'log_summary', 'local_script')),
          severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
          fingerprint TEXT NOT NULL,
          occurrence_count INTEGER NOT NULL DEFAULT 1,
          linked_milestone_id TEXT,
          linked_commit_sha TEXT,
          readonly_diagnosis TEXT NOT NULL,
          suggested_decision_brief_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('open', 'triaged', 'resolved', 'ignored')),
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          UNIQUE (space_id, project_id, fingerprint),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );

        CREATE TABLE studio_schedules (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('host_readonly', 'studio_script')),
          name TEXT NOT NULL,
          cron_expr TEXT NOT NULL,
          timezone TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          failure_threshold INTEGER NOT NULL DEFAULT 2 CHECK (failure_threshold >= 1),
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          alert_active INTEGER NOT NULL DEFAULT 0 CHECK (alert_active IN (0, 1)),
          last_status TEXT NOT NULL DEFAULT 'never_run',
          last_run_at TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
        );

        CREATE TABLE workspace_worktrees (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          repo_binding_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          branch_name TEXT NOT NULL,
          path TEXT NOT NULL,
          disk_bytes INTEGER NOT NULL DEFAULT 0,
          dirty INTEGER NOT NULL DEFAULT 0 CHECK (dirty IN (0, 1)),
          merged INTEGER NOT NULL DEFAULT 0 CHECK (merged IN (0, 1)),
          active_preview INTEGER NOT NULL DEFAULT 0 CHECK (active_preview IN (0, 1)),
          status TEXT NOT NULL CHECK (status IN ('active', 'cleaned')),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );
      `);
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS workspace_worktrees;
        DROP TABLE IF EXISTS studio_schedules;
        DROP TABLE IF EXISTS observability_events;
      `);
    },
  },
  {
    version: 5,
    name: "m5_personal_tools_ledger_and_design",
    up(db) {
      db.exec(`
        CREATE TABLE studio_todos (
          id TEXT PRIMARY KEY,
          space_scope TEXT NOT NULL,
          title TEXT NOT NULL,
          linked_project_id TEXT,
          linked_issue_id TEXT,
          assignee_bot_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('open', 'done', 'closed')),
          delete_token TEXT,
          delete_token_expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_studio_todos_scope ON studio_todos (space_scope, status);

        CREATE TABLE prompt_bookmarks (
          id TEXT NOT NULL,
          space_scope TEXT NOT NULL,
          label TEXT NOT NULL,
          prompt_text TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_scope, id)
        );

        CREATE TABLE session_outlines (
          id TEXT NOT NULL,
          space_scope TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          chapters_json TEXT NOT NULL,
          notes_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_scope, id),
          UNIQUE (space_scope, thread_id)
        );

        CREATE TABLE token_ledger (
          id TEXT PRIMARY KEY,
          space_scope TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          turn_key TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          recorded_at TEXT NOT NULL,
          UNIQUE (space_scope, turn_key)
        );

        CREATE TABLE model_fingerprints (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          baseline_signature TEXT,
          observed_signature TEXT,
          status TEXT NOT NULL CHECK (status IN ('unknown', 'matched', 'drifted')),
          probed_at TEXT NOT NULL
        );

        CREATE TABLE design_assets (
          id TEXT NOT NULL,
          space_scope TEXT NOT NULL,
          title TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('scan', 'image', 'rule')),
          rules_json TEXT NOT NULL,
          adopted_project_id TEXT,
          adopted_proposal_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('raw', 'reviewed', 'adopted', 'reverted')),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_scope, id)
        );

        CREATE TABLE insight_analyses (
          id TEXT PRIMARY KEY,
          space_scope TEXT NOT NULL,
          target_dir TEXT NOT NULL,
          summary TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
          created_at TEXT NOT NULL
        );
      `);
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS insight_analyses;
        DROP TABLE IF EXISTS design_assets;
        DROP TABLE IF EXISTS model_fingerprints;
        DROP TABLE IF EXISTS token_ledger;
        DROP TABLE IF EXISTS session_outlines;
        DROP TABLE IF EXISTS prompt_bookmarks;
        DROP TABLE IF EXISTS studio_todos;
      `);
    },
  },
  {
    version: 6,
    name: "real_execution_persistence",
    up(db) {
      db.exec(`
        CREATE TABLE real_execution_state (
          run_id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          milestone_id TEXT NOT NULL,
          repo_binding_id TEXT NOT NULL,
          worktree_id TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          branch_name TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          candidate_sha TEXT,
          candidate_manifest_hash TEXT,
          fencing_token INTEGER NOT NULL,
          agent_id TEXT,
          provider TEXT NOT NULL,
          stage TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
          changed_files_json TEXT NOT NULL DEFAULT '[]',
          preview_url TEXT,
          preview_port INTEGER,
          brief_id TEXT,
          passed_artifacts INTEGER NOT NULL DEFAULT 0,
          failed_artifacts INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, run_id),
          FOREIGN KEY (space_id, run_id) REFERENCES execution_runs(space_id, id) ON DELETE CASCADE
        );
      `);
    },
    down(db) {
      db.exec("DROP TABLE IF EXISTS real_execution_state;");
    },
  },
  {
    version: 7,
    name: "bot_thread_sessions",
    up(db) {
      db.exec(`
        CREATE TABLE bot_thread_sessions (
          thread_id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          paseo_agent_id TEXT,
          turn_status TEXT NOT NULL CHECK (turn_status IN ('idle', 'running', 'failed')),
          last_error TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, thread_id),
          FOREIGN KEY (space_id, thread_id) REFERENCES bot_threads(space_id, id) ON DELETE CASCADE
        );
      `);
    },
    down(db) {
      db.exec("DROP TABLE IF EXISTS bot_thread_sessions;");
    },
  },
  {
    version: 8,
    name: "bot_proposal_source",
    up(db) { updateProposalSources(db, true); },
    down(db) { updateProposalSources(db, false); },
  },
  {
    version: 9,
    name: "thread_tasks",
    up(db) {
      db.exec(`
        CREATE TABLE thread_tasks (
          space_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          delegation_id TEXT,
          run_id TEXT,
          steps_json TEXT NOT NULL,
          CHECK ((delegation_id IS NULL) <> (run_id IS NULL)),
          UNIQUE (space_id, delegation_id),
          UNIQUE (space_id, run_id),
          FOREIGN KEY (space_id, thread_id) REFERENCES bot_threads(space_id, id) ON DELETE CASCADE,
          FOREIGN KEY (space_id, delegation_id) REFERENCES bot_delegations(space_id, id) ON DELETE CASCADE,
          FOREIGN KEY (space_id, run_id) REFERENCES real_execution_state(space_id, run_id) ON DELETE CASCADE
        );
        CREATE INDEX tasks_by_thread ON thread_tasks(space_id, thread_id);
        CREATE TRIGGER delegation_step AFTER UPDATE OF status ON bot_delegations
        WHEN OLD.status <> NEW.status BEGIN
          UPDATE thread_tasks SET steps_json = json_insert(steps_json, '$[#]',
            json_object('stage', NEW.status, 'at', NEW.updated_at))
          WHERE space_id = NEW.space_id AND delegation_id = NEW.id;
        END;
        CREATE TRIGGER execution_step AFTER UPDATE OF stage ON real_execution_state
        WHEN OLD.stage <> NEW.stage BEGIN
          UPDATE thread_tasks SET steps_json = json_insert(steps_json, '$[#]',
            json_object('stage', NEW.stage, 'at', NEW.updated_at))
          WHERE space_id = NEW.space_id AND run_id = NEW.run_id;
        END;
      `);
    },
    down(db) {
      db.exec("DROP TRIGGER execution_step; DROP TRIGGER delegation_step; DROP TABLE thread_tasks;");
    },
  },
  {
    version: 10,
    name: "conversation_usage_and_worker_history",
    up(db) {
      db.exec(`CREATE TABLE thread_sessions (
        space_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        input_tokens INTEGER,
        cached_tokens INTEGER,
        output_tokens INTEGER,
        activity_json TEXT,
        PRIMARY KEY (space_id, thread_id, session_key),
        FOREIGN KEY (space_id, thread_id) REFERENCES bot_threads(space_id, id) ON DELETE CASCADE
      )`);
    },
    down(db) { db.exec("DROP TABLE thread_sessions"); },
  },
  {
    version: 11,
    name: "distinguish_call_from_session_usage",
    up(db) {
      // Older rows contain a last-call snapshot. Retain it for inspection only.
      db.exec("ALTER TABLE thread_sessions ADD COLUMN is_cumulative INTEGER NOT NULL DEFAULT 0 CHECK(is_cumulative IN (0,1))");
    },
    down(db) { db.exec("ALTER TABLE thread_sessions DROP COLUMN is_cumulative"); },
  },
];

// SQLite cannot alter a CHECK constraint in place. Preserve ids, content,
// hashes, review decisions and timestamps on upgrades and downgrades.
function updateProposalSources(db: DatabaseSync, includeBot: boolean) {
  const source = includeBot
    ? `CASE WHEN source = 'human' AND EXISTS (
         SELECT 1 FROM bot_threads t WHERE t.space_id = p.space_id
           AND t.project_id = p.project_id AND p.source_ref = 'bot-thread:' || t.id
       ) THEN 'bot' ELSE source END`
    : "CASE WHEN source = 'bot' THEN 'human' ELSE source END";
  db.exec(`
    CREATE TABLE proposals_next (
          id TEXT NOT NULL,
          space_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          doc_kind TEXT NOT NULL CHECK (doc_kind IN ('overview', 'architecture', 'adr', 'lint_contract', 'acceptance')),
          source TEXT NOT NULL CHECK (source IN ('repo_drift', 'design_learning', 'human'${includeBot ? ", 'bot'" : ""})),
          source_ref TEXT NOT NULL,
          proposed_content TEXT NOT NULL,
          proposed_content_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
          created_at TEXT NOT NULL,
          PRIMARY KEY (space_id, id),
          FOREIGN KEY (space_id, project_id) REFERENCES projects(space_id, id) ON DELETE CASCADE
        );
    INSERT INTO proposals_next
      SELECT id, space_id, project_id, doc_kind, ${source}, source_ref,
             proposed_content, proposed_content_hash, status, created_at
        FROM project_doc_draft_proposals p;
    DROP TABLE project_doc_draft_proposals;
    ALTER TABLE proposals_next RENAME TO project_doc_draft_proposals;
  `);
}

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
}

export function getSchemaVersion(db: DatabaseSync): number {
  ensureMigrationsTable(db);
  const row = db
    .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get() as { version: number };
  return Number(row.version ?? 0);
}

export function migrateUp(db: DatabaseSync, migrations: readonly Migration[] = STUDIO_MIGRATIONS): number {
  ensureMigrationsTable(db);
  const current = getSchemaVersion(db);
  const pending = migrations
    .filter((m) => m.version > current)
    .sort((a, b) => a.version - b.version);

  for (const migration of pending) {
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, new Date().toISOString());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return getSchemaVersion(db);
}

export function migrateDown(
  db: DatabaseSync,
  targetVersion: number,
  migrations: readonly Migration[] = STUDIO_MIGRATIONS,
): number {
  ensureMigrationsTable(db);
  const current = getSchemaVersion(db);
  const toRevert = migrations
    .filter((m) => m.version <= current && m.version > targetVersion)
    .sort((a, b) => b.version - a.version);

  for (const migration of toRevert) {
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.down(db);
      db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(migration.version);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return getSchemaVersion(db);
}
