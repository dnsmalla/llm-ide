// Schema and reply normalisation shared by the email and connector classifiers.
// Each classifier owns its CATEGORIES / SKIP sets, prompt and error code.

export const PRIORITIES = new Set(['low', 'med', 'high']);

const SCHEMA_OBJECT = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

// The reply shape as a structured-output schema, built from the category set so they cannot drift apart. On the direct
// API path the reply is then guaranteed to parse; normalizeClassification still cleans and bounds every field.
export function classifySchema(categories) {
  return SCHEMA_OBJECT({
    category: { type: 'string', enum: [...categories] },
    noteWorthy: { type: 'boolean' },
    summary: { type: 'string' },
    todos: { type: 'array', items: SCHEMA_OBJECT({
      title: { type: 'string' }, detail: { type: 'string' }, due: { type: ['string', 'null'] }, priority: { type: 'string', enum: [...PRIORITIES] },
    }) },
  });
}

function normalizeTodo(t) {
  const due = typeof t?.due === 'string' && /^\d{4}-\d{2}-\d{2}/.test(t.due) ? t.due.slice(0, 10) : null;
  return {
    title: String(t?.title ?? '').slice(0, 200),
    detail: String(t?.detail ?? '').slice(0, 500),
    due,
    priority: PRIORITIES.has(t?.priority) ? t.priority : 'med',
  };
}

// `skip` categories are never note-worthy; note-worthy also requires the model's flag.
export function normalizeClassification(parsed, { categories, skip }) {
  const category = categories.has(parsed.category) ? parsed.category : 'other';
  const noteWorthy = !skip.has(category) && parsed.noteWorthy === true;
  const todos = noteWorthy && Array.isArray(parsed.todos)
    ? parsed.todos.slice(0, 20).map(normalizeTodo)
    : [];
  return {
    category,
    noteWorthy,
    summary: noteWorthy ? String(parsed.summary ?? '').slice(0, 200) : '',
    todos,
  };
}
