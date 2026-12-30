import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { Person, RelationType, Task, TaskLinkView } from "../../shared/types.ts";
import { api, editConflictOf, type EditConflict } from "../api.ts";
import { ChecklistEditor, type StepItem } from "./ChecklistEditor.tsx";
import { Modal } from "./Modal.tsx";
import { LinkRow } from "./TaskCard.tsx";
import { formatDuration } from "../format.ts";
import { Markdown } from "./Markdown.tsx";
import { Popover } from "./Popover.tsx";
import { Avatar, personLabel } from "../people.tsx";
import { useWorkingOn, WorkingFaces, workingLabel } from "../presence.tsx";
import { usePerms } from "../permissions.ts";
import { useFeatures } from "../features.ts";
import { ProBadge } from "./ProGate.tsx";

export interface TaskFormValues {
  title: string;
  description: string;
  steps: string[];
  assignee_id?: string | null;
  /** Edit only: the values the form started from, so the server can spot a colleague's newer edit. */
  base?: TaskBase;
  /** Edit only: the person chose to overwrite a colleague's change. */
  force?: boolean;
}

type TaskBase = { title: string; description: string | null; assignee_id: string | null };
const baseOf = (t: Task): TaskBase => ({ title: t.title, description: t.description, assignee_id: t.assignee_id });

const FIELD_LABEL: Record<string, string> = {
  title: "title",
  description: "description",
  assignee_id: "assignee",
};

interface Props {
  mode: "create" | "edit";
  initial?: Task;
  onCancel: () => void;
  /** `steps` is only used when creating; in edit mode steps save immediately. */
  onSubmit: (values: TaskFormValues) => Promise<void>;
  /** Called after a step was added/changed/removed on an existing task. */
  onChecklistChanged?: () => void;
  /** View mode (viewers): nothing can be changed. */
  readOnly?: boolean;
  onNavigateToTask?: (taskId: string) => void;
  onTimeLog?: (task: Task) => void;
  /** People of the account (team features on); empty = no assignee field. */
  people?: Person[];
}

/**
 * The title: one line of text that wraps, so a long one can be read on a phone. Enter
 * saves, as in a plain field; a pasted line break becomes a space.
 */
function TitleField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [value]);
  return (
    <textarea
      ref={ref}
      className="task-title-input"
      aria-label="Title"
      placeholder="Task title"
      autoFocus
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\s*[\r\n]+\s*/g, " "))}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.currentTarget.form?.requestSubmit();
      }}
      maxLength={500}
    />
  );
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
  const working = useWorkingOn(initial?.id);
  const workingLine = working.length > 0 && (
    <p className="task-working">
      <WorkingFaces workers={working} />
      <span aria-hidden="true">{workingLabel(working)}</span>
    </p>
  );
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What the form started from; replaced when the person loads a colleague's version.
  const [base, setBase] = useState<TaskBase | undefined>(() => (initial ? baseOf(initial) : undefined));
  const [conflict, setConflict] = useState<EditConflict | null>(null);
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
      const from = steps.find((s) => s.id === id)?.text ?? "";
      const next = steps.map((s) => (s.id === id ? { ...s, text } : s));
      if (!taskId) return setSteps(next);
      setSteps(next);
      api
        .updateChecklistItem(id, { text, base: { text: from } })
        .then(() => onChecklistChanged?.())
        .catch((err) => {
          const conflict = editConflictOf(err);
          const now = conflict?.item;
          // Renamed meanwhile: show their text; renaming again replaces it.
          setSteps((cur) => cur.map((s) => (s.id === id ? { ...s, text: now ? now.text : from } : s)));
          setError(
            now
              ? `Someone renamed this step to "${now.text}" meanwhile. Rename it again to use your text.`
              : err instanceof Error
                ? err.message
                : "Failed to save step",
          );
          if (now) onChecklistChanged?.();
        });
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

  async function save(force: boolean) {
    if (!title.trim()) {
      setError("Title is required");
      return;
    }
    setBusy(true);
    setError(null);
    setConflict(null);
    try {
      await onSubmit({
        title: title.trim(),
        description: description.trim(),
        steps: taskId ? [] : steps.map((s) => s.text),
        ...(people.length > 0 && assignee !== (base?.assignee_id ?? "") ? { assignee_id: assignee || null } : {}),
        ...(taskId && base ? { base, ...(force ? { force: true } : {}) } : {}),
      });
    } catch (err) {
      const c = editConflictOf(err);
      if (c) setConflict(c);
      else setError(err instanceof Error ? err.message : "Failed to save");
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void save(false);
  }

  /** Drop this person's edits of the form fields and show the current task. */
  function loadLatest() {
    const t = conflict?.task;
    if (t) {
      setTitle(t.title);
      setDescription(t.description ?? "");
      setAssignee(t.assignee_id ?? "");
      setBase(baseOf(t));
    }
    setConflict(null);
  }

  const conflictAuthor = conflict?.updated_by ? people.find((p) => p.id === conflict.updated_by) : undefined;

  if (readOnly && initial) {
    const task = initial;
    const done = task.checklist.filter((i) => i.done).length;
    return (
      <Modal title="Task" onClose={onCancel}>
        <div className="task-view">
          <h4 className="task-view-title">{task.title}</h4>
          {workingLine}
          {assigneePerson && (
            <div className="task-props">
              <span className="prop-chip static">
                <Avatar person={assigneePerson} /> {personLabel(assigneePerson)}
              </span>
            </div>
          )}
          {task.description ? (
            <Markdown source={task.description} className="task-view-desc" />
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
                    <LinkRow link={link} onOpen={() => onNavigateToTask?.(link.task_id)} />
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
      <form onSubmit={submit} className="task-form">
        <TitleField value={title} onChange={setTitle} />
        {workingLine}
        {(people.length > 0 || initial) && (
          <div className="task-props">
            {people.length > 0 && (
              <AssigneeChip
                people={people.filter((p) => p.assignable || p.id === initial?.assignee_id)}
                value={assignee}
                onChange={setAssignee}
              />
            )}
            {initial && (
              <button
                type="button"
                className="prop-chip"
                title="Time tracked; open the time log"
                onClick={() => onTimeLog?.(initial)}
                disabled={!onTimeLog}
              >
                <span aria-hidden="true">⏱</span> {formatDuration(initial.total_seconds)}
              </button>
            )}
            {initial && (initial.pomodoro_count ?? 0) > 0 && (
              <span className="prop-chip static" title="Completed Pomodoro focus intervals">
                🍅 {initial.pomodoro_count}
              </span>
            )}
          </div>
        )}
        <DescriptionField value={description} onChange={setDescription} />
        <ChecklistEditor items={steps} {...stepOps} />
        {initial && taskId && (
          <LinksField taskId={taskId} initial={initial.links} onChanged={onChecklistChanged} onNavigate={onNavigateToTask} />
        )}
        {error && <div className="auth-error">{error}</div>}
        {conflict && (
          <div className="edit-conflict" role="alert">
            <p>
              {conflict.updated_by_you
                ? "You changed this task elsewhere (another tab or an AI assistant) while editing it here"
                : `${conflictAuthor ? personLabel(conflictAuthor) : "Someone else"} changed this task while you were editing it`}
              {conflict.fields.length > 0 ? ` (${conflict.fields.map((f) => FIELD_LABEL[f] ?? f).join(", ")})` : ""}. Saving
              now would overwrite that change.
            </p>
            <div className="edit-conflict-actions">
              <button type="button" className="btn ghost sm" onClick={loadLatest} disabled={busy}>
                Load the latest version
              </button>
              <button type="button" className="btn sm" onClick={() => void save(true)} disabled={busy}>
                Save mine anyway
              </button>
            </div>
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || conflict !== null}>
            {busy ? "Saving…" : mode === "create" ? "Create" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Who the task is assigned to: a chip that opens the list of people. */
function AssigneeChip({
  people,
  value,
  onChange,
}: {
  people: Person[];
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const current = people.find((p) => p.id === value);
  const close = () => setOpen(false);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`prop-chip${current ? "" : " empty"}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {current ? (
          <>
            <Avatar person={current} /> <span className="prop-chip-text">{personLabel(current)}</span>
          </>
        ) : (
          <>
            <span className="avatar-empty" aria-hidden="true">+</span> Assign
          </>
        )}
      </button>
      {open && (
        <Popover anchorRef={ref} onClose={close} id={menuId} label="Assignee" align="start" className="assignee-menu">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!value}
            className="menu-item"
            onClick={() => {
              onChange("");
              close();
            }}
          >
            <span className="avatar-empty" aria-hidden="true">–</span> Nobody
          </button>
          {people.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitemradio"
              aria-checked={p.id === value}
              className="menu-item"
              onClick={() => {
                onChange(p.id);
                close();
              }}
            >
              <Avatar person={p} /> <span className="ellipsis">{personLabel(p)}</span>
              {p.role === "owner" && <span className="muted small"> owner</span>}
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}

/** The description in Markdown, with a preview of how it will look. */
function DescriptionField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  // An existing description opens as it reads; an empty one opens for writing.
  const [tab, setTab] = useState<"write" | "preview">(() => (value.trim() ? "preview" : "write"));
  return (
    <div className="desc-field">
      <div className="desc-head">
        <span className="desc-label" id="desc-label">
          Description
        </span>
        <div className="desc-tabs" role="tablist" aria-label="Description view">
          {(["write", "preview"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={tab === t ? "on" : undefined}
              onClick={() => setTab(t)}
            >
              {t === "write" ? "Write" : "Preview"}
            </button>
          ))}
        </div>
      </div>
      {tab === "write" ? (
        <>
          <textarea
            aria-labelledby="desc-label"
            value={value}
            maxLength={20000}
            rows={5}
            placeholder="Details, links, a plan…"
            onChange={(e) => onChange(e.target.value)}
          />
          <p className="desc-hint muted">
            <code>**bold**</code> <code>*italic*</code> <code># Heading</code> <code>- list</code>{" "}
            <code>[link](https://…)</code>
          </p>
        </>
      ) : value.trim() ? (
        <div className="desc-preview" onDoubleClick={() => setTab("write")} title="Double-click to edit">
          <Markdown source={value} />
        </div>
      ) : (
        <p className="muted desc-preview">Nothing to preview yet.</p>
      )}
    </div>
  );
}

type LinkKind = "blocks" | "blocked_by" | "related" | "duplicate";
const KINDS: { id: LinkKind; label: string }[] = [
  { id: "blocks", label: "Blocks" },
  { id: "blocked_by", label: "Is blocked by" },
  { id: "related", label: "Related to" },
  { id: "duplicate", label: "Duplicate of" },
];
function toWire(kind: LinkKind): { relation_type: RelationType; direction: "outgoing" | "incoming" } {
  if (kind === "blocked_by") return { relation_type: "blocks", direction: "incoming" };
  return { relation_type: kind, direction: "outgoing" };
}

/**
 * The task's links: always listed (removable by anyone who can edit); adding
 * them by hand is Pro and shown with team features.
 */
function LinksField({
  taskId,
  initial,
  onChanged,
  onNavigate,
}: {
  taskId: string;
  initial: TaskLinkView[];
  onChanged?: () => void;
  onNavigate?: (taskId: string) => void;
}) {
  const { canEdit, hasPro } = usePerms();
  const { team } = useFeatures();
  const [links, setLinks] = useState<TaskLinkView[]>(initial);
  const [kind, setKind] = useState<LinkKind>("related");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ id: string; title: string; board_name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const canAdd = canEdit && team;

  async function search(q: string) {
    setQuery(q);
    if (q.trim().length < 2) return setResults([]);
    try {
      const { tasks } = await api.searchTasks(q.trim());
      setResults(tasks.filter((t) => t.id !== taskId && !links.some((l) => l.task_id === t.id)));
    } catch {
      setResults([]);
    }
  }

  async function add(other: { id: string; title: string }) {
    setError(null);
    const wire = toWire(kind);
    try {
      await api.addTaskLink(taskId, { task_id: other.id, ...wire });
      setLinks((ls) => [...ls, { task_id: other.id, title: other.title, ...wire }]);
      setQuery("");
      setResults([]);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to link");
    }
  }

  async function remove(l: TaskLinkView) {
    setError(null);
    try {
      await api.removeTaskLink(taskId, l.task_id, l.relation_type, l.direction);
      setLinks((ls) => ls.filter((x) => x !== l));
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to unlink");
    }
  }

  if (links.length === 0 && !canAdd) return null;
  return (
    <div className="links-field">
      <span className="desc-label">Links</span>
      {links.length > 0 && (
        <ul className="links-list">
          {links.map((l, i) => (
            <li key={`${l.task_id}-${l.relation_type}-${i}`}>
              <LinkRow link={l} onOpen={() => onNavigate?.(l.task_id)} />
              {canEdit && (
                <button type="button" className="icon-btn link-remove" aria-label={`Remove link to ${l.title}`} onClick={() => void remove(l)}>
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canAdd &&
        (hasPro ? (
          <div className="link-add">
            <select aria-label="Link type" value={kind} onChange={(e) => setKind(e.target.value as LinkKind)}>
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
            <div className="link-search">
              <input
                type="search"
                aria-label="Find a task to link"
                placeholder="Find a task…"
                value={query}
                onChange={(e) => void search(e.target.value)}
              />
              {results.length > 0 && (
                <ul className="link-results" role="listbox" aria-label="Tasks">
                  {results.map((t) => (
                    <li key={t.id}>
                      <button type="button" role="option" aria-selected={false} onClick={() => void add(t)}>
                        <span className="ellipsis">{t.title}</span>
                        <span className="muted small">{t.board_name}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : (
          <p className="muted small">
            Linking tasks by hand is <ProBadge />.
          </p>
        ))}
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}

