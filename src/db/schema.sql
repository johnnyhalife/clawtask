-- Clawtask SQLite Schema

PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

-- Config key-value store
CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Projects
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#3B82F6',
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Tags
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#3B82F6',
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Humans
CREATE TABLE IF NOT EXISTS humans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  displayName TEXT NOT NULL,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- External Systems
CREATE TABLE IF NOT EXISTS external_systems (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  apiKeyHash TEXT NOT NULL,
  apiKey TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Agents
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  openclawAgentId TEXT NOT NULL UNIQUE,
  displayName TEXT NOT NULL,
  apiKeyHash TEXT NOT NULL,
  apiKey TEXT NOT NULL DEFAULT '',
  probeStatus TEXT NOT NULL DEFAULT 'pending' CHECK (probeStatus IN ('pending', 'ok', 'error')),
  probeLastAt TEXT,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Tasks
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  issueId TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  status TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog', 'todo', 'in_progress', 'blocked', 'done', 'archived')),
  projectId TEXT REFERENCES projects(id) ON DELETE SET NULL,
  parentTaskId TEXT,
  assigneeId TEXT,
  assigneeType TEXT CHECK (assigneeType IN ('agent', 'human', NULL)),
  startDate TEXT,
  endDate TEXT,
  modelOverride TEXT,
  thinkingOverride TEXT,
  runtimeRevision INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Task tags (many-to-many)
CREATE TABLE IF NOT EXISTS task_tags (
  taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tagId TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (taskId, tagId)
);

-- Comments
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  authorId TEXT NOT NULL,
  authorType TEXT NOT NULL CHECK (authorType IN ('agent', 'human')),
  type TEXT NOT NULL DEFAULT 'message' CHECK (type IN ('message', 'thinking', 'tool')),
  content TEXT NOT NULL DEFAULT '',
  humanRequested INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Activity
CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY,
  taskId TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  actorId TEXT NOT NULL,
  actorType TEXT NOT NULL CHECK (actorType IN ('agent', 'human')),
  verb TEXT NOT NULL,
  humanRequested INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);
CREATE INDEX IF NOT EXISTS idx_tasks_projectId ON tasks(projectId);
CREATE INDEX IF NOT EXISTS idx_tasks_assigneeId ON tasks(assigneeId);
CREATE INDEX IF NOT EXISTS idx_tasks_parentTaskId ON tasks(parentTaskId);
CREATE INDEX IF NOT EXISTS idx_tasks_updatedAt ON tasks(updatedAt);
CREATE INDEX IF NOT EXISTS idx_comments_taskId ON comments(taskId);
CREATE INDEX IF NOT EXISTS idx_activity_taskId ON activity(taskId);
CREATE INDEX IF NOT EXISTS idx_activity_createdAt ON activity(createdAt);

-- Durable dispatch outbox. The stable id is also the gateway idempotency key.
CREATE TABLE IF NOT EXISTS task_dispatches (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agentId TEXT NOT NULL,
  sessionKey TEXT NOT NULL,
  commentId TEXT UNIQUE REFERENCES comments(id) ON DELETE RESTRICT,
  runId TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','submitting','running','recovery','completed','outcome_required')),
  runtimeSettings TEXT,
  runtimeSessionRevision TEXT,
  operatorApproved INTEGER NOT NULL DEFAULT 0 CHECK(operatorApproved IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  errorCode TEXT,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_owner ON task_dispatches(agentId)
  WHERE state IN ('submitting','running','recovery');
CREATE INDEX IF NOT EXISTS idx_dispatch_pending_task ON task_dispatches(taskId,seq) WHERE state='pending';

-- Local observations already received from agent.wait. Not Gateway receipts.
CREATE TABLE IF NOT EXISTS task_run_end_observations (
  dispatchId TEXT PRIMARY KEY REFERENCES task_dispatches(id) ON DELETE CASCADE,
  runId TEXT NOT NULL,
  agentId TEXT NOT NULL,
  sessionKey TEXT NOT NULL,
  sessionId TEXT NOT NULL,
  sessionRevision TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok','error')),
  startedAt INTEGER,
  endedAt INTEGER NOT NULL CHECK (endedAt > 0),
  observedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS task_sessions (
  taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  agentId TEXT NOT NULL,
  sessionKey TEXT NOT NULL,
  sessionId TEXT,
  creationPending INTEGER NOT NULL DEFAULT 0,
  cleanupPending INTEGER NOT NULL DEFAULT 0,
  cleanupAttempts INTEGER NOT NULL DEFAULT 0,
  errorCode TEXT
);

-- An immutable proposal is not a decision, terminal receipt, or dispatch.
CREATE TABLE IF NOT EXISTS task_approval_requests (
  id TEXT PRIMARY KEY,
  taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agentId TEXT NOT NULL,
  dispatchId TEXT NOT NULL UNIQUE REFERENCES task_dispatches(id) ON DELETE CASCADE,
  runId TEXT NOT NULL,
  sessionKey TEXT NOT NULL,
  sessionId TEXT NOT NULL,
  sessionRevision TEXT NOT NULL,
  action TEXT NOT NULL,
  scope TEXT NOT NULL,
  checkpointRef TEXT NOT NULL,
  checkpointCommit TEXT NOT NULL,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_approval_requests_task ON task_approval_requests(taskId, createdAt);

-- A human decision is evidence, never permission to resume an unverified run.
CREATE TABLE IF NOT EXISTS task_approval_decisions (
  requestId TEXT PRIMARY KEY NOT NULL REFERENCES task_approval_requests(id) ON DELETE CASCADE,
  actorId TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
