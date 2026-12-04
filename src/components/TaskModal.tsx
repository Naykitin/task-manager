import { useRef, useState, type FormEvent } from "react";
import type { Person, Task } from "../../shared/types.ts";
import { api } from "../api.ts";
import { ChecklistEditor, type StepItem } from "./ChecklistEditor.tsx";
import { Modal } from "./Modal.tsx";
import { linkPrefix } from "./TaskCard.tsx";
import { formatDuration } from "../format.ts";

interface Props {
  mode: "create" | "edit";
  initial?: Task;
  onCancel: () => void;
  /** `steps` is only used when creating; in edit mode steps save immediately. */
  onSubmit: (values: { title: string; description: string; steps: string[]; assignee_id?: string | null }) => Promise<void>;
  /** Called after a step was added/changed/removed on an existing task. */
  onChecklistChanged?: () => void;
  /** View mode (viewers): nothing can be changed. */
  readOnly?: boolean;
  onNavigateToTask?: (taskId: string) => void;
  onTimeLog?: (task: Task) => void;
  /** People of the account (team features on); empty = no assignee field. */
  people?: Person[];
}

export function TaskModal({
  mode,
  initial,
  onCancel,
  onSubmit,
  onChecklistChanged,
  readOnly = false,
  onNavigateToTask,
  onTimeLog,
  people = [],
}: Props) {
  const [assignee, setAssignee] = useState<string>(initial?.assignee_id ?? "");
  const assigneePerson = people.find((p) => p.id === initial?.assignee_id);
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [steps, setSteps] = useState<StepItem[]>(
    () => initial?.checklist.map(({ id, text, done }) => ({ id, text, done })) ?? [],
  );
  const tmp = useRef(0);
  const taskId = mode === "edit" ? initial?.id : undefined;

  // Existing task: every change is saved right away (optimistic, rolled back on error).
  async function persist(next: StepItem[], call: () => Promise<unknown>) {
    const prev = steps;
    setSteps(next);
    try {
      await call();
      onChecklistChanged?.();
    } catch (err) {
      setSteps(prev);
      setError(err instanceof Error ? err.message : "Failed to save step");
    }
  }

  const stepOps = {
    onAdd: async (text: string) => {
      if (!taskId) {
        setSteps((s) => [...s, { id: `tmp-${++tmp.current}`, text, done: false }]);
        return;
      }
      try {
        const { items } = await api.addChecklistItems(taskId, [text]);
        setSteps((s) => [...s, ...items.map(({ id, text, done }) => ({ id, text, done }))]);
        onChecklistChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to add step");
      }
    },
    onToggle: (id: string, done: boolean) => {
      const next = steps.map((s) => (s.id === id ? { ...s, done } : s));
      if (!taskId) return setSteps(next);
      void persist(next, () => api.updateChecklistItem(id, { done }));
    },
    onRename: (id: string, text: string) => {
      const next = steps.map((s) => (s.id === id ? { ...s, text } : s));
      if (!taskId) return setSteps(next);
      void persist(next, () => api.updateChecklistItem(id, { text }));
    },
    onDelete: (id: string) => {
      const next = steps.filter((s) => s.id !== id);
      if (!taskId) return setSteps(next);
      void persist(next, () => api.deleteChecklistItem(id));
    },
    onReorder: (ids: string[]) => {
      const next = ids.map((id) => steps.find((s) => s.id === id)!);
      if (!taskId) return setSteps(next);
      void persist(next, () => api.reorderChecklist(taskId, ids));
    },
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) {
      setError("Title is required");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        title: title.trim(),
        description: description.trim(),
        steps: taskId ? [] : steps.map((s) => s.text),
        ...(people.length > 0 && assignee !== (initial?.assignee_id ?? "") ? { assignee_id: assignee || null } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
      setBusy(false);
    }
  }

  if (readOnly && initial) {
    const task = initial;
    const done = task.checklist.filter((i) => i.done).length;
    return (
      <Modal title="Task" onClose={onCancel}>
        <div className="task-view">
          <h4 className="task-view-title">{task.title}</h4>
          {assigneePerson && <p className="muted small">Assigned to {assigneePerson.email}</p>}
          {task.description ? (
            <p className="task-view-desc">{task.description}</p>
          ) : (
            <p className="muted">No description.</p>
          )}
          {task.checklist.length > 0 && (
            <div className="task-view-section">
              <span className="task-view-label">
                Steps ({done}/{task.checklist.length})
              </span>
              <ul className="task-view-steps">
                {task.checklist.map((item) => (
                  <li key={item.id} className={item.done ? "done" : undefined}>
                    <span aria-hidden="true">{item.done ? "☑" : "☐"}</span>
                    <span className="sr-only">{item.done ? "Done: " : "Open: "}</span>
                    {item.text}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {task.links.length > 0 && (
            <div className="task-view-section">
              <span className="task-view-label">Links</span>
              <ul className="card-links">
                {task.links.map((link, i) => (
                  <li key={i} className="card-link-row">
                    <span className="card-link-prefix">{linkPrefix(link)}</span>{" "}
                    <button
                      type="button"
                      className="card-link-title"
                      onClick={() => onNavigateToTask?.(link.task_id)}
                    >
                      {link.title}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="task-view-section">
            <span className="task-view-label">Time tracked</span>
            <div>
              <strong>{formatDuration(task.total_seconds)}</strong>
              {onTimeLog && (
                <button type="button" className="btn ghost sm task-view-log" onClick={() => onTimeLog(task)}>
                  Time log
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            Close
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={mode === "create" ? "New task" : "Edit task"}
      onClose={onCancel}
    >
      <form onSubmit={submit}>
        <label className="field">
          <span>Title</span>
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={500}
          />
        </label>
        <label className="field">
          <span>Description</span>
          <textarea
            value={description}
            rows={4}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        {people.length > 0 && (
          <label className="field">
            <span>Assignee</span>
            <select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
              <option value="">Nobody</option>
              {people
                .filter((p) => p.assignable || p.id === initial?.assignee_id)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.email}
                    {p.role === "owner" ? " (owner)" : ""}
                  </option>
                ))}
            </select>
          </label>
        )}
        <ChecklistEditor items={steps} {...stepOps} />
        {error && <div className="auth-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Saving…" : mode === "create" ? "Create" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
