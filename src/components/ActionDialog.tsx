import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export default function ActionDialog({
  title,
  children,
  onClose,
  busy = false,
  actions,
  icon,
  className = "",
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  actions?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog
      .querySelector<HTMLElement>("[data-focus]")
      ?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={"action-dialog " + className}
      aria-labelledby={id}
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current && !busy) {
          const r = ref.current!.getBoundingClientRect();
          if (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          )
            onClose();
        }
      }}
    >
      <header>
        {icon && <span className="action-icon">{icon}</span>}
        <h2 id={id}>{title}</h2>
        <button
          aria-label="关闭"
          className="chrome-action"
          type="button"
          disabled={busy}
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </header>
      <div className="action-content">{children}</div>
      {actions && <footer>{actions}</footer>}
    </dialog>
  );
}
