import { useLayoutEffect, useRef, useState, type InputHTMLAttributes } from "react";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type">;

/** Password field with a show/hide toggle. Passes every input prop through. */
export function PasswordInput(props: Props) {
  const [visible, setVisible] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // Selection to restore after the type switch (some browsers reset it).
  const selection = useRef<{ start: number | null; end: number | null } | null>(null);

  useLayoutEffect(() => {
    const el = inputRef.current;
    const sel = selection.current;
    if (!el || !sel) return;
    selection.current = null;
    el.focus();
    try {
      el.setSelectionRange(sel.start, sel.end);
    } catch {
      // selection not supported for this input type: ignore
    }
  }, [visible]);

  function toggle() {
    const el = inputRef.current;
    if (el) selection.current = { start: el.selectionStart, end: el.selectionEnd };
    setVisible((v) => !v);
  }

  return (
    <span className="pw">
      <input {...props} ref={inputRef} type={visible ? "text" : "password"} />
      <button
        type="button"
        className="pw-toggle"
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
        // keep focus in the input when the button is pressed with a mouse/touch
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggle}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
          <circle cx="12" cy="12" r="3" />
          {visible && <path d="M4 4l16 16" />}
        </svg>
      </button>
    </span>
  );
}
