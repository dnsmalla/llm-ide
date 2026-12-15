// In-memory task store keyed by `${userId}:${sessionId}`.
// Tasks are ephemeral — they exist only for the current conversation.
// No persistence needed: if the backend restarts the user starts a new conversation anyway.

const store = new Map(); // key → Task[]
const MAX_SESSIONS = 500;

function key(userId, sessionId) {
  return `${userId ?? 'anon'}:${sessionId ?? 'default'}`;
}

/**
 * Legend glyph for a task's status, used both in the prompt block the model
 * sees (`route.mjs`) and anywhere else a compact text rendering is needed.
 * An unrecognised status renders as pending rather than throwing — a stray
 * status string must never break prompt construction.
 */
export function taskStatusIcon(status) {
  switch (status) {
    case 'completed': return '[x]';
    case 'skipped': return '[-]';
    case 'in_progress': return '[~]';
    case 'failed': return '[!]';
    default: return '[ ]';
  }
}

export function sessionTaskStore() {
  return {
    createTask(userId, sessionId, title) {
      const k = key(userId, sessionId);
      const tasks = store.get(k) ?? [];
      const task = {
        id: String(tasks.length + 1),
        title,
        status: 'pending',
        createdAt: Date.now(),
      };
      tasks.push(task);
      store.set(k, tasks);
      if (store.size > MAX_SESSIONS) store.delete(store.keys().next().value); // oldest-inserted
      return task;
    },

    updateTask(userId, sessionId, taskId, { status, title } = {}) {
      const k = key(userId, sessionId);
      const tasks = store.get(k) ?? [];
      const task = tasks.find((t) => t.id === taskId);
      if (!task) return { error: `no task with id '${taskId}'` };
      if (status) task.status = status;
      if (title) task.title = title;
      return task;
    },

    listTasks(userId, sessionId) {
      return store.get(key(userId, sessionId)) ?? [];
    },

    hasPendingWork(userId, sessionId) {
      const tasks = store.get(key(userId, sessionId)) ?? [];
      // A failed task means the agent was told to stop and ask, not push
      // through the remaining list — so a failure anywhere in the session's
      // tasks overrides any OTHER task still sitting at pending/in_progress.
      if (tasks.some((t) => t.status === 'failed')) return false;
      return tasks.some((t) => t.status === 'pending' || t.status === 'in_progress');
    },

    clearSession(userId, sessionId) {
      store.delete(key(userId, sessionId));
    },
  };
}

// Singleton — all requests share the same in-memory store.
export const tasks = sessionTaskStore();
