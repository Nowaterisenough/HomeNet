import { useEffect, useId, useRef } from "react";

interface ConfirmActionProps {
  title: string;
  detail: string;
  action: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function ConfirmAction({
  title,
  detail,
  action,
  onCancel,
  onConfirm,
}: ConfirmActionProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      className="confirm-action"
      ref={dialog}
      aria-labelledby={id}
      aria-describedby={id + "-detail"}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={id}>{title}</h2>
      <p id={id + "-detail"}>{detail}</p>
      <div className="toolbar">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm}>
          {action}
        </button>
      </div>
    </dialog>
  );
}
